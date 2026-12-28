import { EventEmitter } from "node:events";
import type { JobControl, JobEnd, EndIntent } from "./control.js";

export type JobState = "running" | "stopping" | "ended";
export type JobOutcome = "completed" | "failed" | "timed_out" | "cancelled" | "unknown";
export type StopReason = "model" | "user" | "owner_stopped" | "session_closed" | "branch_left";
export type StopCause = "jobs_panel" | "quit" | "switch" | "fork" | "reload" | "dispose";

interface JobBase {
  readonly id: string;
  readonly ownerSessionId: string;
  readonly rootSessionId: string;
  readonly startedAt: number;
  state: JobState;
  control?: JobControl;
  ending?: { intent: EndIntent; done: Promise<JobEnd> };
  outcome?: JobOutcome;
}

export interface ShellJob extends JobBase {
  readonly kind: "shell";
  readonly summary: string;
  readonly command: string;
  readonly workdir: string;
  readonly pid: number;
  readonly outputPath: string;
  readonly deadlineAt: number;
}

export interface SubagentJob extends JobBase {
  readonly kind: "subagent";
  /** Raw Pi session ID, without se_. */
  readonly sessionId: string;
  summary: string;
  agentType: string;
  turns: number;
  toolCount: number;
  lastActivity?: string;
}

export type Job = ShellJob | SubagentJob;

export interface DetachedProcess {
  readonly id: string;
  readonly ownerSessionId: string;
  readonly rootSessionId: string;
  readonly command: string;
  readonly workdir: string;
  readonly pid: number;
  readonly outputPath: string;
  readonly startedAt: number;
  stopping?: Promise<void>;
  cleanupError?: string;
}

export type SubagentProgress = Partial<Pick<SubagentJob, "agentType" | "summary" | "turns" | "toolCount" | "lastActivity">>;

interface Ownership {
  readonly sessions: readonly string[];
  readonly jobs: readonly string[];
}

interface ProcessStore {
  services: Map<string, { process: DetachedProcess; owners: Ownership }>;
  changes: EventEmitter;
}

function createStore(): ProcessStore {
  return { services: new Map(), changes: new EventEmitter().setMaxListeners(0) };
}

/** A pending open or synchronous nested task. A registered async job replaces its reservation. */
export interface Reservation {
  readonly ownerSessionId: string;
  readonly rootSessionId: string;
  readonly signal: AbortSignal;
  bind(sessionId: string): void;
  release(): void;
}

interface Opening extends Reservation {
  kind: "shell" | "subagent";
  sessionId?: string;
  done: Promise<void>;
  cancel(): void;
}

/** Only active work lives here. A completed job remains available to its existing waiters, not to new lookups. */
export class JobRegistry {
  private readonly jobs = new Map<string, Job>();
  private readonly openings = new Set<Opening>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly waiting = new Set<string>();
  private batching = false;

  constructor(private readonly store = createStore()) {}

  /** Do not expose half of a recursive stop or an end without its receipt to synchronous subscribers. */
  batch<T>(action: () => T): T {
    if (this.batching) return action();
    this.batching = true;
    try { return action(); }
    finally { this.batching = false; this.changed(); }
  }

  reserve(ownerSessionId: string, rootSessionId: string, sessionId?: string, kind: Opening["kind"] = "subagent"): Reservation {
    this.assertCanStart(ownerSessionId);
    if (sessionId && (this.busy(sessionId) || this.currentSubagentJob(sessionId))) throw new Error("Subagent session is busy.");
    const controller = new AbortController();
    let resolve!: () => void;
    const reservation: Opening = {
      kind, ownerSessionId, rootSessionId, sessionId, signal: controller.signal,
      done: new Promise<void>((done) => { resolve = done; }),
      cancel: () => controller.abort(),
      bind: (id) => {
        controller.signal.throwIfAborted();
        if (!this.openings.has(reservation) || (reservation.sessionId && reservation.sessionId !== id)
          || this.currentSubagentJob(id) || (id !== reservation.sessionId && this.busy(id))) {
          throw new Error("Subagent session is already in use or its ID changed.");
        }
        reservation.sessionId = id;
      },
      release: () => {
        if (!this.openings.delete(reservation)) return;
        resolve();
        this.changed();
      },
    };
    this.openings.add(reservation);
    return reservation;
  }

  /** Caller re-reads job state after the barrier. Aborting a waiter never cancels the owner. */
  busy(sessionId: string): Promise<void> | undefined {
    return this.closing.get(sessionId) ?? [...this.openings].find((item) => item.sessionId === sessionId)?.done;
  }

  releaseAfter(sessionId: string, disposed: Promise<unknown>): void {
    const done = disposed.then(() => {
      if (this.closing.get(sessionId) === done) this.closing.delete(sessionId);
    });
    // Failed disposal keeps the session fenced off. Waiters see the actual error.
    void done.catch(() => undefined);
    this.closing.set(sessionId, done);
  }

  counts(owner: string, root: string): { direct: number; total: number } {
    let direct = 0, total = 0;
    for (const item of [...this.jobs.values(), ...this.openings]) {
      if (item.kind !== "subagent") continue;
      if (item.ownerSessionId === owner) direct++;
      if (item.rootSessionId === root) total++;
    }
    return { direct, total };
  }

  hasOpening(owner: string): boolean {
    return [...this.openings].some((item) => item.ownerSessionId === owner);
  }

  /** Managed direct children or pending launches; detached services do not hold an owner. */
  hasUnfinished(owner: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.ownerSessionId === owner) return true;
    }
    return this.hasOpening(owner);
  }

  cancelOpenings(owner?: string): Promise<void>[] {
    const pending = [...this.openings].filter(item => !owner || item.ownerSessionId === owner);
    for (const item of pending) item.cancel();
    return pending.map(item => item.done);
  }

  assertCanStart(owner: string): void {
    if (this.ownership(owner).sessions.some(id => this.currentSubagentJob(id)?.state === "stopping" || this.closing.has(id)
      || [...this.openings].some((item) => item.sessionId === id && item.signal.aborted))) {
      throw new Error("The owning subagent is stopping.");
    }
  }

  add(job: Job, reservation?: Reservation): void {
    this.assertCanStart(job.ownerSessionId);
    if (this.jobs.has(job.id)) throw new Error(`Job ${job.id} already exists.`);
    if (job.kind === "subagent" && this.currentSubagentJob(job.sessionId)) throw new Error("Subagent session is already in use.");
    reservation?.signal.throwIfAborted();
    this.batch(() => {
      reservation?.release();
      this.jobs.set(job.id, job);
    });
  }

  get(id: string): Job | undefined { return this.jobs.get(id); }
  all(): Job[] { return [...this.jobs.values()]; }

  updateSubagent(id: string, patch: SubagentProgress): void {
    const job = this.jobs.get(id);
    if (job?.kind !== "subagent" || job.state !== "running") return;
    Object.assign(job, patch);
    this.changed();
  }

  markStopping(id: string): boolean {
    const job = this.jobs.get(id);
    if (job?.state !== "running") return false;
    job.state = "stopping";
    this.changed();
    return true;
  }

  markEnded(id: string, outcome: JobOutcome): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.state = "ended";
    job.outcome = outcome;
    delete job.control;
    this.jobs.delete(id);
    if (job.kind === "subagent") this.waiting.delete(job.sessionId);
    this.changed();
    return true;
  }

  owned(sessionId: string): Job[] {
    return this.all().filter((job) => job.ownerSessionId === sessionId).sort(byStart);
  }

  currentSubagentJob(sessionId: string): SubagentJob | undefined {
    for (const job of this.jobs.values()) if (job.kind === "subagent" && job.sessionId === sessionId) return job;
    return undefined;
  }

  forRoot(root: string): Job[] {
    return this.all().filter((job) => job.rootSessionId === root).sort(byStart);
  }

  /** Capture the chain before spawning, including synchronous nested tasks without a job ID. */
  ownership(owner: string): Ownership {
    const sessions: string[] = [], jobs: string[] = [];
    for (let id: string | undefined = owner; id && !sessions.includes(id);) {
      sessions.push(id);
      const parent = this.currentSubagentJob(id);
      if (parent) jobs.push(parent.id);
      id = parent?.ownerSessionId ?? [...this.openings].find((item) => item.sessionId === id)?.ownerSessionId;
    }
    return { sessions, jobs };
  }

  isWithin(sessionId: string, ancestorId: string): boolean {
    return this.ownership(sessionId).sessions.includes(ancestorId);
  }

  setWaiting(sessionId: string, waiting: boolean): void {
    if (waiting === this.waiting.has(sessionId)) return;
    if (waiting) this.waiting.add(sessionId);
    else this.waiting.delete(sessionId);
    this.changed();
  }

  isWaiting(sessionId: string): boolean { return this.waiting.has(sessionId); }

  addDetached(process: DetachedProcess, owners = this.ownership(process.ownerSessionId)): void {
    this.assertCanStart(process.ownerSessionId);
    this.store.services.set(process.id, { process, owners });
    this.changed();
  }

  removeDetached(id: string): void {
    if (this.store.services.delete(id)) this.changed();
  }

  getDetached(id: string): DetachedProcess | undefined { return this.store.services.get(id)?.process; }

  detachedVisibleTo(sessionId: string): DetachedProcess[] {
    return [...this.store.services.values()].filter(({ owners }) => owners.sessions.includes(sessionId))
      .map((entry) => entry.process).sort(byStart);
  }

  detachedForJob(jobId: string): DetachedProcess[] {
    return [...this.store.services.values()].filter(({ owners }) => owners.jobs.includes(jobId))
      .map((entry) => entry.process).sort(byStart);
  }

  detachedForRoot(root: string): DetachedProcess[] {
    return [...this.store.services.values()].map((entry) => entry.process).filter((p) => p.rootSessionId === root).sort(byStart);
  }

  /** Shutdown stops managed work first. A root binding never owns the process service store. */
  removeForRoot(root: string): void {
    this.cancelOpenings(root);
    this.setWaiting(root, false);
    for (const job of this.forRoot(root)) {
      if (!job.control) this.markEnded(job.id, "cancelled");
    }
  }

  onChange(listener: () => void): () => void {
    this.store.changes.on("change", listener);
    return () => { this.store.changes.off("change", listener); };
  }

  changed(): void {
    if (!this.batching) this.store.changes.emit("change");
  }
}

function byStart(a: { startedAt: number }, b: { startedAt: number }): number { return a.startedAt - b.startedAt; }

// Reload replaces extension factories. Share only live detached services and active subscriptions,
// never the old session bindings, controls, context, permission host or outbox.
const key = Symbol.for(`pi-base.detached.v1:${process.env.PI_CODING_AGENT_DIR ?? "default"}:${new URL(".", import.meta.url).pathname}`);
const domain = globalThis as typeof globalThis & { [key]?: ProcessStore };
export const jobRegistry = new JobRegistry(domain[key] ??= createStore());

export function hasUnfinishedJobs(sessionId: string): boolean {
  return jobRegistry.hasUnfinished(sessionId);
}
