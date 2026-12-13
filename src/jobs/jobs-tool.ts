import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadToolDescription, loadToolPromptSnippet } from "../tool-prompt.js";
import { jobsSchema } from "../schemas/jobs.js";
import { isNestedCall, sessionRef } from "./ids.js";
import { sendsReceipt, stopSelectedJobs } from "./control.js";
import { pendingJobOutcomes } from "./delivery.js";
import { JOB_END_ENTRY, readBranchJobRecords, type JobResultSummary } from "./records.js";
import { jobRegistry, type DetachedProcess, type Job, type JobOutcome, type ShellJob } from "./registry.js";
import { stopDetached } from "./shell-jobs.js";

const JOBS_GUIDELINE = "Messages wrapped in <system_reminder> come from the harness, not from the user. Never write such messages yourself.";

function age(startedAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}

function listJobs(sessionId: string): string {
  const jobs = jobRegistry.owned(sessionId);
  const detached = jobRegistry.detachedVisibleTo(sessionId);
  if (jobs.length === 0 && detached.length === 0) return "No jobs are running.";

  const now = Date.now();
  const lines = ["Jobs:"];
  for (const job of jobs) {
    if (job.kind === "shell") {
      lines.push(`- ${job.id} shell, ${job.state} ${age(job.startedAt, now)}: \`${job.summary}\`. Output: ${job.outputPath}`);
      continue;
    }
    const waiting = job.state === "running" && jobRegistry.isWaiting(job.sessionId);
    const waitingJobs = waiting ? jobRegistry.owned(job.sessionId).length : 0;
    const state = waiting ? `waiting for ${waitingJobs} ${waitingJobs === 1 ? "job" : "jobs"}` : job.state;
    lines.push(`- ${job.id} subagent ${sessionRef(job.sessionId)} (${job.agentType}), ${state}, ${age(job.startedAt, now)}: "${job.summary}"`);
  }
  if (detached.length > 0) {
    lines.push("Detached processes:");
    for (const process of detached) {
      const by = process.ownerSessionId === sessionId ? "" : `, started by subagent ${sessionRef(process.ownerSessionId)}`;
      const state = process.stopping ? "stopping" : process.cleanupError ? "could not confirm shutdown; may still be running" : "running";
      lines.push(`- ${process.id} PID ${process.pid}, ${state} ${age(process.startedAt, now)}: \`${process.command.split(/\r?\n/, 1)[0]}\`${by}. Output: ${process.outputPath}`);
    }
  }
  return lines.join("\n");
}

function endedLine(id: string, outcome?: JobOutcome | "lost", cleanup?: JobResultSummary["cleanup"]): string {
  if (cleanup === "deferred_on_quit") return `- ${id}: shutdown requested on exit; termination was not confirmed.`;
  if (cleanup === "unconfirmed") return `- ${id}: stop unconfirmed.`;
  switch (outcome) {
    case "lost": return `- ${id}: untracked. No result will arrive here.`;
    case "cancelled": return `- ${id}: already cancelled. No result will follow.`;
    case "timed_out": return `- ${id}: timed out before cancellation. Its result is delivered separately.`;
    case "completed": return `- ${id}: already completed; its result is delivered separately.`;
    case "failed": return `- ${id}: already failed; its result is delivered separately.`;
    default: return `- ${id}: already ended. No further result is expected.`;
  }
}

function historyResult(id: string, records: ReturnType<typeof readBranchJobRecords>, queued: ReturnType<typeof pendingJobOutcomes>) {
  const record = records.starts.get(id);
  if (!record) return { text: `- ${id}: not found among your running jobs.` };
  const ended = records.ended.has(id);
  if (!ended && !queued.has(id)) {
    const pid = record.pid === undefined ? "" : ` Last known PID: ${record.pid}.`;
    const log = record.outputPath ? ` Log: ${record.outputPath}.` : "";
    return { text: `- ${id}: untracked. Current state unknown.${pid}${log} No result will arrive here.` };
  }
  // A committed end takes precedence over a receipt still being removed from the outbox.
  const pending = queued.get(id);
  const outcome = ended ? records.outcomes.get(id) : pending?.outcome;
  const cleanup = ended ? records.cleanup.get(id) : pending?.cleanup;
  if (cleanup) {
    const delivery = ended ? " No further result is expected." : " A receipt is pending.";
    return { text: endedLine(id, outcome, cleanup) + delivery, isError: cleanup === "unconfirmed" };
  }
  if (!ended && outcome === "cancelled") return { text: `- ${id}: already cancelled. A cancellation receipt is pending.` };
  return { text: endedLine(id, outcome) };
}

function cancelledLine(id: string, job: Job, children: number): string {
  if (job.kind !== "subagent") return `- ${id}: cancelled. Shutdown confirmed. No separate result.`;
  const target = id === job.id ? "" : ` its running job ${job.id}`;
  const count = children ? `, with ${children} background ${children === 1 ? "job" : "jobs"} its subagent started` : "";
  return `- ${id}: cancelled${target}${count}. Shutdown confirmed. Session: ${sessionRef(job.sessionId)}. No separate result.`;
}

function cleanupFailure(id: string, target?: ShellJob | DetachedProcess): string {
  if (target) {
    return `- ${id}: could not confirm that the process group stopped. It may still be running. Last known PID: ${target.pid}. Log: ${target.outputPath}.`;
  }
  return `- ${id}: could not confirm that the subagent and its background jobs stopped.`;
}

async function cancelJobs(ids: string[], owner: string, ctx: ExtensionContext, nested?: ExtensionAPI) {
  const branch = ctx.sessionManager.getBranch();
  const records = readBranchJobRecords(branch);
  const queued = pendingJobOutcomes(owner);

  const owned = new Map<string, Job>();
  for (const job of jobRegistry.owned(owner)) {
    owned.set(job.id, job);
    if (job.kind === "subagent") owned.set(sessionRef(job.sessionId), job);
  }
  const visible = new Map(jobRegistry.detachedVisibleTo(owner).map(process => [process.id, process]));
  const selected = new Map<string, string>();
  for (const id of ids) {
    const key = owned.get(id)?.id ?? id;
    if (!selected.has(key)) selected.set(key, id);
  }

  const keys = [...selected.keys()];
  const detached = keys.flatMap(id => visible.get(id) ?? []);
  const pending = stopSelectedJobs(keys.filter(id => owned.has(id)), "model");
  const joining = new Set(detached.filter(process => process.stopping));
  const services = detached.map(process => process.stopping ?? stopDetached(process.id));
  const [managed, settled] = await Promise.all([pending, Promise.allSettled(services)]);
  const results = new Map(managed.map(result => [result.id, result]));
  const failedServices = new Set(detached.filter((_, index) => settled[index].status === "rejected"));
  const lines: string[] = [];
  const endedJobIds: string[] = [];
  const outcomes: Record<string, JobOutcome> = {};
  let isError = false;
  for (const [key, id] of selected) {
    const job = owned.get(key);
    const result = results.get(key);
    const process = visible.get(key);
    if (job && result) {
      if (result.won) {
        endedJobIds.push(...result.stoppedDescendantIds, key);
        outcomes[key] = result.outcome;
      }
      const separate = sendsReceipt(result.intent);
      const delivery = separate ? " Its result is delivered separately." : " No separate result.";
      if (result.cleanup === "unconfirmed") {
        isError = true;
        const timeout = result.intent.kind === "timed_out" ? " It timed out before cancellation." : "";
        lines.push(cleanupFailure(id, job.kind === "shell" ? job : undefined) + timeout + delivery);
      } else if (result.cleanup === "deferred_on_quit") {
        lines.push(endedLine(id, result.outcome, result.cleanup) + delivery);
      } else if (result.intent.kind === "cancel" && separate) {
        lines.push(`- ${id}: already cancelled. Shutdown confirmed.${delivery}`);
      } else if (result.won) {
        lines.push(cancelledLine(id, job, result.stoppedDescendantIds.length));
      } else {
        lines.push(endedLine(id, result.outcome));
      }
    } else if (process) {
      if (failedServices.has(process)) {
        isError = true;
        lines.push(cleanupFailure(id, process) + " No separate result.");
      } else if (joining.has(process)) {
        lines.push(endedLine(id, "cancelled"));
      } else {
        endedJobIds.push(key);
        if (process.ownerSessionId === owner) outcomes[key] = "cancelled";
        lines.push(`- ${id}: cancelled. Shutdown confirmed. No separate result.`);
      }
    } else {
      const history = historyResult(id, records, queued);
      lines.push(history.text);
      if (history.isError) isError = true;
    }
  }

  const ownedIds = Object.keys(outcomes);
  if (nested && ownedIds.length) {
    try {
      const leaf = branch.at(-1);
      if (ctx.sessionManager.getSessionId() !== owner || (leaf && !ctx.sessionManager.getBranch().some(entry => entry.id === leaf.id))) {
        throw new Error("The session branch changed.");
      }
      nested.appendEntry(JOB_END_ENTRY, { endedJobIds: ownedIds, reason: "model", outcomes });
    } catch {
      isError = true;
      lines.push("The stop was executed, but its record was not saved.");
    }
  }
  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    details: { endedJobIds, outcomes }, isError,
  };
}

export function registerJobsTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "jobs",
    label: "jobs",
    description: loadToolDescription("jobs"),
    promptSnippet: loadToolPromptSnippet("jobs"),
    promptGuidelines: [JOBS_GUIDELINE],
    parameters: jobsSchema,
    async execute(toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      const sessionId = ctx.sessionManager.getSessionId?.() ?? "";
      if (params.action === "list") {
        return { content: [{ type: "text" as const, text: listJobs(sessionId) }], details: { endedJobIds: [] } };
      }
      if (!params.ids?.length) {
        return { content: [{ type: "text" as const, text: "cancel requires at least one job ID (jb_…). No stop requested." }], isError: true, details: { endedJobIds: [] } };
      }
      return cancelJobs(params.ids, sessionId, ctx, isNestedCall(toolCallId) ? pi : undefined);
    },
  });
}
