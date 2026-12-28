import { escapeJobText, escapeJobXmlText } from "../xml.js";
import { sendToSession, wakeSession } from "./delivery.js";
import { JOB_RESULT_MESSAGE, systemReminder, type JobResultSummary, type StopOrigin } from "./records.js";
import { jobRegistry, type Job, type JobOutcome, type Reservation, type StopCause, type StopReason } from "./registry.js";

export type JobCleanup = "not_required" | "confirmed" | "deferred_on_quit" | "unconfirmed";
export type StopOutcome = string | { block: string; cleanup?: JobCleanup; error?: string };

type NaturalOutcome = Exclude<JobOutcome, "cancelled" | "unknown">;
export type CancelIntent = { kind: "cancel"; by: StopReason; cause?: StopCause; origin?: StopOrigin };
export type EndIntent = { kind: NaturalOutcome } | CancelIntent;

export interface JobControl {
  /** Idempotent early interrupt requested immediately after the stop tree is sealed. */
  abort?(intent: EndIntent): void;
  stop(reason: StopReason, cause?: StopCause): Promise<StopOutcome>;
  /** Claim a leader exit that Node has already observed, before a later cancellation. */
  checkExit?(): void;
  cleanupFailureBlock?(error: string, outcome: JobOutcome): string;
}

export function isQuitIntent(intent: EndIntent): boolean {
  return intent.kind === "cancel" && (
    (intent.by === "session_closed" && intent.cause === "quit")
    || (intent.by === "owner_stopped" && intent.origin === "quit")
  );
}

function stopOrigin(intent: EndIntent): StopOrigin | undefined {
  if (intent.kind !== "cancel") return intent.kind;
  switch (intent.by) {
    case "owner_stopped": return intent.origin;
    case "session_closed": case "user": return intent.cause;
    default: return intent.by;
  }
}

const origins: Record<StopOrigin, string> = {
  jobs_panel: "the user requested a stop in the jobs panel",
  model: "the model requested cancellation",
  branch_left: "the session left the branch",
  quit: "pi is exiting",
  dispose: "the SDK session was disposed",
  switch: "the session switched",
  fork: "the session was forked",
  reload: "extensions reloaded",
  failed: "an ancestor job failed",
  timed_out: "an ancestor job timed out",
  completed: "an ancestor job completed",
};

export interface JobEnd {
  id: string;
  intent: EndIntent;
  outcome: JobOutcome;
  cleanup: JobCleanup;
  stoppedDescendantIds: string[];
  error?: string;
}

export function startJob(job: Job, control: JobControl, reservation?: Reservation): void {
  if (job.state !== "running" || jobRegistry.get(job.id)) throw new Error(`Cannot start job ${job.id}.`);
  job.control = control;
  jobRegistry.add(job, reservation);
}

function stopIntro(reason: StopReason, cause: StopCause | undefined, count: number): string | undefined {
  switch (reason) {
    case "model":
    case "branch_left": return undefined;
    case "owner_stopped": return "The owning job was stopping, so shutdown was requested for its background jobs.";
    case "user":
      if (cause === "jobs_panel") return count === 1 ? "The user requested a stop for this background job:" : "The user requested a stop for these background jobs:";
      break;
    case "session_closed":
      switch (cause) {
        case "quit": return "pi is exiting and requested shutdown of these background jobs:";
        case "dispose": return "The SDK session was disposed. Shutdown was requested for these background jobs:";
        case "switch": return "The session switched. Shutdown was requested for these background jobs:";
        case "fork": return "This session was forked. Shutdown was requested for these background jobs in the original session:";
        case "reload": return "pi reloaded its extensions. Shutdown was requested for these background jobs:";
      }
  }
  throw new Error(`Invalid stop cause for ${reason}: ${cause ?? "missing"}.`);
}

interface ReceiptPart { summary: JobResultSummary; block: string }

function receipt(parts: ReceiptPart[], intent: EndIntent) {
  const jobs = parts.map(({ summary }) => summary);
  const lines = parts.map(({ block }) => block);
  if (intent.kind === "cancel") {
    const source = intent.origin ? ` Original trigger: ${origins[intent.origin]}.` : "";
    lines.unshift(stopIntro(intent.by, intent.cause, jobs.length)! + source);
  }
  return {
    customType: JOB_RESULT_MESSAGE, text: systemReminder(lines.join("\n")), jobs,
    endedJobIds: jobs.map(({ id }) => id),
    ...(intent.kind === "cancel" ? { reason: intent.by, cause: intent.cause } : {}),
    ...(intent.kind === "cancel" && intent.origin ? { origin: intent.origin } : {}),
  };
}

export function sendsReceipt(intent: EndIntent): boolean {
  return intent.kind !== "cancel" || (intent.by !== "model" && intent.by !== "branch_left");
}

interface Completion { job: Job; result: JobEnd; block: string }

/** Remove active records and enqueue their receipts before notifying registry observers. */
function publish(completed: Completion[], intent: EndIntent): void {
  const byOwner = new Map<string, ReceiptPart[]>();
  jobRegistry.batch(() => {
    for (const { job, result, block } of completed) {
      const { id, kind, summary, ownerSessionId } = job;
      jobRegistry.markEnded(id, result.outcome);
      const parts = byOwner.get(ownerSessionId) ?? [];
      const explicitCleanup =
        result.cleanup === "unconfirmed" || result.cleanup === "deferred_on_quit"
        || (result.cleanup === "confirmed" && isQuitIntent(intent))
          ? result.cleanup
          : undefined;
      parts.push({ summary: {
        id, kind, summary, outcome: result.outcome, durationMs: Math.max(0, Date.now() - job.startedAt),
        ...(job.kind === "subagent" ? { agentType: job.agentType } : {}),
        ...(explicitCleanup ? { cleanup: explicitCleanup } : {}),
      }, block });
      byOwner.set(ownerSessionId, parts);
    }
    for (const [owner, parts] of byOwner) {
      if (!sendsReceipt(intent)) {
        wakeSession(owner);
        continue;
      }
      const wake = intent.kind !== "cancel" || (intent.by === "user" && jobRegistry.currentSubagentJob(owner)?.state === "running");
      sendToSession(owner, receipt(parts, intent), {
        wake, select: (ids) => receipt(parts.filter(({ summary }) => ids.has(summary.id)), intent),
      });
    }
  });
}

export function finishJob(id: string, outcome: NaturalOutcome, block: string): boolean {
  const job = jobRegistry.get(id);
  if (job?.state !== "running") return false;
  const intent: EndIntent = { kind: outcome };
  const result: JobEnd = { id, intent, outcome, cleanup: "not_required", stoppedDescendantIds: [] };
  publish([{ job, result, block }], intent);
  return true;
}

interface Claim {
  job: Job;
  intent: EndIntent;
  children?: Promise<StopResult[]>;
  openings?: Promise<void>[];
  abortError?: unknown;
  resolve(result: JobEnd): void;
}

export interface StopResult extends JobEnd { won: boolean }

function claim(job: Job, intent: EndIntent, tree: Claim[], startWork: Array<() => void>): Claim {
  let resolve!: (result: JobEnd) => void;
  const done = new Promise<JobEnd>((accept) => { resolve = accept; });
  job.ending = { intent, done };
  jobRegistry.markStopping(job.id);
  const owned = job.kind === "subagent" ? jobRegistry.owned(job.sessionId) : [];
  const children = owned.length
    ? stopGroup(owned, { kind: "cancel", by: "owner_stopped", origin: stopOrigin(intent) }, tree, startWork)
    : undefined;
  const item: Claim = { job, intent, children, resolve };
  if (job.kind === "subagent") tree.push(item);
  return item;
}

/** Only notify abort listeners after every managed descendant has an immutable stop claim. */
function seal(tree: Claim[]): void {
  for (const item of tree) if (item.job.kind === "subagent") {
    item.openings = jobRegistry.cancelOpenings(item.job.sessionId);
    wakeSession(item.job.sessionId);
  }
  for (const item of tree) {
    if (item.intent.kind === "completed") continue;
    try { item.job.control?.abort?.(item.intent); }
    catch (error) { item.abortError = error; }
  }
}

async function bounded<T>(operation: Promise<T>, label: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`Could not confirm shutdown of ${label}.`)), 5000);
    })]);
  } finally { clearTimeout(timeout); }
}

function normalizeStopOutcome(raw: StopOutcome, intent: EndIntent): { block: string; cleanup: JobCleanup; error?: string } {
  const fallback: JobCleanup = intent.kind === "cancel" || intent.kind === "timed_out" ? "confirmed" : "not_required";
  if (typeof raw === "string") return { block: raw, cleanup: fallback };
  return { block: raw.block, cleanup: raw.cleanup ?? fallback, error: raw.error };
}

async function clean(claim: Claim, intent: EndIntent, complete?: () => Promise<StopOutcome>): Promise<Completion> {
  const { job } = claim;
  const openingsWait: Promise<unknown> | undefined = claim.openings?.length
    ? bounded(Promise.all(claim.openings), "pending child launches").then(() => undefined, (error: unknown) => error)
    : undefined;
  const descendants = claim.children ? await claim.children : [];
  const openingError = openingsWait ? await openingsWait : undefined;
  const result: JobEnd = {
    id: job.id, intent, outcome: intent.kind === "cancel" ? "cancelled" : intent.kind,
    cleanup: intent.kind === "cancel" || intent.kind === "timed_out" ? "confirmed" : "not_required",
    stoppedDescendantIds: descendants.flatMap((end) => end.won ? [...end.stoppedDescendantIds, end.id] : []),
  };
  try {
    const operation = intent.kind === "cancel" ? job.control!.stop(intent.by, intent.cause) : complete!();
    const raw = job.kind === "shell" ? await operation : await bounded(operation, `subagent se_${job.sessionId}`);
    const normalized = normalizeStopOutcome(raw, intent);
    if (claim.abortError) throw claim.abortError;
    if (openingError) throw openingError;
    if (normalized.cleanup === "unconfirmed") throw new Error(normalized.error ?? "Shutdown could not be confirmed.");
    if (descendants.some(end => end.cleanup === "unconfirmed")) throw new Error("Could not confirm shutdown of all descendant jobs.");
    if (normalized.cleanup === "deferred_on_quit" || descendants.some(end => end.cleanup === "deferred_on_quit")) {
      result.cleanup = "deferred_on_quit";
    } else {
      result.cleanup = normalized.cleanup;
    }
    return { job, result, block: normalized.block };
  } catch (error) {
    result.cleanup = "unconfirmed";
    // A user cancellation requests a stop, not task failure. If shutdown cannot be confirmed,
    // the task's final outcome remains unknown; real timeout/failure/lifecycle cleanup stays failed.
    result.outcome = intent.kind === "cancel" && intent.by === "user" ? "unknown" : "failed";
    const timeout = intent.kind === "timed_out" ? "Timed out. " : "";
    const process = job.kind === "shell" ? ` Last known PID: ${job.pid}. Log: ${job.outputPath}. It may still be running.` : "";
    result.error = `${timeout}Stop unconfirmed.${process} ${error instanceof Error ? error.message : String(error)}`;
    if (job.control?.cleanupFailureBlock && sendsReceipt(intent)) {
      try { return { job, result, block: job.control.cleanupFailureBlock(result.error, result.outcome) }; }
      catch { /* A formatter failure must not strand the stop claim. */ }
    }
    const tag = `${job.kind}_result`;
    const session = job.kind === "subagent" ? ` session_id="se_${escapeJobText(job.sessionId)}"` : "";
    const block = `<${tag} job_id="${escapeJobText(job.id)}"${session} state="${result.outcome}">\n<error>${escapeJobXmlText(result.error)}</error>\n</${tag}>`;
    return { job, result, block };
  }
}

function completeClaims(claims: Claim[], intent: EndIntent, complete?: () => Promise<StopOutcome>): void {
  if (!claims.length) return;
  // Descendants have already been claimed synchronously. A sibling does not wait for another sibling.
  void Promise.all(claims.map((item) => clean(item, intent, complete))).then((completed) => {
    try { publish(completed, intent); }
    finally { completed.forEach(({ result }, index) => claims[index].resolve(result)); }
  });
}

/** Lock the outcome synchronously, before OS cleanup, abort, or reading a log. */
export function finishJobAfter(id: string, outcome: NaturalOutcome, complete: () => Promise<StopOutcome>): boolean {
  const job = jobRegistry.get(id);
  if (job?.state !== "running") return false;
  const intent: EndIntent = { kind: outcome };
  jobRegistry.batch(() => {
    const tree: Claim[] = [];
    const startWork: Array<() => void> = [];
    const item = claim(job, intent, tree, startWork);
    seal(tree);
    startWork.push(() => completeClaims([item], intent, complete));
    for (const start of startWork) start();
  });
  return true;
}

function stopGroup(jobs: Job[], intent: CancelIntent, tree: Claim[], startWork: Array<() => void>): Promise<StopResult[]> {
  const claims: Claim[] = [];
  const results = jobs.map((job) => {
    if (job.state === "running") job.control?.checkExit?.();
    const won = job.state === "running" && !!job.control;
    if (won) claims.push(claim(job, intent, tree, startWork));
    return job.ending?.done.then((result) => ({ ...result, won }));
  });
  if (claims.length) startWork.push(() => completeClaims(claims, intent));
  return Promise.all(results.filter((item): item is Promise<StopResult> => !!item));
}

/** One result per selected root in input order, including earlier winners of a race. */
export async function stopSelectedJobs(ids: readonly string[], reason: StopReason, cause?: StopCause): Promise<StopResult[]> {
  stopIntro(reason, cause, 0);
  const selected = [...new Set(ids)].map((id) => jobRegistry.get(id)).filter((job): job is Job => !!job);
  if (!selected.length) return [];
  const parents = selected.filter((job) => job.kind === "subagent");
  const roots = selected.filter((job) => !parents.some((parent) =>
    job !== parent && jobRegistry.isWithin(job.ownerSessionId, parent.sessionId)));
  return jobRegistry.batch(() => {
    const tree: Claim[] = [];
    const startWork: Array<() => void> = [];
    const done = stopGroup(roots, { kind: "cancel", by: reason, cause }, tree, startWork);
    seal(tree);
    for (const start of startWork) start();
    return done;
  });
}

/** UI and lifecycle callers surface cleanup errors; the jobs tool reports mixed outcomes per target. */
export async function stopJobs(ids: readonly string[], reason: StopReason, cause?: StopCause): Promise<string[]> {
  const results = await stopSelectedJobs(ids, reason, cause);
  const failures = results.filter((result) => result.error);
  if (failures.length) throw new Error(failures.map((result) => `${result.id}: ${result.error}`).join("\n"));
  return results.flatMap((result) => result.won ? [...result.stoppedDescendantIds, result.id] : []);
}

export async function stopOwnedJobs(sessionId: string, reason: StopReason, cause?: StopCause): Promise<string[]> {
  stopIntro(reason, cause, 0);
  const { stopping, openings } = jobRegistry.batch(() => ({
    stopping: stopJobs(jobRegistry.owned(sessionId).map(({ id }) => id), reason, cause),
    openings: jobRegistry.cancelOpenings(sessionId),
  }));
  if (!openings.length) return stopping;
  const launched = bounded(Promise.all(openings), "pending launches");
  const [result, pending] = await Promise.allSettled([stopping, launched]);
  if (result.status === "rejected") throw result.reason;
  if (pending.status === "rejected") throw pending.reason;
  return result.value;
}

export function stopJobsOnSignal(): Promise<string[]> {
  return jobRegistry.batch(() => {
    const stopping = stopJobs(jobRegistry.all().map(({ id }) => id), "session_closed", "quit");
    jobRegistry.cancelOpenings();
    return stopping;
  });
}
