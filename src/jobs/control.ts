import { sendToSession, wakeSession } from "./delivery.js";
import { JOB_RESULT_MESSAGE, systemReminder, type JobResultDetails } from "./records.js";
import { jobTable, type Job, type StopCause, type StopReason } from "./registry.js";

export interface JobControl {
  stop(reason: StopReason): Promise<string>;
}

type NaturalOutcome = "completed" | "failed" | "timed_out";
interface StoppedJob {
  job: Job;
  block: string;
}

const controls = new Map<string, JobControl>();
const stopping = new Map<string, Promise<string[]>>();

export function startJob(job: Job, control: JobControl): void {
  if (job.state !== "running" || jobTable.get(job.id)) throw new Error(`Cannot start job ${job.id}.`);
  controls.set(job.id, control);
  jobTable.add(job);
}

export function hasUnfinishedJobs(sessionId: string): boolean {
  return jobTable.owned(sessionId).length > 0;
}

export function finishJob(id: string, outcome: NaturalOutcome, block: string): boolean {
  const job = jobTable.get(id);
  if (job?.state !== "running" || !jobTable.markEnded(id, outcome)) return false;
  controls.delete(id);
  sendReceipt(job.ownerSessionId, [job], outcome, block, true);
  return true;
}

function sendReceipt(
  sessionId: string, jobs: Job[], outcome: NaturalOutcome | "cancelled", text: string, wake: boolean,
  reason?: StopReason, cause?: StopCause,
): void {
  const details: JobResultDetails = {
    endedJobIds: jobs.map(({ id }) => id),
    jobs: jobs.map(({ id, kind, summary }) => ({ id, kind, summary, outcome })),
    ...(reason === undefined ? {} : { reason }),
    ...(cause === undefined ? {} : { cause }),
  };
  sendToSession(sessionId, {
    customType: JOB_RESULT_MESSAGE, text: systemReminder(text), ...details,
  }, { wake });
}

function stopIntro(reason: StopReason, cause: StopCause | undefined, count: number): string | undefined {
  switch (reason) {
    case "model":
    case "branch_left":
      return undefined;
    case "owner_stopped":
      return "You were stopped, so these background jobs you started were stopped too:";
    case "user":
      if (cause === "turn_aborted") return "The user stopped your turn and these background jobs:";
      if (cause === "jobs_panel") return count === 1
        ? "The user stopped this background job:"
        : "The user stopped these background jobs:";
      break;
    case "session_closed":
      switch (cause) {
        case "quit": return "pi exited, so these background jobs were stopped:";
        case "switch": return "The user switched to another session, so these background jobs were stopped:";
        case "fork": return "This conversation was forked into a new session, so these background jobs were stopped here:";
        case "reload": return "pi reloaded its extensions, so these background jobs were stopped:";
      }
  }
  throw new Error(`Invalid stop cause for ${reason}: ${cause ?? "missing"}.`);
}

async function stopGroup(jobs: Job[], reason: StopReason, cause?: StopCause): Promise<string[]> {
  const byOwner = new Map<string, StoppedJob[]>();
  const settled = await Promise.allSettled(jobs.map(async (job) => {
    const pending = stopping.get(job.id);
    if (pending) {
      await pending;
      return [];
    }
    const control = controls.get(job.id);
    if (!control || job.state !== "running") return [];

    // Install the shared stop before changing state, which synchronously notifies observers.
    const stop = Promise.resolve().then(async () => {
      let children: string[] = [];
      let block: string | undefined;
      let ended = false;
      try {
        try {
          if (job.kind === "subagent") children = await stopOwnedJobs(job.sessionId, "owner_stopped");
        } finally {
          // A child stop failure must not prevent stopping the parent after the children settle.
          block = await control.stop(reason);
        }
      } finally {
        controls.delete(job.id);
        ended = jobTable.markEnded(job.id, "cancelled");
        if (ended && block !== undefined) {
          const receipts = byOwner.get(job.ownerSessionId) ?? [];
          receipts.push({ job, block });
          byOwner.set(job.ownerSessionId, receipts);
        }
      }
      return ended ? [...children, job.id] : children;
    });
    stopping.set(job.id, stop);
    jobTable.markStopping(job.id);
    if (job.kind === "subagent") wakeSession(job.sessionId);
    try {
      return await stop;
    } finally {
      stopping.delete(job.id);
    }
  }));

  for (const [sessionId, receipts] of byOwner) {
    const intro = stopIntro(reason, cause, receipts.length);
    if (!intro) continue;
    const lines = [intro, ...receipts.map(({ block }) => block)];
    if (receipts.some(({ job }) => job.kind === "subagent")) {
      lines.push("Tip: A stopped subagent keeps its session; resume it with task if you still need it.");
    }
    const wake = reason === "user" && jobTable.currentSubagentJob(sessionId)?.state === "running";
    sendReceipt(sessionId, receipts.map(({ job }) => job), "cancelled", lines.join("\n"), wake, reason, cause);
  }
  // Even stops with no receipt (including rejected handlers) must release any owner hold.
  for (const sessionId of new Set(jobs.map(({ ownerSessionId }) => ownerSessionId))) wakeSession(sessionId);
  return settled.flatMap((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

export async function stopJobs(ids: readonly string[], reason: StopReason, cause?: StopCause): Promise<string[]> {
  stopIntro(reason, cause, 0); // Validate before touching any job, even for an empty selection.
  const selected = [...new Set(ids)].map((id) => jobTable.get(id))
    .filter((job): job is Job => job !== undefined && job.state !== "ended");
  const parents = selected.filter((job) => job.kind === "subagent");
  return stopGroup(selected.filter((job) => !parents.some((parent) =>
    job !== parent && jobTable.isWithin(job.ownerSessionId, parent.sessionId))), reason, cause);
}

export function stopOwnedJobs(sessionId: string, reason: StopReason, cause?: StopCause): Promise<string[]> {
  return stopJobs(jobTable.owned(sessionId).map(({ id }) => id), reason, cause);
}

/** Print/json shutdown must cover every tree, including sessions not currently holding. */
export function stopJobsOnSignal(): Promise<string[]> {
  return stopJobs([...controls.keys()], "session_closed", "quit");
}
