import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRootSession, readRootSessionId } from "../subagent/depth.js";
import { stopJobs, stopOwnedJobs } from "./control.js";
import { readJobStart, type JobStartRecord } from "./records.js";
import { jobTable, type Job } from "./registry.js";

export function jobStarts(branch: readonly SessionEntry[]): JobStartRecord[] {
  return branch.flatMap((entry) => {
    if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
    const start = readJobStart(entry.message.details);
    return start ? [start] : [];
  });
}

export function runningDuration(startedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return `${seconds}s`;
}

function leavingJobs(ctx: ExtensionContext, targetId?: string): Job[] {
  const jobs = jobTable.owned(ctx.sessionManager.getSessionId());
  if (!jobs.length) return jobs;
  const starts = new Set(jobStarts(ctx.sessionManager.getBranch(targetId)).map(({ id }) => id));
  return jobs.filter(({ id }) => !starts.has(id));
}

async function confirmStop(ctx: ExtensionContext, jobs: Job[]): Promise<{ cancel: true } | undefined> {
  if (!ctx.hasUI || !jobs.length) return;
  const now = Date.now();
  const lines = jobs.map((job) => {
    const label = job.kind === "shell" ? `$ ${job.command}` : `${job.agentType}: ${job.summary}`;
    return `- ${label} (running ${runningDuration(job.startedAt, now)})`;
  });
  const confirmed = await ctx.ui.confirm("Stop background jobs?", [
    `${jobs.length} background jobs will be stopped:`, ...lines, "Continue?",
  ].join("\n"));
  if (!confirmed) return { cancel: true };
}

export function registerJobShutdown(pi: ExtensionAPI): void {
  pi.on("session_shutdown", async (event, ctx) => {
    const cause = event.reason === "new" || event.reason === "resume" ? "switch" : event.reason;
    try {
      await stopOwnedJobs(ctx.sessionManager.getSessionId(), "session_closed", cause);
    } finally {
      if (isRootSession(ctx)) jobTable.removeForRoot(readRootSessionId(ctx));
    }
  });
}

export function registerJobLifecycle(pi: ExtensionAPI): void {
  pi.on("agent_settled", async (event, ctx) => {
    if (!event.aborted || !isRootSession(ctx)) return;
    const stopped = await stopOwnedJobs(ctx.sessionManager.getSessionId(), "user", "turn_aborted");
    if (ctx.hasUI && stopped.length) ctx.ui.notify(`Stopped ${stopped.length} background jobs.`);
  });
  pi.on("session_before_switch", (_event, ctx) => confirmStop(ctx, jobTable.owned(ctx.sessionManager.getSessionId())));
  pi.on("session_before_fork", (_event, ctx) => confirmStop(ctx, jobTable.owned(ctx.sessionManager.getSessionId())));
  pi.on("session_before_tree", (event, ctx) => confirmStop(ctx, leavingJobs(ctx, event.preparation.targetId)));
  pi.on("session_tree", async (_event, ctx) => {
    await stopJobs(leavingJobs(ctx).map(({ id }) => id), "branch_left");
  });
}
