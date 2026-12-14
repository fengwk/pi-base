import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDeliverySession, onSessionClose } from "../pi-session.js";
import { isRootSession, readRootSessionId } from "../subagent/depth.js";
import { stopJobs, stopOwnedJobs } from "./control.js";
import { beginJobShutdown } from "./delivery.js";
import { formatElapsedDuration } from "./duration.js";
import { readBranchJobRecords } from "./records.js";
import { firstLine, plainText } from "./ui/format.js";
import { jobRegistry, type Job } from "./registry.js";

export function runningDuration(startedAt: number, now: number): string {
  return formatElapsedDuration(startedAt, now, "coarse-seconds");
}

function leavingJobs(ctx: ExtensionContext, targetId?: string): Job[] {
  const jobs = jobRegistry.owned(ctx.sessionManager.getSessionId());
  if (!jobs.length) return jobs;
  const { starts } = readBranchJobRecords(ctx.sessionManager.getBranch(targetId));
  return jobs.filter(({ id }) => !starts.has(id));
}

async function confirmStop(ctx: ExtensionContext, jobs: Job[]): Promise<{ cancel: true } | undefined> {
  if (!ctx.hasUI || !jobs.length) return;
  const now = Date.now();
  const lines = jobs.map((job) => {
    const label = job.kind === "shell" ? `$ ${job.command}` : `${job.agentType}: ${job.summary}`;
    return `- ${firstLine(label)} (${job.state} ${runningDuration(job.startedAt, now)})`;
  });
  const confirmed = await ctx.ui.confirm("Stop background jobs?", [
    `${jobs.length} background job${jobs.length === 1 ? "" : "s"} will be stopped:`, ...lines, "Continue?",
  ].join("\n"));
  if (!confirmed) return { cancel: true };
}

function warn(ctx: ExtensionContext, error: unknown): void {
  const message = `Could not confirm background job cleanup: ${plainText(String(error))}`;
  if (ctx.hasUI) ctx.ui.notify(message, "error");
  else console.error(message);
}

export function registerJobLifecycle(pi: ExtensionAPI): void {
  onSessionClose(pi, async (ctx, reason) => {
    const id = ctx.sessionManager.getSessionId();
    const finish = beginJobShutdown(id, pi);
    if (!finish) return;
    const root = isRootSession(ctx) ? readRootSessionId(ctx) : undefined;
    const cause = reason === "new" || reason === "resume" ? "switch" : reason;
    try {
      const stopping = cause === "quit" && !root
        ? stopOwnedJobs(id, "owner_stopped") : stopOwnedJobs(id, "session_closed", cause);
      // Raw dispose() is synchronous. Stop claims are already sealed; detach in finally
      // now, and surface any later cleanup failure without using the invalidated ctx.
      if (cause === "dispose") return stopping.then(() => undefined);
      // Pi 1.2 can emit quit before aborting the root Run. Its hold is already released and
      // stops claimed. Settle the Run before Pi invalidates the session and its handlers.
      const session = root && cause === "quit" ? getDeliverySession(ctx) : undefined;
      const results = await Promise.allSettled([stopping, session?.isStreaming ? session.abort() : undefined]);
      for (const result of results) if (result.status === "rejected") warn(ctx, result.reason);
    } finally {
      finish();
      if (root) jobRegistry.removeForRoot(root);
    }
  });
  pi.on("session_before_switch", (_event, ctx) => confirmStop(ctx, jobRegistry.owned(ctx.sessionManager.getSessionId())));
  pi.on("session_before_fork", (_event, ctx) => confirmStop(ctx, jobRegistry.owned(ctx.sessionManager.getSessionId())));
  pi.on("session_before_tree", (event, ctx) => confirmStop(ctx, leavingJobs(ctx, event.preparation.targetId)));
  pi.on("session_tree", async (_event, ctx) => {
    await stopJobs(leavingJobs(ctx).map(({ id }) => id), "branch_left").catch(error => warn(ctx, error));
  });
}
