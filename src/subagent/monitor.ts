import { readFileSync } from "node:fs";
import { systemReminder } from "../jobs/records.js";
import { jobRegistry, type SubagentJob } from "../jobs/registry.js";
import type { RunSubagentArgs, SubagentProgressUpdate, SubagentSession } from "./runner.js";

const finishPrompt = readFileSync(new URL("../../prompts/subagent-max-turns.md", import.meta.url), "utf8").trim();
const truncation = "... [partial report truncated at 4000 characters]";
export function bounded(text: string): string {
  text = text.trim();
  return text.length <= 4000 ? text : text.slice(0, 4000 - truncation.length).trimEnd() + truncation;
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parts(content: unknown) {
  const blocks: unknown[] = Array.isArray(content) ? content : [];
  let text = "", tools = 0;
  for (const part of blocks) {
    if (!record(part)) continue;
    if (part.type === "text" && typeof part.text === "string") text += part.text;
    if (part.type === "toolCall" || part.type === "tool_use" || part.type === "tool_call") tools++;
  }
  return { text: text.replace(/\r\n?/g, "\n").trim(), tools };
}

export function collectFromMessages(messages: readonly unknown[]) {
  let report: string | undefined, toolCount = 0;
  for (const message of messages) {
    if (!record(message) || message.role !== "assistant") continue;
    const { text, tools } = parts(message.content);
    toolCount += tools;
    if (message.stopReason !== "aborted") report = tools ? undefined : text || undefined;
  }
  return { report, toolCount };
}

function preview(args: unknown): string {
  let text: string | undefined;
  try { text = JSON.stringify(args); } catch { text = String(args); }
  if (!text || text === "{}") return "";
  return ` ${text.length > 160 ? text.slice(0, 159) + "…" : text}`;
}

export function monitor(handle: SubagentSession, args: RunSubagentArgs, job: SubagentJob | undefined,
  onTimeout: (message: string) => void) {
  const id = handle.sessionId;
  const active = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let waiting = jobRegistry.isWaiting(id);
  let turns = 0, tools = 0, base = 0, limit = args.maxTurns;
  let nextReminderAt = limit && limit > 0 ? limit : undefined;
  let reminded = false;
  let terminal: { error: string; aborted: boolean } | undefined;
  let partial: string | undefined;
  let needsResponse = false;
  function progress(update: SubagentProgressUpdate) {
    const lastActivity = update.kind === "assistant" ? "" : update.text.replace(/\s+/g, " ").trim();
    if (job) jobRegistry.updateSubagent(job.id, { turns, toolCount: tools, ...(lastActivity ? { lastActivity } : {}) });
    try { args.onProgress?.(update); } catch { /* Observers do not control execution. */ }
  }
  function resetTimer() {
    clearTimeout(timer);
    const ms = args.idleTimeoutMs;
    if (!ms || ms < 1 || waiting || active.size || (job && job.state !== "running")) return;
    const duration = ms < 1000 ? `${ms}ms` : `${ms / 1000}s`;
    timer = setTimeout(() => onTimeout(`idle timeout after ${duration} without assistant/session progress`), ms);
    timer.unref?.();
  }
  let off: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    off = jobRegistry.onChange(() => {
      if (job && job.state !== "running") return clearTimeout(timer);
      if (waiting === jobRegistry.isWaiting(id)) return;
      waiting = !waiting;
      resetTimer();
    });
    unsubscribe = handle.subscribe?.(event => {
      if (!record(event) || job?.state === "ended") return;
      if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
        const key = String(event.toolCallId);
        const start = event.type === "tool_execution_start";
        const suffix = start ? preview(event.args) : active.get(key) ?? "";
        if (start) { active.set(key, suffix); tools++; } else active.delete(key);
        progress({ kind: "tool", text: `${start ? "→" : event.isError ? "✗" : "✓"} ${event.toolName}${suffix}`, ...(start ? { toolCalls: 1 } : {}) });
      }
      resetTimer();
      const message = event.message;
      if (event.type !== "message_end" || !record(message) || message.role !== "assistant" || message.stopReason === "pending") return;
      const { tools: calls, text } = parts(message.content);
      const reason = message.stopReason;
      if (!calls && text) partial = bounded(text);
      if (reason === "error" || reason === "length" || reason === "aborted") {
        const fallback = reason === "length" ? "Subagent assistant response was truncated before completion."
          : reason === "aborted" ? 'Subagent assistant message ended with stopReason "aborted".' : "Subagent assistant message terminated with error.";
        terminal = { error: typeof message.errorMessage === "string" && message.errorMessage.trim() || fallback, aborted: reason === "aborted" };
      } else {
        terminal = undefined;
        needsResponse = calls > 0;
        turns++;
      }
      const body = text.slice(0, 1200).split("\n", 8).join("\n");
      progress({ kind: "assistant", text: body ? `assistant\n${body}${body === text ? "" : "…"}` : "", ...(!terminal ? { turns: 1 } : {}) });
    });
    resetTimer();
  } catch (error) {
    clearTimeout(timer);
    off?.();
    unsubscribe?.();
    throw error;
  }
  return {
    get terminal() { return terminal; }, get partial() { return partial; }, get needsResponse() { return needsResponse; },
    withdrawn() { if (terminal?.aborted) terminal = undefined; },
    restart(next?: number) {
      base = turns;
      if (next !== undefined) limit = next;
      nextReminderAt = limit && limit > 0 ? limit : undefined;
      reminded = false;
    },
    reminder() {
      if (!needsResponse || !limit || nextReminderAt === undefined) return;
      const count = turns - base;
      if (count < nextReminderAt) return;
      const past = count - limit;
      const repeated = reminded;
      const text = repeated
        ? `turn budget still exceeded (${count}/${limit}); asking subagent for an updated phase report`
        : `turn budget reached (${count}/${limit}); asking subagent for a phase report`;
      const content = systemReminder(finishPrompt + (repeated
        ? `\n\nThis is a repeated reminder. You are ${past} successful assistant turns past the budget (${count}/${limit}). Return an updated phase report now.`
        : ""));
      return {
        text,
        content,
        markSent() {
          reminded = true;
          nextReminderAt = count + 5;
        },
      };
    },
    progress,
    dispose() { clearTimeout(timer); off?.(); unsubscribe?.(); },
  };
}
