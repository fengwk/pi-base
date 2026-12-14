import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  buildSessionProjection, getAgentDir, migrateSessionEntries, parseSessionEntries,
  type AgentSession, type AgentSessionEvent, type SessionEntry, type SessionHeader, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { AGENT_STATE_ENTRY } from "../agent-support.js";
import { collectFromMessages, record } from "./monitor.js";

export type SubagentViewMessage = Extract<AgentSessionEvent, { type: "message_start" }>["message"];
export type SubagentAssistantMessage = Extract<SubagentViewMessage, { role: "assistant" }>;
export interface SubagentViewModel { provider: string; modelId: string }
export interface SubagentActiveTool {
  toolCallId: string;
  toolName: string;
  args: unknown;
  executionStarted: boolean;
  argsComplete: boolean;
  partialResult?: Extract<AgentSessionEvent, { type: "tool_execution_update" }>["partialResult"];
}
export interface SubagentCompletedTool {
  toolCallId: string;
  result: Extract<AgentSessionEvent, { type: "tool_execution_end" }>["result"];
  isError: boolean;
}
export interface SubagentViewSource {
  cwd: string;
  agentType?: string;
  status?: string;
  turns?: number;
  toolCount?: number;
  getModel?: () => SubagentViewModel | undefined;
  getThinkingLevel?: () => string | undefined;
  getMessages: () => readonly SubagentViewMessage[];
  getStreamingMessage: () => SubagentAssistantMessage | undefined;
  getActiveTools: () => readonly SubagentActiveTool[];
  getCompletedTools: () => readonly SubagentCompletedTool[];
  getToolDefinition: (name: string) => ToolDefinition | undefined;
  subscribe: (listener: (event: AgentSessionEvent) => void) => () => void;
  subscribeRefresh?: (listener: () => void) => () => void;
}

export function subagentSessionDir(cwd: string): string {
  const path = resolve(cwd).replace(/\\/g, "/");
  const label = basename(path).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "root";
  const hash = createHash("sha256").update(path).digest("hex").slice(0, 16);
  return resolve(getAgentDir(), "subagent-sessions", `${label}-${hash}`);
}

export function validSessionId(id: string): boolean {
  return /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(id) && !id.includes("..");
}

function* sessionFiles(cwd: string) {
  const legacy = `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  for (const dir of [subagentSessionDir(cwd), resolve(getAgentDir(), "subagent-sessions", legacy)]) {
    let files: string[];
    try { files = readdirSync(dir); } catch { continue; }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const id = file.slice(0, -6).replace(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_/, "");
      yield { id, path: join(dir, file) };
    }
  }
}

export function findSubagentSessionPath(cwd: string, id: string): string | undefined {
  if (!validSessionId(id)) return;
  let legacy: string | undefined;
  for (const file of sessionFiles(cwd)) {
    if (file.id === id) return file.path;
    if (file.id.endsWith(`_${id}`)) legacy ??= file.path;
  }
  return legacy;
}

export function readPersistedAgentType(entries: readonly SessionEntry[]) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "custom" && entry.customType === AGENT_STATE_ENTRY && record(entry.data)
      && typeof entry.data.name === "string" && entry.data.name.trim()) return entry.data.name.trim();
  }
}

export type PersistedSubagentViewResult = { sessionId: string; source: SubagentViewSource } | "ambiguous";
export function getPersistedSubagentView(cwd: string, query: string): PersistedSubagentViewResult | undefined {
  let path = findSubagentSessionPath(cwd, query), sessionId = query;
  if (!path) {
    const matches = new Map<string, string>();
    for (const file of sessionFiles(cwd)) if (file.id.startsWith(query) && !matches.has(file.id)) matches.set(file.id, file.path);
    if (matches.size > 1) return "ambiguous";
    if (!matches.size) return;
    [sessionId, path] = matches.entries().next().value!;
  }
  try {
    const file = parseSessionEntries(readFileSync(path, "utf8")) as Array<SessionHeader | SessionEntry>;
    migrateSessionEntries(file);
    const header = file.find(entry => entry.type === "session");
    if (!header || header.id !== sessionId) return;
    const entries = file.filter(entry => entry.type !== "session");
    const context = buildSessionProjection(entries);
    // Use the active history before context edits, which can hide later input or tool steps.
    let last: SubagentAssistantMessage | undefined;
    for (let i = context.entries.length - 1; i >= 0; i--) {
      const { sourceEntry: entry } = context.entries[i];
      if (entry.type === "custom_message" || entry.type === "branch_summary") break;
      if (entry.type === "message" && entry.message.role !== "system") {
        if (entry.message.role === "assistant") last = entry.message;
        break;
      }
    }
    const status = last?.stopReason === "aborted" ? "cancelled"
      : last?.stopReason === "error" || last?.stopReason === "length" ? "error"
      : last?.stopReason === "stop" && Array.isArray(last.content) && !last.content.some(part => part.type === "toolCall")
        ? "done" : "incomplete";
    const messages = context.messages as SubagentViewMessage[];
    const assistants = messages.filter(message => message.role === "assistant");
    const finished = assistants.filter(message => String(message.stopReason) !== "pending");
    const model = assistants.reverse().find(message => message.provider && message.model);
    return { sessionId, source: {
      cwd: header.cwd, agentType: readPersistedAgentType(entries),
      status,
      turns: finished.filter(message => message.stopReason !== "error" && message.stopReason !== "aborted").length,
      toolCount: collectFromMessages(messages).toolCount,
      getModel: () => model ? { provider: model.provider, modelId: model.model } : context.model ?? undefined,
      getThinkingLevel: () => context.thinkingLevel,
      getMessages: () => messages, getStreamingMessage: () => undefined,
      getActiveTools: () => [], getCompletedTools: () => [], getToolDefinition: () => undefined,
      subscribe: () => () => undefined,
    } };
  } catch { return; }
}

export function createLiveViewSource(session: AgentSession, cwd: string) {
  let streaming: SubagentAssistantMessage | undefined;
  const active = new Map<string, SubagentActiveTool>();
  const streamingDraftIds = new Set<string>();
  // Parallel completions can precede their source-ordered toolResult messages.
  const completed = new Map<string, SubagentCompletedTool>();
  const listeners = new Set<() => void>();
  const unsubscribe = session.subscribe(event => {
    if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
      if (event.type === "message_end" && event.message.role === "toolResult") completed.delete(event.message.toolCallId);
      if (event.message.role !== "assistant") return;
      streaming = event.type === "message_end" ? undefined : event.message;
      if (event.type === "message_start") {
        streamingDraftIds.clear();
        return;
      }
      if (event.type === "message_end"
        && (event.message.stopReason === "error" || event.message.stopReason === "aborted" || event.message.stopReason === "length")) {
        const draftIds = new Set(streamingDraftIds);
        for (const part of event.message.content) {
          if (part.type === "toolCall") draftIds.add(part.id);
        }
        for (const id of draftIds) {
          if (active.get(id)?.executionStarted === false) active.delete(id);
        }
        streamingDraftIds.clear();
        return;
      }
      if (event.type === "message_end") streamingDraftIds.clear();
      for (const part of event.message.content) {
        if (part.type !== "toolCall") continue;
        const old = active.get(part.id);
        if (!old && event.type === "message_end") continue;
        if (!old) streamingDraftIds.add(part.id);
        active.set(part.id, { executionStarted: false, ...old, toolCallId: part.id, toolName: part.name,
          args: part.arguments, argsComplete: event.type === "message_end" || !!old?.argsComplete });
      }
    } else if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
      const { toolCallId, toolName, args } = event;
      streamingDraftIds.delete(toolCallId);
      completed.delete(toolCallId);
      active.set(toolCallId, { argsComplete: true, ...active.get(toolCallId), toolCallId, toolName, args, executionStarted: true,
        ...(event.type === "tool_execution_update" ? { partialResult: event.partialResult } : {}) });
    } else if (event.type === "tool_execution_end") {
      const { toolCallId, result, isError } = event;
      streamingDraftIds.delete(toolCallId);
      active.delete(toolCallId);
      completed.set(toolCallId, { toolCallId, result, isError });
    }
  });
  const source: SubagentViewSource = {
    cwd,
    getModel: () => {
      if (streaming?.provider && streaming.model) return { provider: streaming.provider, modelId: streaming.model };
      if (session.model) return { provider: session.model.provider, modelId: session.model.id };
      const last = session.messages.filter(m => m.role === "assistant").at(-1);
      return last && { provider: last.provider, modelId: last.model };
    },
    getThinkingLevel: () => session.thinkingLevel,
    getMessages: () => session.messages as SubagentViewMessage[],
    getStreamingMessage: () => streaming,
    getActiveTools: () => [...active.values()].map(tool => ({ ...tool })),
    getCompletedTools: () => [...completed.values()].map(tool => ({ ...tool })),
    getToolDefinition: name => session.getToolDefinition(name),
    subscribe: listener => session.subscribe(listener),
    subscribeRefresh(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { source, dispose() { unsubscribe(); listeners.clear(); }, refresh() {
    for (const listener of listeners) try { listener(); } catch { /* A panel cannot undo a commit. */ }
  } };
}
