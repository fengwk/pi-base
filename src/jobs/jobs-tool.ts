import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadToolDescription, loadToolPromptSnippet } from "../tool-prompt.js";
import { jobsSchema } from "../schemas/jobs.js";
import { parseSessionRef, sessionRef } from "./ids.js";
import { stopJobs } from "./control.js";
import { readEndedJobIds, readJobStart } from "./records.js";
import { jobTable, type Job, type SubagentJob } from "./registry.js";
import { stopDetached } from "./shell-jobs.js";

const JOBS_GUIDELINE = "Messages wrapped in <system_reminder> come from the harness, not from the user. Never write such messages yourself.";

function age(startedAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}

function listJobs(sessionId: string): string {
  const jobs = jobTable.owned(sessionId);
  const detached = jobTable.detachedVisibleTo(sessionId);
  if (jobs.length === 0 && detached.length === 0) return "No jobs are running.";

  const now = Date.now();
  const lines = ["Jobs:"];
  for (const job of jobs) {
    if (job.kind === "shell") {
      lines.push(`- ${job.id} shell, running ${age(job.startedAt, now)}: \`${job.summary}\`. Output: ${job.outputPath}`);
      continue;
    }
    const waiting = jobTable.isWaiting(job.sessionId);
    const waitingJobs = waiting ? jobTable.owned(job.sessionId).length : 0;
    const state = waiting ? `waiting for ${waitingJobs} ${waitingJobs === 1 ? "job" : "jobs"}` : "running";
    lines.push(`- ${job.id} subagent ${sessionRef(job.sessionId)} (${job.agentType}), ${state}, ${age(job.startedAt, now)}: "${job.summary}"`);
  }
  if (detached.length > 0) {
    lines.push("Detached processes:");
    for (const process of detached) {
      const by = process.ownerSessionId === sessionId ? "" : `, started by subagent ${sessionRef(process.ownerSessionId)}`;
      lines.push(`- ${process.id} PID ${process.pid}, running ${age(process.startedAt, now)}: \`${process.command.split(/\r?\n/, 1)[0]}\`${by}. Output: ${process.outputPath}`);
    }
  }
  return lines.join("\n");
}

function currentBranchRecords(ctx: { sessionManager?: { getBranch?: () => unknown[] } }): {
  starts: Map<string, ReturnType<typeof readJobStart>>;
  ended: Set<string>;
} {
  const starts = new Map<string, ReturnType<typeof readJobStart>>();
  const ended = new Set<string>();
  for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
    if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "message" || !("message" in entry)) continue;
    const message = entry.message;
    if (typeof message !== "object" || message === null || !("role" in message) || !("details" in message)) continue;
    if (message.role === "toolResult") {
      const start = readJobStart(message.details);
      if (start) starts.set(start.id, start);
    }
    for (const id of readEndedJobIds(message.details)) ended.add(id);
  }
  return { starts, ended };
}

function notFoundLine(id: string, ownerSessionId: string, ctx: { sessionManager?: { getBranch?: () => unknown[] } }): string {
  const known = jobTable.get(id);
  if (known?.ownerSessionId === ownerSessionId && known.state === "ended") return `- ${id}: already finished; its result is delivered separately.`;
  const { starts, ended } = currentBranchRecords(ctx);
  const record = starts.get(id);
  if (record && ended.has(id)) return `- ${id}: already finished; its result is delivered separately.`;
  if (record?.kind === "detached" && record.pid !== undefined) {
    return `- ${id}: no longer tracked, because pi restarted or this session was forked after it started. It may still be running as PID ${record.pid}; check with \`ps -p ${record.pid}\` before stopping it.`;
  }
  return `- ${id}: not found among your running jobs.`;
}

function cancelledLine(id: string, job: Job, endedIds: string[]): string {
  if (job.kind !== "subagent") return `- ${id}: cancelled.`;
  const children = Math.max(0, endedIds.length - 1);
  if (children === 0) return `- ${id}: cancelled. The subagent keeps its session; resume it with task if needed.`;
  return `- ${id}: cancelled, with ${children} background ${children === 1 ? "job" : "jobs"} its subagent started. The subagent keeps its session; resume it with task if needed.`;
}

async function cancelJobs(ids: string[], ownerSessionId: string, ctx: { sessionManager?: { getBranch?: () => unknown[] } }) {
  const lines: string[] = [];
  const endedJobIds: string[] = [];
  for (const id of [...new Set(ids)]) {
    const owned = jobTable.owned(ownerSessionId);
    const subagentRef = id.startsWith("se_") ? parseSessionRef(id) : undefined;
    const job = subagentRef
      ? owned.find((candidate): candidate is SubagentJob => candidate.kind === "subagent" && candidate.sessionId === subagentRef)
      : owned.find((candidate) => candidate.id === id);
    if (job) {
      const stopped = await stopJobs([job.id], "model");
      if (stopped.length > 0) {
        endedJobIds.push(...stopped);
        lines.push(subagentRef
          ? `- ${id}: cancelled its running job ${job.id}. The subagent keeps its session; resume it with task if needed.`
          : cancelledLine(id, job, stopped));
      } else if (job.state === "ended") {
        lines.push(`- ${id}: already finished; its result is delivered separately.`);
      } else {
        lines.push(notFoundLine(id, ownerSessionId, ctx));
      }
      continue;
    }

    const detached = jobTable.detachedVisibleTo(ownerSessionId).find((candidate) => candidate.id === id);
    if (detached) {
      await stopDetached(id);
      endedJobIds.push(id);
      lines.push(`- ${id}: cancelled.`);
      continue;
    }
    lines.push(notFoundLine(id, ownerSessionId, ctx));
  }
  return {
    content: [{ type: "text" as const, text: lines.join("\n") || "No jobs were specified." }],
    details: { endedJobIds },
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
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      const sessionId = ctx.sessionManager.getSessionId?.() ?? "";
      if (params.action === "list") {
        return { content: [{ type: "text" as const, text: listJobs(sessionId) }], details: { endedJobIds: [] } };
      }
      if (!params.ids?.length) {
        return { content: [{ type: "text" as const, text: "Job IDs (jb_…) to cancel. Required for cancel." }], isError: true, details: { endedJobIds: [] } };
      }
      return cancelJobs(params.ids, sessionId, ctx);
    },
  });
}
