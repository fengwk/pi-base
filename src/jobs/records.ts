// Session records the background-jobs design relies on (docs/background-jobs-design.zh-CN.md §9.1, §12).
// Reminders find lost jobs by matching these records on the current branch, so their shape is a contract.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { JobOutcome, StopCause, StopReason } from "./registry.js";

/** Custom message carrying a receipt: `<shell_result>` or `<subagent_result>` blocks (§10.6). */
export const JOB_RESULT_MESSAGE = "pi-base-job-result";
/** Custom message carrying a lost-job or compaction reminder (§10.7). */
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
}

export interface JobResultSummary {
  id: string;
  kind: "shell" | "subagent";
  outcome: JobOutcome;
  summary: string;
}

/** `details` of a receipt (`JOB_RESULT_MESSAGE`). `reason` and `cause` are absent for natural ends. */
export interface JobResultDetails extends JobEndDetails {
  jobs: JobResultSummary[];
  reason?: StopReason;
  cause?: StopCause;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/**
 * Job records on a branch (§9.1): start records come from tool results; any entry's `details`
 * may end jobs (receipts and reminders are custom messages, `jobs cancel` replies are tool results).
 */
export function readBranchJobRecords(branch: readonly SessionEntry[]): { starts: Map<string, JobStartRecord>; ended: Set<string> } {
  const starts = new Map<string, JobStartRecord>();
  const ended = new Set<string>();
  for (const entry of branch) {
    const details = entry.type === "message"
      ? (entry.message.role === "toolResult" ? entry.message.details : undefined)
      : "details" in entry ? entry.details : undefined;
    const start = entry.type === "message" ? readJobStart(details) : undefined;
    if (start && !starts.has(start.id)) starts.set(start.id, start);
    for (const id of readEndedJobIds(details)) ended.add(id);
  }
  return { starts, ended };
}

const OUTCOMES: ReadonlySet<string> = new Set(["completed", "failed", "timed_out", "cancelled"]);

/** The per-job summaries of a receipt, for one-line rendering; empty when absent or malformed. */
export function readJobResults(details: unknown): JobResultSummary[] {
  if (!isRecord(details) || !Array.isArray(details.jobs)) return [];
  return details.jobs.flatMap((job): JobResultSummary[] => {
    if (!isRecord(job)) return [];
    const { id, kind, outcome, summary } = job;
    if (typeof id !== "string" || typeof summary !== "string") return [];
    if (kind !== "shell" && kind !== "subagent") return [];
    if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) return [];
    return [{ id, kind, outcome: outcome as JobOutcome, summary }];
  });
}

/** Wraps harness-authored text for the model (§10). */
export function systemReminder(text: string): string {
  return `<system_reminder>\n${text}\n</system_reminder>`;
}
