// Session records the background-jobs design relies on (docs/background-jobs-design.zh-CN.md §9.1, §12).
// Reminders find lost jobs by matching these records on the current branch, so their shape is a contract.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { sanitizeSingleLineLabel } from "../text-sanitize.js";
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
  summary?: string;
}
/** Lost-job, compaction or request-only active job reminder (§10.7). */
export const JOB_REMINDER_MESSAGE = "pi-base-job-reminder";
/** Custom message carrying a steer inside the subagent session (§10.8). */
export const JOB_STEER_MESSAGE = "pi-base-job-steer";
/** Custom message carrying a turn-budget wrap-up reminder inside the subagent session (§10.8). */
export const TURN_BUDGET_MESSAGE = "pi-base-turn-budget";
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

/** `details` of a receipt, a `job_cancel` (or legacy `jobs cancel`) reply, or a lost-job reminder: the jobs it ends. */
export interface JobEndDetails {
  endedJobIds: string[];
  outcomes?: Record<string, JobOutcome>;
}

/** Why a lost job will not report here; `unknown` covers missing or contradictory legacy evidence. */
type LostProvenance = "fork" | "untracked" | "unknown";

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

export type StopOrigin = StopCause | "model" | "branch_left" | Exclude<JobOutcome, "cancelled" | "unknown">;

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

/** The steer summary update in a `task` tool result's `details`, if any. */
function readSteerSummaryUpdate(details: unknown): { jobId: string; summary: string } | undefined {
  if (!isRecord(details) || !isRecord(details.taskAction)) return undefined;
  const { action, jobId, summary } = details.taskAction;
  if (action !== "steer" || typeof jobId !== "string" || typeof summary !== "string") return undefined;
  const normalized = shortJobLabel(summary);
  return normalized ? { jobId, summary: normalized } : undefined;
}

/** Third-party tools and unrelated custom entries may use the same details keys. */
export function readBranchJobRecords(branch: readonly SessionEntry[]) {
  const starts = new Map<string, JobStartRecord>();
  const ended = new Set<string>();
  const outcomes = new Map<string, JobOutcome | "lost">();
  const cleanup = new Map<string, NonNullable<JobResultSummary["cleanup"]>>();
  const lost = new Map<string, LostProvenance>();
  for (const entry of branch) {
    let details: unknown;
    let fallback: "lost" | "cancelled" | undefined;
    if (entry.type === "message" && entry.message.role === "toolResult") {
      const { toolName } = entry.message;
      details = entry.message.details;
      if (toolName !== "job_cancel" && toolName !== "jobs") {
        const start = readJobStart(details);
        if (start) {
          if (toolName === (start.kind === "subagent" ? "task" : "shell") && !starts.has(start.id)) starts.set(start.id, start);
        } else if (toolName === "task" && entry.message.isError !== true) {
          const update = readSteerSummaryUpdate(details);
          if (update && !ended.has(update.jobId)) {
            const existing = starts.get(update.jobId);
            if (existing?.kind === "subagent") starts.set(update.jobId, { ...existing, summary: update.summary });
          }
        }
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
      else if (outcome === "unknown" || (outcome === "failed" && fallback === "cancelled")) cleanup.set(id, "unconfirmed");
      if (fallback === "lost") {
        const value = isRecord(details) ? details.provenance : undefined;
        const provenance: LostProvenance = value === "fork" || value === "untracked" ? value : "unknown";
        // Legacy or contradictory evidence must never be promoted to a fork.
        const previous = lost.get(id);
        if (previous === undefined) lost.set(id, provenance);
        else if (previous !== provenance) lost.set(id, "unknown");
      }
    }
  }
  return { starts, ended, outcomes, cleanup, lost };
}

const OUTCOMES: ReadonlySet<string> = new Set(["completed", "failed", "timed_out", "cancelled", "unknown"]);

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
    else if ((outcome === "failed" || outcome === "unknown") && details.reason) cleanup = "unconfirmed";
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
  const label = sanitizeSingleLineLabel(text);
  const chars = Array.from(label);
  return chars.length > 80 ? chars.slice(0, 79).join("").trimEnd() + "…" : label;
}

/** Wraps harness-authored text for the model (§10). */
export function systemReminder(text: string): string {
  return `<system_reminder>\n${text}\n</system_reminder>`;
}
