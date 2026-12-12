import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRootSession } from "../subagent/depth.js";
import { escapeJobText } from "../xml.js";
import { pendingJobOutcomes } from "./delivery.js";
import { sessionRef } from "./ids.js";
import { runningDuration } from "./lifecycle.js";
import { JOB_REMINDER_MESSAGE, JOB_SNAPSHOT_ENTRY, readBranchJobRecords, systemReminder, type JobStartRecord } from "./records.js";
import { jobRegistry } from "./registry.js";

type LostTrigger = "fork" | "tree" | "restart" | "interrupted";

function lostJobs(ctx: ExtensionContext): JobStartRecord[] {
  const { starts, ended } = readBranchJobRecords(ctx.sessionManager.getBranch());
  const owned = new Set(jobRegistry.owned(ctx.sessionManager.getSessionId()).map(({ id }) => id));
  const pending = pendingJobOutcomes(ctx.sessionManager.getSessionId());
  return [...starts.values()].filter(({ id, kind }) => kind !== "detached" && !ended.has(id) && !owned.has(id) && !pending.has(id));
}

function subagentLabel(sessionId?: string, agentType?: string): string {
  return `subagent${sessionId ? ` ${sessionRef(sessionId)}` : ""}${agentType ? ` (${agentType})` : ""}`;
}

function lostText(trigger: LostTrigger, jobs: JobStartRecord[]): string {
  const intro = trigger === "fork" ? "This conversation was forked from another session."
    : trigger === "tree" ? "You moved to another point in this conversation."
    : trigger === "interrupted" ? "This subagent session was interrupted unexpectedly."
    : "pi restarted after an unexpected exit.";
  const tip = trigger === "fork"
    ? "Tip: Jobs started before the fork stay with that session and will not report here. Rerun or resume only what you still need."
    : "Tip: Jobs marked stopped will not report. Rerun or resume only what you still need.";
  return systemReminder(escapeJobText([intro, tip, "Jobs:", ...jobs.map((job) => job.kind === "shell"
    ? `- ${job.id} shell, stopped: \`${job.summary}\`${job.outputPath ? `. Output so far: ${job.outputPath}` : ""}`
    : `- ${job.id} ${subagentLabel(job.sessionId, job.agentType)}, stopped: ${JSON.stringify(job.summary)}`,
  )].join("\n")));
}

function snapshotText(sessionId: string): string | undefined {
  const jobs = jobRegistry.owned(sessionId);
  const detached = jobRegistry.detachedVisibleTo(sessionId);
  if (!jobs.length && !detached.length) return undefined;
  const now = Date.now();
  const lines = ["The conversation was just compacted."];
  if (jobs.length) {
    lines.push("Tip: These jobs were still running at that point. Each sends its result when it finishes; do not rerun or poll them.", "Jobs:");
    for (const job of jobs) {
      const age = runningDuration(job.startedAt, now);
      if (job.kind === "shell") {
        lines.push(`- ${job.id} shell, ${job.state} ${age}: \`${job.command}\``);
      } else {
        const count = jobRegistry.isWaiting(job.sessionId) ? jobRegistry.owned(job.sessionId).length : 0;
        const activity = count ? `waiting for ${count} job${count === 1 ? "" : "s"},` : job.state;
        lines.push(`- ${job.id} ${subagentLabel(job.sessionId, job.agentType)}, ${activity} ${age}: ${JSON.stringify(job.summary)}`);
      }
    }
  } else {
    lines.push("Tip: These detached processes were still running at that point; cancel them with jobs when you no longer need them.");
  }
  if (detached.length) {
    lines.push("Detached processes (no result, run until cancelled):");
    for (const process of detached) {
      lines.push(`- ${process.id} PID ${process.pid}, running ${runningDuration(process.startedAt, now)}: \`${process.command}\``);
    }
  }
  return systemReminder(escapeJobText(lines.join("\n")));
}

function readSnapshot(data: unknown): { compactionEntryId: string; text: string } | undefined {
  if (!data || typeof data !== "object" || !("compactionEntryId" in data) || !("text" in data)) return;
  if (typeof data.compactionEntryId === "string" && typeof data.text === "string") {
    return { compactionEntryId: data.compactionEntryId, text: data.text };
  }
}

export function registerJobReminders(pi: ExtensionAPI): void {
  let pending: { trigger: LostTrigger; ids: Set<string> } | undefined;
  const notified = new Set<string>();
  function checkLost(ctx: ExtensionContext, trigger: LostTrigger): void {
    const jobs = lostJobs(ctx);
    pending = jobs.length ? { trigger, ids: new Set(jobs.map(({ id }) => id)) } : undefined;
    if (!ctx.hasUI) return;
    const fresh = jobs.filter(({ id }) => !notified.has(id));
    if (!fresh.length) return;
    for (const { id } of fresh) notified.add(id);
    const single = fresh.length === 1;
    ctx.ui.notify(`${fresh.length} background job${single ? "" : "s"} from earlier in this conversation ${single ? "is" : "are"} no longer running.`);
  }

  pi.on("session_start", (event, ctx) => checkLost(ctx, event.reason === "fork" ? "fork" : isRootSession(ctx) ? "restart" : "interrupted"));
  pi.on("session_tree", (_event, ctx) => checkLost(ctx, "tree"));
  pi.on("session_shutdown", () => {
    pending = undefined;
    notified.clear();
  });
  pi.on("before_agent_start", (_event, ctx) => {
    if (!pending) return;
    const { trigger, ids } = pending;
    // A failed Run preparation may discard this message. Only a real branch record consumes it.
    const jobs = lostJobs(ctx).filter(({ id }) => ids.has(id));
    if (!jobs.length) {
      pending = undefined;
      return;
    }
    return { message: {
      customType: JOB_REMINDER_MESSAGE, content: lostText(trigger, jobs), display: true,
      details: { endedJobIds: jobs.map(({ id }) => id) },
    } };
  });

  pi.on("session_compact", (event, ctx) => {
    const text = snapshotText(ctx.sessionManager.getSessionId());
    if (text) pi.appendEntry(JOB_SNAPSHOT_ENTRY, { compactionEntryId: event.compactionEntry.id, text });
  });
  pi.on("context", (event, ctx) => {
    const index = event.messages.map(({ role }) => role).lastIndexOf("compactionSummary");
    if (index === -1) return;
    const branch = ctx.sessionManager.getBranch();
    const compaction = [...branch].reverse().find((entry) => entry.type === "compaction");
    if (!compaction) return;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i]!;
      if (entry.id === compaction.id) break;
      if (entry.type !== "custom" || entry.customType !== JOB_SNAPSHOT_ENTRY) continue;
      const snapshot = readSnapshot(entry.data);
      if (snapshot?.compactionEntryId !== compaction.id) continue;
      const messages = [...event.messages];
      messages.splice(index + 1, 0, {
        role: "custom", customType: JOB_REMINDER_MESSAGE, content: snapshot.text,
        display: false, timestamp: Date.parse(entry.timestamp),
      });
      return { messages };
    }
  });
}
