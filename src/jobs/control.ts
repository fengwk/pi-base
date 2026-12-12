import { escapeXml } from "../xml.js";
import { sendToSession, wakeSession } from "./delivery.js";
import { JOB_RESULT_MESSAGE, systemReminder, type JobResultSummary } from "./records.js";
import { jobRegistry, type Job, type JobOutcome, type Reservation, type StopCause, type StopReason } from "./registry.js";

export interface JobControl {
  stop(reason: StopReason, cause?: StopCause): Promise<string>;
  /** Claim a leader exit that Node has already observed, before a later cancellation. */
  checkExit?(): void;
}

type NaturalOutcome = Exclude<JobOutcome, "cancelled">;
export type EndIntent = { kind: NaturalOutcome } | { kind: "cancel"; by: StopReason; cause?: StopCause };
export interface JobEnd {
  id: string;
  intent: EndIntent;
  outcome: JobOutcome;
  cleanup: "not_required" | "confirmed" | "deferred_on_quit" | "unconfirmed";
  stoppedDescendantIds: string[];
  error?: string;
}

export function startJob(job: Job, control: JobControl, reservation?: Reservation): void {
  if (job.state !== "running" || jobRegistry.get(job.id)) throw new Error(`Cannot start job ${job.id}.`);
  job.control = control;
  jobRegistry.add(job, reservation);
}

export function hasUnfinishedJobs(sessionId: string): boolean {
  return jobRegistry.owned(sessionId).length > 0 || jobRegistry.hasOpening(sessionId);
}

function stopIntro(reason: StopReason, cause: StopCause | undefined, count: number): string | undefined {
  switch (reason) {
    case "model":
    case "branch_left": return undefined;
    case "owner_stopped": return "You were stopped, so these background jobs you started were stopped too:";
    case "user":
      if (cause === "turn_aborted") return "The run was interrupted, so these background jobs were stopped:";
      if (cause === "jobs_panel") return count === 1 ? "The user stopped this background job:" : "The user stopped these background jobs:";
      break;
    case "session_closed":
      switch (cause) {
        case "quit": return "pi is exiting and requested shutdown of these background jobs:";
        case "switch": return "The user switched to another session, so these background jobs were stopped:";
        case "fork": return "This conversation was forked into a new session, so these background jobs were stopped here:";
        case "reload": return "pi reloaded its extensions, so these background jobs were stopped:";
      }
  }
  throw new Error(`Invalid stop cause for ${reason}: ${cause ?? "missing"}.`);
}

interface ReceiptPart { summary: JobResultSummary; block: string }

function receipt(parts: ReceiptPart[], intent: EndIntent) {
  const jobs = parts.map(({ summary }) => summary);
  const lines = parts.map(({ block }) => block);
  if (intent.kind === "cancel") {
    const failed = jobs.some((job) => job.outcome === "failed");
    lines.unshift(failed ? "Some background jobs could not be confirmed stopped. Check each result below."
      : stopIntro(intent.by, intent.cause, jobs.length)!);
    if (!failed && jobs.some((job) => job.kind === "subagent")) {
      lines.push("Tip: A stopped subagent keeps its session; resume it with task if you still need it.");
    }
  }
  return {
    customType: JOB_RESULT_MESSAGE, text: systemReminder(lines.join("\n")), jobs,
    endedJobIds: jobs.map(({ id }) => id),
    ...(intent.kind === "cancel" ? { reason: intent.by, cause: intent.cause } : {}),
  };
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
      parts.push({ summary: { id, kind, summary, outcome: result.outcome }, block });
      byOwner.set(ownerSessionId, parts);
    }
    for (const [owner, parts] of byOwner) {
      if (intent.kind === "cancel" && (intent.by === "model" || intent.by === "branch_left")) {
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
  children: Promise<StopResult[]>;
  resolve(result: JobEnd): void;
}

export interface StopResult extends JobEnd { won: boolean }

function claim(job: Job, intent: EndIntent): Claim {
  let resolve!: (result: JobEnd) => void;
  const done = new Promise<JobEnd>((accept) => { resolve = accept; });
  job.ending = { intent, done };
  jobRegistry.markStopping(job.id);
  const children = job.kind === "subagent"
    ? stopGroup(jobRegistry.owned(job.sessionId), { kind: "cancel", by: "owner_stopped" })
    : Promise.resolve([]);
  return { job, children, resolve };
}

async function boundedAbort(job: Job, operation: Promise<string>): Promise<string> {
  if (job.kind !== "subagent") return operation; // OS termination owns its own deadline.
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`Could not confirm shutdown of subagent se_${job.sessionId}.`)), 5000);
    })]);
  } finally { clearTimeout(timeout); }
}

async function clean(claim: Claim, intent: EndIntent, complete?: () => Promise<string>): Promise<Completion> {
  const { job } = claim;
  const descendants = await claim.children;
  const result: JobEnd = {
    id: job.id, intent, outcome: intent.kind === "cancel" ? "cancelled" : intent.kind,
    cleanup: intent.kind === "cancel" && intent.cause === "quit" ? "deferred_on_quit"
      : intent.kind === "cancel" || intent.kind === "timed_out" ? "confirmed" : "not_required",
    stoppedDescendantIds: descendants.flatMap((end) => end.won ? [...end.stoppedDescendantIds, end.id] : []),
  };
  try {
    const block = await boundedAbort(job, intent.kind === "cancel" ? job.control!.stop(intent.by, intent.cause) : complete!());
    const failure = descendants.find((end) => end.cleanup === "unconfirmed");
    if (failure) throw new Error(`Could not stop descendant ${failure.id}: ${failure.error}`);
    return { job, result, block };
  } catch (error) {
    result.cleanup = "unconfirmed";
    result.outcome = "failed";
    const hint = job.kind === "shell" ? ` It may still be running. Check PID ${job.pid} and ${job.outputPath} before restarting it.` : "";
    result.error = `${intent.kind === "timed_out" ? "Timed out. " : ""}${error instanceof Error ? error.message : String(error)}${hint}`;
    const tag = `${job.kind}_result`;
    const session = job.kind === "subagent" ? ` session_id="se_${escapeXml(job.sessionId)}"` : "";
    const block = `<${tag} job_id="${escapeXml(job.id)}"${session} state="failed">\n<error>${escapeXml(result.error)}</error>\n</${tag}>`;
    return { job, result, block };
  }
}

function completeClaims(claims: Claim[], intent: EndIntent, complete?: () => Promise<string>): void {
  if (!claims.length) return;
  // Descendants have already been claimed synchronously. A sibling does not wait for another sibling.
  void Promise.all(claims.map((item) => clean(item, intent, complete))).then((completed) => {
    try { publish(completed, intent); }
    finally { completed.forEach(({ result }, index) => claims[index].resolve(result)); }
  });
}

/** Lock the outcome synchronously, before OS cleanup, abort, or reading a log. */
export function finishJobAfter(id: string, outcome: NaturalOutcome, complete: () => Promise<string>): boolean {
  const job = jobRegistry.get(id);
  if (job?.state !== "running") return false;
  const intent: EndIntent = { kind: outcome };
  jobRegistry.batch(() => {
    const item = claim(job, intent);
    if (job.kind === "subagent") {
      jobRegistry.cancelOpenings(job.sessionId);
      wakeSession(job.sessionId);
    }
    completeClaims([item], intent, complete);
  });
  return true;
}

function stopGroup(jobs: Job[], intent: Extract<EndIntent, { kind: "cancel" }>): Promise<StopResult[]> {
  const claims: Claim[] = [];
  const results = jobs.map((job) => {
    if (job.state === "running") job.control?.checkExit?.();
    const won = job.state === "running" && !!job.control;
    if (won) claims.push(claim(job, intent));
    return job.ending?.done.then((result) => ({ ...result, won }));
  });
  // Abort listeners may re-enter, so release them only after the synchronous tree walk.
  for (const { job } of claims) if (job.kind === "subagent") {
    queueMicrotask(() => { jobRegistry.cancelOpenings(job.sessionId); wakeSession(job.sessionId); });
  }
  completeClaims(claims, intent);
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
  return jobRegistry.batch(() => stopGroup(roots, { kind: "cancel", by: reason, cause }));
}

/** UI and lifecycle callers surface cleanup errors; the jobs tool reports mixed outcomes per target. */
export async function stopJobs(ids: readonly string[], reason: StopReason, cause?: StopCause): Promise<string[]> {
  const results = await stopSelectedJobs(ids, reason, cause);
  const failures = results.filter((result) => result.error);
  if (failures.length) throw new Error(failures.map((result) => `${result.id}: ${result.error}`).join("\n"));
  return results.flatMap((result) => result.won ? [...result.stoppedDescendantIds, result.id] : []);
}

export function stopOwnedJobs(sessionId: string, reason: StopReason, cause?: StopCause): Promise<string[]> {
  const stopping = stopJobs(jobRegistry.owned(sessionId).map(({ id }) => id), reason, cause);
  jobRegistry.cancelOpenings(sessionId);
  return stopping;
}

export function stopJobsOnSignal(): Promise<string[]> {
  const stopping = stopJobs(jobRegistry.all().map(({ id }) => id), "session_closed", "quit");
  jobRegistry.cancelOpenings();
  return stopping;
}
