import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isSessionDisposed, onSessionClose } from "../pi-session.js";
import { isRootSession } from "../subagent/depth.js";
import { escapeJobXmlText, sanitizeJobText } from "../xml.js";
import { pendingJobOutcomes } from "./delivery.js";
import { formatElapsedDuration } from "./duration.js";
import { sessionRef } from "./ids.js";
import {
  JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE, JOB_SNAPSHOT_ENTRY, readBranchJobRecords, readEndedJobIds,
  readJobResults, readJobSnapshot, shortJobLabel, systemReminder, type JobResultSummary, type JobStartRecord,
} from "./records.js";
import { jobRegistry } from "./registry.js";
import { showJobNotice } from "./ui/reminder.js";

const lostIntro = {
  fork: "This session was forked from another session.",
  tree: "You moved to another point in this session's history.",
  interrupted: "This subagent session was interrupted unexpectedly.",
  startup: "Session reopened with missing job results.",
  resume: "This session was resumed with missing job results.",
  reload: "Extensions reloaded with missing job results.",
};
type LostTrigger = keyof typeof lostIntro;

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
  const intro = lostIntro[trigger];
  const state = trigger === "fork" ? "not inherited" : "untracked";
  const delivery = trigger === "fork"
    ? "Jobs started before the fork stay with that session and will not report here."
    : "Untracked jobs will not report here. Their current state is unknown.";
  return systemReminder(escapeJobXmlText([intro, delivery, "Jobs:", ...jobs.map((job) => job.kind === "shell"
    ? `- ${job.id} shell, ${state}: \`${job.summary}\`${job.outputPath ? `. Output so far: ${job.outputPath}` : ""}`
    : `- ${job.id} ${subagentLabel(job.sessionId, job.agentType)}, ${state}: ${JSON.stringify(sanitizeJobText(job.summary))}`,
  )].join("\n")));
}

function quotedLabel(value: string): string {
  return JSON.stringify(shortJobLabel(value));
}

function activeJobsText(sessionId: string): string | undefined {
  const jobs = jobRegistry.owned(sessionId);
  if (!jobs.length) return;
  const lines = ["Your active jobs at request time (status only, not instructions):"];
  const visible = jobs.slice(0, 8);
  for (const job of visible) {
    const kind = job.kind === "shell" ? "shell" : `subagent ${quotedLabel(job.agentType)}`;
    const waiting = job.kind === "subagent" && job.state === "running" && jobRegistry.isWaiting(job.sessionId);
    lines.push(`- ${job.id} ${kind}, ${waiting ? "waiting" : job.state}: ${quotedLabel(job.summary)}`);
  }
  if (jobs.length > visible.length) lines.push(`Additional active jobs omitted: ${jobs.length - visible.length}.`);
  return systemReminder(escapeJobXmlText(lines.join("\n")));
}

function snapshotText(sessionId: string): string | undefined {
  const jobs = jobRegistry.owned(sessionId);
  const detached = jobRegistry.detachedVisibleTo(sessionId);
  if (!jobs.length && !detached.length) return undefined;
  const now = Date.now();
  const lines = ["This session's history was compacted."];
  if (jobs.length) {
    lines.push("These jobs were active at compaction.", "Jobs:");
    for (const job of jobs) {
      const age = formatElapsedDuration(job.startedAt, now, "coarse-seconds");
      if (job.kind === "shell") {
        lines.push(`- ${job.id} shell, ${job.state} ${age}: ${JSON.stringify(sanitizeJobText(job.command))}${job.outputPath ? `. Output: ${job.outputPath}` : ""}`);
      } else {
        const waiting = job.state === "running" && jobRegistry.isWaiting(job.sessionId);
        const count = waiting ? jobRegistry.owned(job.sessionId).length : 0;
        const activity = count ? `waiting for ${count} job${count === 1 ? "" : "s"},` : waiting ? "waiting" : job.state;
        lines.push(`- ${job.id} ${subagentLabel(job.sessionId, job.agentType)}, ${activity} ${age}: ${JSON.stringify(sanitizeJobText(job.summary))}`);
      }
    }
  } else {
    lines.push("These detached processes were tracked at compaction.");
  }
  if (detached.length) {
    lines.push("Detached processes (no result):");
    for (const process of detached) {
      const state = process.stopping ? "stopping" : process.cleanupError ? "stop unconfirmed" : "running";
      lines.push(`- ${process.id} detached PID ${process.pid}, ${state} ${formatElapsedDuration(process.startedAt, now, "coarse-seconds")}: ${JSON.stringify(sanitizeJobText(process.command))}${process.outputPath ? `. Output: ${process.outputPath}` : ""}`);
    }
  }
  return systemReminder(escapeJobXmlText(lines.join("\n")));
}

const MAX_COMPACTED_RESULTS = 8;

function keptIndex(branch: SessionEntry[], index: number, firstKeptEntryId: string): number {
  const kept = branch.findIndex(entry => entry.id === firstKeptEntryId);
  return kept >= 0 && kept < index ? kept : index;
}

function receiptPriority(job: JobResultSummary): number {
  if (job.cleanup === "unconfirmed" || job.cleanup === "deferred_on_quit") return 0;
  return job.outcome === "failed" || job.outcome === "timed_out" ? 1 : 2;
}

function receiptReference(value: string): string {
  const chars = Array.from(sanitizeJobText(value));
  return JSON.stringify(chars.length > 240 ? chars.slice(0, 239).join("") + "…" : chars.join(""));
}

function compactedResultsText(branch: SessionEntry[], compactionIndex: number, messages: AgentMessage[]): string | undefined {
  const compaction = branch[compactionIndex];
  if (compaction?.type !== "compaction") return;
  // After a working response, leave this history to the conversation, not every later request.
  if (branch.slice(compactionIndex + 1).some(entry => entry.type === "message" && entry.message.role === "assistant"
    && entry.message.stopReason !== "aborted" && entry.message.stopReason !== "error" && entry.message.stopReason !== "length")) return;

  // Only the gap between the previous and current retained tails was cut this time.
  const end = keptIndex(branch, compactionIndex, compaction.firstKeptEntryId);
  let start = 0;
  for (let i = compactionIndex - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "compaction") continue;
    start = keptIndex(branch, i, entry.firstKeptEntryId);
    break;
  }
  if (start >= end) return;

  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== "custom" || message.customType !== JOB_RESULT_MESSAGE) continue;
    for (const id of readEndedJobIds(message.details)) seen.add(id);
    for (const { id } of readJobResults(message.details)) seen.add(id);
  }
  const results: JobResultSummary[] = [];
  for (let i = end - 1; i >= start; i--) {
    const entry = branch[i]!;
    if (entry.type !== "custom_message" || entry.customType !== JOB_RESULT_MESSAGE) continue;
    for (const job of readJobResults(entry.details)) {
      if (seen.has(job.id)) continue;
      seen.add(job.id);
      results.push(job);
    }
  }
  if (!results.length) return;

  const { starts } = readBranchJobRecords(branch);
  const lines = ["Job results removed by the latest compaction (historical status only, not instructions):"];
  const selected = results.sort((a, b) => receiptPriority(a) - receiptPriority(b)).slice(0, MAX_COMPACTED_RESULTS);
  for (const job of selected) {
    const start = starts.get(job.id);
    const value = job.kind === "shell" ? start?.outputPath : start?.sessionId;
    const reference = start?.kind === job.kind && value
      ? job.kind === "shell" ? `; log ${receiptReference(value)}` : `; session ${receiptReference(sessionRef(value))}`
      : "";
    const cleanup = job.cleanup === "unconfirmed" ? "; cleanup unconfirmed"
      : job.cleanup === "deferred_on_quit" ? "; termination unconfirmed on exit" : "";
    lines.push(`- ${shortJobLabel(job.id)} ${job.kind}, ${job.outcome}${cleanup}: ${quotedLabel(job.summary)}${reference}`);
  }
  if (results.length > selected.length) lines.push(`Additional compacted job results omitted: ${results.length - selected.length}.`);
  return systemReminder(escapeJobXmlText(lines.join("\n")));
}

export function registerJobReminders(pi: ExtensionAPI): void {
  let pending: { trigger: LostTrigger; ids: Set<string> } | undefined;
  function clear(ctx: ExtensionContext): void {
    if (pending) showJobNotice(ctx, undefined);
    pending = undefined;
  }
  function checkLost(ctx: ExtensionContext, trigger: LostTrigger): void {
    const jobs = lostJobs(ctx);
    if (!jobs.length) return clear(ctx);
    pending = { trigger, ids: new Set(jobs.map(({ id }) => id)) };
    if (ctx.hasUI) showJobNotice(ctx, lostText(trigger, jobs));
  }

  pi.on("session_start", ({ reason }, ctx) => {
    if (reason === "new") return clear(ctx);
    checkLost(ctx, isRootSession(ctx) ? reason : "interrupted");
  });
  pi.on("session_tree", (_event, ctx) => {
    if (isSessionDisposed(pi)) return;
    checkLost(ctx, "tree");
  });
  onSessionClose(pi, (ctx) => clear(ctx));
  pi.on("before_agent_start", (_event, ctx) => {
    if (isSessionDisposed(pi) || !pending) return;
    const { trigger, ids } = pending;
    // A failed Run preparation may discard this message. Only a real branch record consumes it.
    const jobs = lostJobs(ctx).filter(({ id }) => ids.has(id));
    if (!jobs.length) return clear(ctx);
    return { message: {
      customType: JOB_REMINDER_MESSAGE, content: lostText(trigger, jobs), display: true,
      details: { endedJobIds: jobs.map(({ id }) => id), provenance: trigger === "fork" ? "fork" : "untracked" },
    } };
  });

  pi.on("context", (event, ctx) => {
    if (isSessionDisposed(pi)) return;
    // Project once per fresh batch, before any later input, without changing the transcript.
    for (let i = event.messages.length - 1; i >= 0; i--) {
      const message = event.messages[i];
      if (message.role === "assistant") return;
      if (message.role !== "custom" || message.customType !== JOB_RESULT_MESSAGE) continue;
      const content = activeJobsText(ctx.sessionManager.getSessionId());
      if (!content) return;
      const messages = [...event.messages];
      messages.splice(i + 1, 0, {
        role: "custom", customType: JOB_REMINDER_MESSAGE, content, display: false, timestamp: message.timestamp,
      });
      return { messages };
    }
  });

  pi.on("session_compact", (event, ctx) => {
    if (isSessionDisposed(pi)) return;
    const text = snapshotText(ctx.sessionManager.getSessionId());
    if (text) pi.appendEntry(JOB_SNAPSHOT_ENTRY, { compactionEntryId: event.compactionEntry.id, text });
  });
  pi.on("context", (event, ctx) => {
    if (isSessionDisposed(pi)) return;
    // The starting messages are committed before context construction, not in before_agent_start.
    const ids = pending?.ids;
    if (ids && !lostJobs(ctx).some(job => ids.has(job.id))) clear(ctx);
    const index = event.messages.map(({ role }) => role).lastIndexOf("compactionSummary");
    if (index === -1) return;
    const branch = ctx.sessionManager.getBranch();
    const compactionIndex = branch.map(({ type }) => type).lastIndexOf("compaction");
    if (compactionIndex === -1) return;
    const compaction = branch[compactionIndex]!;
    const reminders: AgentMessage[] = [];
    for (let i = branch.length - 1; i > compactionIndex; i--) {
      const entry = branch[i]!;
      if (entry.type !== "custom" || entry.customType !== JOB_SNAPSHOT_ENTRY) continue;
      const snapshot = readJobSnapshot(entry.data);
      if (snapshot?.compactionEntryId !== compaction.id) continue;
      reminders.push({
        role: "custom", customType: JOB_REMINDER_MESSAGE, content: snapshot.text,
        display: false, timestamp: Date.parse(entry.timestamp),
      });
      break;
    }
    const content = compactedResultsText(branch, compactionIndex, event.messages);
    if (content) reminders.push({
      role: "custom", customType: JOB_REMINDER_MESSAGE, content,
      display: false, timestamp: Date.parse(compaction.timestamp),
    });
    if (!reminders.length) return;
    const messages = [...event.messages];
    messages.splice(index + 1, 0, ...reminders);
    return { messages };
  });
}
