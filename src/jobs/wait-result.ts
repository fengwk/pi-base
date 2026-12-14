import { JOB_WAIT_TOOL_NAME } from "../schemas/jobs.js";

/** A structurally valid single `job_wait` turn, parsed without claiming any wait state. */
export interface JobWaitStep {
  callId: string;
  /** Unique, non-empty wait targets in the order recorded by the tool result. */
  waitFor: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readWaitFor(details: unknown): string[] | undefined {
  if (!isRecord(details)) return undefined;
  const raw = details.waitFor;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0) return undefined;
    ids.push(item);
  }
  return new Set(ids).size === ids.length ? ids : undefined;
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
  const content = Array.isArray(message.content) ? message.content : [];
  const calls = content.filter((part) => isRecord(part) && part.type === "toolCall");
  if (calls.length !== 1) return undefined;
  const call = calls[0]!;
  if (call.name !== JOB_WAIT_TOOL_NAME || typeof call.id !== "string" || call.id.length === 0) return undefined;
  if (toolResults.length !== 1) return undefined;
  const result = toolResults[0];
  if (!isRecord(result)) return undefined;
  if (result.toolCallId !== call.id || result.toolName !== JOB_WAIT_TOOL_NAME || result.isError) return undefined;
  const waitFor = readWaitFor(result.details);
  return waitFor ? { callId: call.id, waitFor } : undefined;
}

/**
 * Parse a run's `agent_end.messages` when it ends in a successful single `job_wait` turn:
 * the last assistant message is that call and its tool result closes the run.
 */
export function findJobWaitStep(messages: readonly unknown[]): JobWaitStep | undefined {
  let index = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isRecord(message) && message.role === "assistant") {
      index = i;
      break;
    }
  }
  if (index < 0) return undefined;
  const after = messages.slice(index + 1);
  if (!after.every((message) => isRecord(message) && message.role === "toolResult")) return undefined;
  return parseJobWaitStep(messages[index], after);
}
