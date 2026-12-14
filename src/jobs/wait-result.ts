import { JOB_WAIT_TOOL_NAME } from "../schemas/jobs.js";

/** A structurally valid single `job_wait` turn, parsed without claiming any wait state. */
interface JobWaitStep {
  callId: string;
  /** Unique, non-empty wait targets in the order recorded by the tool result. */
  waitFor: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0
    && value.every(id => typeof id === "string" && id.length > 0 && id.trim() === id);
}

/**
 * Parse one completed agent turn as a successful single `job_wait` call.
 *
 * Structural only: the caller that owns a wait proposal must additionally compare
 * `callId` and `waitFor` with that proposal. Shared by delivery, the child adapter,
 * and notifications so all three accept the same turn shape.
 */
export function parseJobWaitStep(message: unknown, toolResults: readonly unknown[]): JobWaitStep | undefined {
  if (!isRecord(message) || message.role !== "assistant") return undefined;
  const stopReason = message.stopReason;
  if (stopReason === "aborted" || stopReason === "error" || stopReason === "length" || stopReason === "pending") return undefined;
  if (toolResults.length !== 1 || !Array.isArray(message.content)) return undefined;
  const calls = message.content.filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "toolCall");
  const [call] = calls;
  if (calls.length !== 1 || call.name !== JOB_WAIT_TOOL_NAME || typeof call.id !== "string" || !call.id) return undefined;
  const [result] = toolResults;
  if (!isRecord(result) || result.role !== "toolResult" || result.toolCallId !== call.id
    || result.toolName !== JOB_WAIT_TOOL_NAME || result.isError) return undefined;
  if (!isRecord(call.arguments) || !ids(call.arguments.ids) || !isRecord(result.details) || !ids(result.details.waitFor)) return undefined;
  const requested = new Set(call.arguments.ids);
  const { waitFor } = result.details;
  if (requested.size !== waitFor.length) return undefined;
  for (const id of waitFor) {
    if (!requested.delete(id)) return undefined; // substituted or repeated target
  }
  return { callId: call.id, waitFor };
}

/**
 * Parse a run's `agent_end.messages` when it ends in a successful single `job_wait` turn:
 * the last assistant message is that call and its tool result closes the run.
 */
export function findJobWaitStep(messages: readonly unknown[]): JobWaitStep | undefined {
  return parseJobWaitStep(messages.at(-2), messages.slice(-1));
}
