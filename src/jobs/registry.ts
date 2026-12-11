import { EventEmitter } from "node:events";

export type JobState = "running" | "stopping" | "ended";
export type JobOutcome = "completed" | "failed" | "timed_out" | "cancelled";
/** Why a job is stopped; decides whether and where its receipt is written (design §8.2). */
export type StopReason = "model" | "user" | "owner_stopped" | "session_closed" | "branch_left";
/** What triggered a `user` or `session_closed` stop; picks the receipt's first line (design §10.6). */
export type StopCause = "turn_aborted" | "jobs_panel" | "quit" | "switch" | "fork" | "reload";

interface JobBase {
  readonly id: string;
  /** Session whose agent started the job. It receives the receipt and is the only one that manages the job. */
  readonly ownerSessionId: string;
  /** Root session of the delegation tree, for the job tree view. */
  readonly rootSessionId: string;
  readonly startedAt: number;
  /** One line for lists and the UI: the command, or the first line of the task prompt. */
  readonly summary: string;
  state: JobState;
  outcome?: JobOutcome;
}

export interface ShellJob extends JobBase {
  readonly kind: "shell";
  readonly command: string;
  readonly workdir: string;
  /** Leader of the job's process group. */
  readonly pid: number;
  readonly outputPath: string;
  readonly deadlineAt: number;
}

export interface SubagentJob extends JobBase {
  readonly kind: "subagent";
  /** Pi session ID of the subagent, without the `se_` prefix. */
  readonly sessionId: string;
  agentType: string;
  turns: number;
  toolCount: number;
  lastActivity?: string;
}

export type Job = ShellJob | SubagentJob;

/** A `shell({ detach: true })` process. It is never part of a job tree and sends no receipt. */
export interface DetachedProcess {
  readonly id: string;
  readonly ownerSessionId: string;
  readonly rootSessionId: string;
  readonly command: string;
  readonly workdir: string;
  readonly pid: number;
  readonly outputPath: string;
  readonly startedAt: number;
}

export type SubagentProgress = Partial<Pick<SubagentJob, "agentType" | "turns" | "toolCount" | "lastActivity">>;

const CHANGE = "change";

/**
 * Process-wide data for jobs and detached processes. A parent session and its subagents share it
 * because they load the same pi-base module instance (the subagent runner checks this).
 * Only records and state transitions live here; stopping, receipts and delivery build on top.
 */
export class JobTable {
  private readonly jobs = new Map<string, Job>();
  private readonly detached = new Map<string, DetachedProcess>();
  /** Subagent session → the session that owns its latest job. */
  private readonly parentSessions = new Map<string, string>();
  private readonly waitingSessions = new Set<string>();
  private readonly events = new EventEmitter();

  constructor() {
    // One listener per UI-owning root session and per test; lifecycle unsubscribes prevent leaks.
    this.events.setMaxListeners(0);
  }

  add(job: Job): void {
    if (this.jobs.has(job.id)) throw new Error(`Job ${job.id} already exists.`);
    this.jobs.set(job.id, job);
    if (job.kind === "subagent") this.parentSessions.set(job.sessionId, job.ownerSessionId);
    this.changed();
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** Progress shown in the UI. Ignored once the job has ended. */
  updateSubagent(id: string, patch: SubagentProgress): void {
    const job = this.jobs.get(id);
    if (job?.kind !== "subagent" || job.state === "ended") return;
    Object.assign(job, patch);
    this.changed();
  }

  /** running → stopping. Returns false when the job is not running. */
  markStopping(id: string): boolean {
    const job = this.jobs.get(id);
    if (job?.state !== "running") return false;
    job.state = "stopping";
    this.changed();
    return true;
  }

  /** Records the final state. The first final state wins: returns false when the job had already ended. */
  markEnded(id: string, outcome: JobOutcome): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state === "ended") return false;
    job.state = "ended";
    job.outcome = outcome;
    this.changed();
    return true;
  }

  /** Unfinished (running or stopping) jobs started by a session, oldest first. */
  owned(sessionId: string): Job[] {
    return this.unfinished((job) => job.ownerSessionId === sessionId);
  }

  /** The unfinished job a subagent session is working on, if any. */
  currentSubagentJob(sessionId: string): SubagentJob | undefined {
    for (const job of this.jobs.values()) {
      if (job.kind === "subagent" && job.sessionId === sessionId && job.state !== "ended") return job;
    }
    return undefined;
  }

  /** Unfinished jobs of one delegation tree, oldest first. */
  forRoot(rootSessionId: string): Job[] {
    return this.unfinished((job) => job.rootSessionId === rootSessionId);
  }

  /** Whether `sessionId` is `ancestorId` itself or one of its subagent descendants. */
  isWithin(sessionId: string, ancestorId: string): boolean {
    const seen = new Set<string>();
    for (let current: string | undefined = sessionId; current && !seen.has(current); current = this.parentSessions.get(current)) {
      if (current === ancestorId) return true;
      seen.add(current);
    }
    return false;
  }

  /** A session holds its run open while its jobs finish (design §6): shown as `waiting`. */
  setWaiting(sessionId: string, waiting: boolean): void {
    if (waiting === this.waitingSessions.has(sessionId)) return;
    if (waiting) this.waitingSessions.add(sessionId);
    else this.waitingSessions.delete(sessionId);
    this.changed();
  }

  isWaiting(sessionId: string): boolean {
    return this.waitingSessions.has(sessionId);
  }

  addDetached(process: DetachedProcess): void {
    this.detached.set(process.id, process);
    this.changed();
  }

  removeDetached(id: string): void {
    if (this.detached.delete(id)) this.changed();
  }

  getDetached(id: string): DetachedProcess | undefined {
    return this.detached.get(id);
  }

  /** Detached processes started by this session or by its subagents (design §5.3). */
  detachedVisibleTo(sessionId: string): DetachedProcess[] {
    return [...this.detached.values()]
      .filter((process) => this.isWithin(process.ownerSessionId, sessionId))
      .sort((left, right) => left.startedAt - right.startedAt);
  }

  detachedForRoot(rootSessionId: string): DetachedProcess[] {
    return [...this.detached.values()]
      .filter((process) => process.rootSessionId === rootSessionId)
      .sort((left, right) => left.startedAt - right.startedAt);
  }

  /** Forgets a delegation tree when its root session closes; its jobs must already be stopped. */
  removeForRoot(rootSessionId: string): void {
    let changed = false;
    for (const [id, job] of this.jobs) {
      if (job.rootSessionId !== rootSessionId) continue;
      this.jobs.delete(id);
      if (job.kind === "subagent") {
        this.parentSessions.delete(job.sessionId);
        this.waitingSessions.delete(job.sessionId);
      }
      changed = true;
    }
    for (const [id, process] of this.detached) {
      if (process.rootSessionId !== rootSessionId) continue;
      this.detached.delete(id);
      changed = true;
    }
    if (this.waitingSessions.delete(rootSessionId)) changed = true;
    if (changed) this.changed();
  }

  onChange(listener: () => void): () => void {
    this.events.on(CHANGE, listener);
    return () => {
      this.events.off(CHANGE, listener);
    };
  }

  private unfinished(predicate: (job: Job) => boolean): Job[] {
    return [...this.jobs.values()]
      .filter((job) => job.state !== "ended" && predicate(job))
      .sort((left, right) => left.startedAt - right.startedAt);
  }

  private changed(): void {
    this.events.emit(CHANGE);
  }
}

/** The shared instance. Every session in one pi process reads and writes it. */
export const jobTable = new JobTable();
