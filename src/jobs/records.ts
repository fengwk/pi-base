// Session records the background-jobs design relies on (docs/background-jobs-design.zh-CN.md §9.1, §12).
// Reminders find lost jobs by matching these records on the current branch, so their shape is a contract.

import { stripVTControlCharacters } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { JobOutcome, StopCause, StopReason } from "./registry.js";

/** Custom message carrying a receipt: `<shell_result>` or `<subagent_result>` blocks (§10.6). */
export const JOB_RESULT_MESSAGE = "pi-base-job-result";
export const JOB_END_ENTRY = "pi-base-job-end";

export interface TaskAction {
  action: "dispatch" | "resume" | "steer";
  jobId: string;
  sessionId: string;
  agentType: string;
  previousType?: string;
}
/** Lost-job, compaction or request-only active job reminder (§10.7). */
export const JOB_REMINDER_MESSAGE = "pi-base-job-reminder";
/** Custom message carrying a steer inside the subagent session (§10.8). */
export const JOB_STEER_MESSAGE = "pi-base-job-steer";
/** Custom entry, outside the model context, holding a compaction reminder snapshot (§9.3). */
export const JOB_SNAPSHOT_ENTRY = "pi-base-job-snapshot";

export type JobRecordKind = "shell" | "subagent" | "detached";

export interface JobStartRecord {
  id: string;
  kind: JobRecordKind;
  summary: string;
  /** Subagent session ID (without `se_`) for subagent jobs. */
  sessionId?: string;
  /** Subagent type for subagent jobs. */
  agentType?: string;
  /** Log file of shell jobs and detached processes; reminders cite it even after a fork changed the session ID. */
  outputPath?: string;
  /** Process ID of a detached process, for the hint once it is no longer tracked. */
  pid?: number;
}

/** `details` of a direct reply that started a job: the job's start record. */
export interface JobStartDetails {
  job: JobStartRecord;
}

/** `details` of a receipt, a `jobs cancel` reply, or a lost-job reminder: the jobs it ends. */
export interface JobEndDetails {
  endedJobIds: string[];
  outcomes?: Record<string, JobOutcome>;
}

export interface JobResultSummary {
  id: string;
  kind: "shell" | "subagent";
  outcome: JobOutcome;
  summary: string;
  /** Captured at publication. Old receipts lack these fields. */
  durationMs?: number;
  agentType?: string;
  /** Explicit cleanup evidence; overrides legacy quit/reason inference on replay. */
  cleanup?: "confirmed" | "unconfirmed" | "deferred_on_quit";
}

export type StopOrigin = StopCause | "model" | "branch_left" | Exclude<JobOutcome, "cancelled">;

/** `details` of a receipt (`JOB_RESULT_MESSAGE`). `reason` and `cause` are absent for natural ends. */
export interface JobResultDetails extends JobEndDetails {
  jobs: JobResultSummary[];
  reason?: StopReason;
  cause?: StopCause;
  /** Original trigger for recursive owner_stopped receipts only. */
  origin?: StopOrigin;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Shared by model context projection and the TUI's custom entry renderer. */
export function readJobSnapshot(data: unknown) {
  if (isRecord(data) && typeof data.compactionEntryId === "string" && typeof data.text === "string") {
    return { compactionEntryId: data.compactionEntryId, text: data.text };
  }
}

/** The start record in a tool result's `details`, if any. */
export function readJobStart(details: unknown): JobStartRecord | undefined {
  if (!isRecord(details) || !isRecord(details.job)) return undefined;
  const { id, kind, summary, sessionId, agentType, outputPath, pid } = details.job;
  if (typeof id !== "string" || typeof summary !== "string") return undefined;
  if (kind !== "shell" && kind !== "subagent" && kind !== "detached") return undefined;
  return {
    id, kind, summary,
    ...(typeof sessionId === "string" ? { sessionId } : {}),
    ...(typeof agentType === "string" ? { agentType } : {}),
    ...(typeof outputPath === "string" ? { outputPath } : {}),
    ...(typeof pid === "number" && Number.isInteger(pid) ? { pid } : {}),
  };
}

/** Job IDs ended by a record's `details`; empty when it is not an end record. */
export function readEndedJobIds(details: unknown): string[] {
  if (!isRecord(details) || !Array.isArray(details.endedJobIds)) return [];
  return details.endedJobIds.filter((id): id is string => typeof id === "string");
}

/** Third-party tools and unrelated custom entries may use the same details keys. */
export function readBranchJobRecords(branch: readonly SessionEntry[]) {
  const starts = new Map<string, JobStartRecord>();
  const ended = new Set<string>();
  const outcomes = new Map<string, JobOutcome | "lost">();
  const cleanup = new Map<string, NonNullable<JobResultSummary["cleanup"]>>();
  for (const entry of branch) {
    let details: unknown;
    let fallback: "lost" | "cancelled" | undefined;
    if (entry.type === "message" && entry.message.role === "toolResult") {
      const { toolName } = entry.message;
      details = entry.message.details;
      if (toolName !== "jobs") {
        const start = readJobStart(details);
        if (start && toolName === (start.kind === "subagent" ? "task" : "shell") && !starts.has(start.id)) starts.set(start.id, start);
        continue;
      }
      fallback = "cancelled";
    } else if (entry.type === "custom_message" && (entry.customType === JOB_RESULT_MESSAGE || entry.customType === JOB_REMINDER_MESSAGE)) {
      details = entry.details;
      if (entry.customType === JOB_REMINDER_MESSAGE) fallback = "lost";
    } else if (entry.type === "custom" && entry.customType === JOB_END_ENTRY && isRecord(entry.data) && entry.data.reason === "model") {
      details = entry.data;
      fallback = "cancelled";
    } else continue;
    const results = readJobResults(details);
    const explicit = isRecord(details) && isRecord(details.outcomes) ? details.outcomes : undefined;
    for (const id of readEndedJobIds(details)) {
      ended.add(id);
      const value = explicit?.[id];
      const result = results.find((item) => item.id === id);
      const outcome = typeof value === "string" && OUTCOMES.has(value) ? value as JobOutcome : result?.outcome ?? fallback;
      if (outcome) outcomes.set(id, outcome);
      if (result?.cleanup) cleanup.set(id, result.cleanup);
      // Direct model cancellation records store only outcomes, not receipt summaries.
      else if (outcome === "failed" && fallback === "cancelled") cleanup.set(id, "unconfirmed");
    }
  }
  return { starts, ended, outcomes, cleanup };
}

const OUTCOMES: ReadonlySet<string> = new Set(["completed", "failed", "timed_out", "cancelled"]);

/** The per-job summaries of a receipt, for one-line rendering; empty when absent or malformed. */
export function readJobResults(details: unknown): JobResultSummary[] {
  if (!isRecord(details) || !Array.isArray(details.jobs)) return [];
  return details.jobs.flatMap((job): JobResultSummary[] => {
    if (!isRecord(job)) return [];
    const { id, kind, outcome, summary, durationMs, agentType } = job;
    if (typeof id !== "string" || typeof summary !== "string") return [];
    if (kind !== "shell" && kind !== "subagent") return [];
    if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) return [];
    // Prefer explicit cleanup facts; fall back to legacy stop intent inference for older receipts.
    let cleanup: JobResultSummary["cleanup"];
    if (job.cleanup === "confirmed" || job.cleanup === "unconfirmed" || job.cleanup === "deferred_on_quit") cleanup = job.cleanup;
    else if (outcome === "failed" && details.reason) cleanup = "unconfirmed";
    else if (outcome === "cancelled" && details.cause === "quit") cleanup = "deferred_on_quit";
    return [{ id, kind, outcome: outcome as JobOutcome, summary,
      ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {}),
      ...(kind === "subagent" && typeof agentType === "string" ? { agentType } : {}),
      ...(cleanup ? { cleanup } : {}),
    }];
  });
}

/** Keep labels on one line, independently of the original command or task body. */
export function shortJobLabel(text: string): string {
  const label = stripVTControlCharacters(text).replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, "").replace(/\s+/gu, " ").trim();
  const chars = Array.from(label);
  return chars.length > 80 ? chars.slice(0, 79).join("").trimEnd() + "…" : label;
}

/** Wraps harness-authored text for the model (§10). */
export function systemReminder(text: string): string {
  return `<system_reminder>\n${text}\n</system_reminder>`;
}
