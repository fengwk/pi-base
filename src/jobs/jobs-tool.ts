import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { loadToolDescription, loadToolPromptSnippet } from "../tool-prompt.js";
import {
  JOB_CANCEL_TOOL_NAME,
  JOB_LIST_TOOL_NAME,
  JOB_WAIT_TOOL_NAME,
  jobCancelSchema,
  jobListSchema,
  jobWaitSchema,
  validateJobIdsArgs,
  validateJobListArgs,
} from "../schemas/jobs.js";
import { isJobId, isNestedCall, sessionRef } from "./ids.js";
import { sendsReceipt, stopSelectedJobs } from "./control.js";
import {
  canAcceptJobWait,
  getActiveWaitTargetCount,
  pendingJobOutcomes,
  proposeJobWait,
} from "./delivery.js";
import { formatElapsedDuration } from "./duration.js";
import {
  JOB_END_ENTRY,
  JOB_REMINDER_MESSAGE,
  readBranchJobRecords,
  readEndedJobIds,
  type JobResultSummary,
} from "./records.js";
import { jobRegistry, type DetachedProcess, type Job, type JobOutcome, type ShellJob } from "./registry.js";
import { stopDetached } from "./shell-jobs.js";

function age(startedAt: number, now: number): string {
  return formatElapsedDuration(startedAt, now, "coarse-minutes");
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
    const explicitWait = waiting ? getActiveWaitTargetCount(job.sessionId) : undefined;
    const waitingJobs = waiting ? jobRegistry.owned(job.sessionId).length : 0;
    const state = explicitWait
      ? `waiting for any of ${explicitWait}`
      : waiting
        ? (waitingJobs > 0 ? `waiting for ${waitingJobs} ${waitingJobs === 1 ? "job" : "jobs"}` : "waiting")
        : job.state;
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

function endedLine(id: string, outcome?: JobOutcome | "lost", cleanup?: JobResultSummary["cleanup"], delivery = "delivered separately"): string {
  if (cleanup === "deferred_on_quit") return `- ${id}: shutdown requested on exit; termination was not confirmed.`;
  if (cleanup === "unconfirmed") return `- ${id}: stop unconfirmed.`;
  switch (outcome) {
    case "lost": return `- ${id}: untracked. No result will arrive here.`;
    case "cancelled": return `- ${id}: already cancelled. No result will follow.`;
    case "timed_out": return `- ${id}: timed out before cancellation. Its result is ${delivery}.`;
    case "completed":
    case "failed": return `- ${id}: already ${outcome}. Its result is ${delivery}.`;
    default: return `- ${id}: already ended. No further result is expected.`;
  }
}

interface BranchJobStatus {
  ended: boolean;
  outcome?: JobOutcome | "lost";
  cleanup?: JobResultSummary["cleanup"];
}

/** Shared factual lookup for a job ID against branch history and uncommitted outbox receipts. */
function readJobStatusFacts(
  id: string,
  records: ReturnType<typeof readBranchJobRecords>,
  queued: ReturnType<typeof pendingJobOutcomes>,
): BranchJobStatus | undefined {
  const ended = records.ended.has(id);
  if (!ended && !queued.has(id)) return undefined;
  // A committed end takes precedence over a receipt still being removed from the outbox.
  const pending = queued.get(id);
  return {
    ended,
    outcome: ended ? records.outcomes.get(id) : pending?.outcome,
    cleanup: ended ? records.cleanup.get(id) : pending?.cleanup,
  };
}

function historyResult(id: string, records: ReturnType<typeof readBranchJobRecords>, queued: ReturnType<typeof pendingJobOutcomes>) {
  const record = records.starts.get(id);
  if (!record) return { text: `- ${id}: not found among your running jobs.` };
  const status = readJobStatusFacts(id, records, queued);
  if (!status) {
    const pid = record.pid === undefined ? "" : ` Last known PID: ${record.pid}.`;
    const log = record.outputPath ? ` Log: ${record.outputPath}.` : "";
    return { text: `- ${id}: untracked. Current state unknown.${pid}${log} No result will arrive here.` };
  }
  const { ended, outcome, cleanup } = status;
  if (cleanup === "unconfirmed" || cleanup === "deferred_on_quit") {
    const delivery = ended ? " No further result is expected." : " A receipt is pending.";
    return { text: endedLine(id, outcome, cleanup) + delivery, isError: cleanup === "unconfirmed" };
  }
  if (!ended && outcome === "cancelled") return { text: `- ${id}: already cancelled. A cancellation receipt is pending.` };
  return { text: endedLine(id, outcome, undefined, ended ? "recorded in this session" : "pending delivery") };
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

function verifySingleWaitCallBatch(branch: readonly SessionEntry[], toolCallId: string): { ok: true } | { ok: false; reason: string } {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const content = Array.isArray(entry.message.content) ? entry.message.content : [];
    const toolCalls = content.filter((part) => part.type === "toolCall");
    const matching = toolCalls.filter((call) => call.id === toolCallId && call.name === JOB_WAIT_TOOL_NAME);
    if (!matching.length) {
      return { ok: false, reason: "Could not confirm the current tool call batch for job_wait. No wait was started." };
    }
    if (toolCalls.length !== 1) {
      return { ok: false, reason: "job_wait must be the only tool call in your response. No wait was started." };
    }
    return { ok: true };
  }
  return { ok: false, reason: "Could not confirm the current tool call batch for job_wait. No wait was started." };
}

function findNotInheritedLostIds(branch: readonly SessionEntry[]): Set<string> {
  const result = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== "custom_message" || entry.customType !== JOB_REMINDER_MESSAGE) continue;
    const text = typeof entry.content === "string"
      ? entry.content
      : Array.isArray(entry.content)
        ? entry.content.flatMap((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n")
        : "";
    if (!text.includes("not inherited")) continue;
    for (const id of readEndedJobIds(entry.details)) result.add(id);
  }
  return result;
}

function formatWaitImmediateLine(id: string, job: Job | undefined, status: BranchJobStatus | undefined): { text: string; isError?: boolean } {
  if (job) {
    return { text: `- ${id}: ${job.state}.` };
  }
  if (!status) {
    return { text: `- ${id}: untracked; no result will arrive here.`, isError: true };
  }
  const { ended, outcome, cleanup } = status;
  const delivery = ended ? "recorded in this session" : "receipt pending delivery";
  if (cleanup === "unconfirmed") {
    return { text: `- ${id}: stop unconfirmed; ${delivery}.`, isError: true };
  }
  if (cleanup === "deferred_on_quit") {
    return { text: `- ${id}: shutdown requested on exit; termination was not confirmed; ${delivery}.` };
  }
  if (outcome === "cancelled") {
    return {
      text: ended
        ? `- ${id}: cancelled; recorded in this session (may have no separate result).`
        : `- ${id}: cancelled; receipt pending delivery.`,
    };
  }
  if (outcome === "completed" || outcome === "failed" || outcome === "timed_out") {
    return {
      text: `- ${id}: ${outcome}; ${ended ? "result recorded in this session" : "receipt pending delivery"}.`,
    };
  }
  return { text: `- ${id}: already ended; ${delivery}.` };
}

function waitJobs(
  ids: string[],
  toolCallId: string,
  owner: string,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
) {
  // Priority 1: abort, nested, binding, host capability, single-call batch verification.
  if (signal?.aborted) {
    return { content: [{ type: "text" as const, text: "Operation aborted." }], isError: true, details: {} };
  }
  if (isNestedCall(toolCallId)) {
    return {
      content: [{ type: "text" as const, text: "job_wait can only be called directly by the model, not nested inside another tool. No wait was started." }],
      isError: true,
      details: {},
    };
  }
  const bindingCheck = canAcceptJobWait(owner, pi);
  if (!bindingCheck.ok) {
    return { content: [{ type: "text" as const, text: bindingCheck.reason }], isError: true, details: {} };
  }
  const branch = ctx.sessionManager.getBranch();
  const batchCheck = verifySingleWaitCallBatch(branch, toolCallId);
  if (!batchCheck.ok) {
    return { content: [{ type: "text" as const, text: batchCheck.reason }], isError: true, details: {} };
  }

  const records = readBranchJobRecords(branch);
  const queued = pendingJobOutcomes(owner);
  const owned = new Map(jobRegistry.owned(owner).map((job) => [job.id, job]));
  const visibleDetached = new Map(jobRegistry.detachedVisibleTo(owner).map((process) => [process.id, process]));
  let notInherited: Set<string> | undefined;

  // Validate all targets before accepting (Priority 2 & 3 reject the entire batch).
  const invalidLines: string[] = [];
  let anyEndedOrPending = false;
  const statuses = new Map<string, BranchJobStatus | undefined>();

  for (const id of ids) {
    if (!isJobId(id)) {
      invalidLines.push(`- ${id}: not a waitable job in this session.`);
      continue;
    }
    const start = records.starts.get(id);
    if (visibleDetached.has(id) || start?.kind === "detached") {
      invalidLines.push(`- ${id}: detached process; sends no result and cannot be waited on.`);
      continue;
    }
    if (!start) {
      invalidLines.push(`- ${id}: not a waitable job in this session.`);
      continue;
    }
    const live = owned.get(id);
    if (live) continue;
    const status = readJobStatusFacts(id, records, queued);
    if (!status || status.outcome === "lost") {
      notInherited ??= findNotInheritedLostIds(branch);
      invalidLines.push(
        notInherited.has(id)
          ? `- ${id}: not inherited in this session; no result will arrive here.`
          : `- ${id}: untracked; no result will arrive here.`,
      );
      continue;
    }
    statuses.set(id, status);
    anyEndedOrPending = true;
  }

  if (invalidLines.length > 0) {
    invalidLines.push("No wait was started.");
    return {
      content: [{ type: "text" as const, text: invalidLines.join("\n") }],
      isError: true,
      details: {},
    };
  }

  // Priority 4: any valid target has already ended or has a receipt pending delivery.
  if (anyEndedOrPending) {
    const lines: string[] = [];
    let isError = false;
    for (const id of ids) {
      const formatted = formatWaitImmediateLine(id, owned.get(id), statuses.get(id));
      lines.push(formatted.text);
      if (formatted.isError) isError = true;
    }
    return {
      content: [{ type: "text" as const, text: lines.join("\n") }],
      details: {},
      ...(isError ? { isError: true } : {}),
    };
  }

  // Priority 5: all targets are live direct managed jobs (`running` or `stopping`).
  const proposal = proposeJobWait(owner, pi, toolCallId, ids);
  if (!proposal.ok) {
    return { content: [{ type: "text" as const, text: proposal.reason }], isError: true, details: {} };
  }
  const text = ids.length === 1
    ? "Wait requested for 1 job."
    : `Wait requested for any of ${ids.length} jobs.`;
  return {
    content: [{ type: "text" as const, text }],
    details: { waitFor: [...ids] },
    terminate: true,
  };
}

export function registerJobsTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: JOB_LIST_TOOL_NAME,
    label: JOB_LIST_TOOL_NAME,
    description: loadToolDescription(JOB_LIST_TOOL_NAME),
    promptSnippet: loadToolPromptSnippet(JOB_LIST_TOOL_NAME),
    parameters: jobListSchema,
    prepareArguments(args: unknown) {
      return validateJobListArgs(args);
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      try {
        validateJobListArgs(params);
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
          details: {},
        };
      }
      const sessionId = ctx.sessionManager.getSessionId?.() ?? "";
      return { content: [{ type: "text" as const, text: listJobs(sessionId) }], details: {} };
    },
  });

  pi.registerTool({
    name: JOB_CANCEL_TOOL_NAME,
    label: JOB_CANCEL_TOOL_NAME,
    description: loadToolDescription(JOB_CANCEL_TOOL_NAME),
    promptSnippet: loadToolPromptSnippet(JOB_CANCEL_TOOL_NAME),
    parameters: jobCancelSchema,
    prepareArguments(args: unknown) {
      return validateJobIdsArgs(JOB_CANCEL_TOOL_NAME, args);
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      let validated: { ids: string[] };
      try {
        validated = validateJobIdsArgs(JOB_CANCEL_TOOL_NAME, params);
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
          details: { endedJobIds: [] },
        };
      }
      const sessionId = ctx.sessionManager.getSessionId?.() ?? "";
      return cancelJobs(validated.ids, sessionId, ctx, isNestedCall(toolCallId) ? pi : undefined);
    },
  });

  pi.registerTool({
    name: JOB_WAIT_TOOL_NAME,
    label: JOB_WAIT_TOOL_NAME,
    exposure: "model-only",
    description: loadToolDescription(JOB_WAIT_TOOL_NAME),
    promptSnippet: loadToolPromptSnippet(JOB_WAIT_TOOL_NAME),
    parameters: jobWaitSchema,
    prepareArguments(args: unknown) {
      return validateJobIdsArgs(JOB_WAIT_TOOL_NAME, args);
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
      let validated: { ids: string[] };
      try {
        validated = validateJobIdsArgs(JOB_WAIT_TOOL_NAME, params);
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
          details: {},
        };
      }
      const sessionId = ctx.sessionManager.getSessionId?.() ?? "";
      return waitJobs(validated.ids, toolCallId, sessionId, signal, ctx, pi);
    },
  });
}
