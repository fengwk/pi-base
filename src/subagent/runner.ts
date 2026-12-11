import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSessionContext,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  migrateSessionEntries,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type SessionEntry,
  type SessionHeader,
  type AgentSessionEvent,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { AGENT_STATE_ENTRY, switchSubagentAgent, type AgentRuntimeConfig } from "../agent-support.js";
import type { ContextFilePolicy } from "../pi-session.js";
import { reportRuntimeWarning } from "../runtime-diagnostics.js";
import { escapeXml } from "../xml.js";
import { PI_BASE_MODULE_INSTANCE_MARKER, TASK_TOOL_NAME } from "./constants.js";
import { DEPTH_ENTRY, ROOT_SESSION_ENTRY, readRootSessionId, rootSessionEntryData } from "./depth.js";
import { finishJob, startJob, stopOwnedJobs } from "../jobs/control.js";
import { newJobId, sessionRef } from "../jobs/ids.js";
import { JOB_STEER_MESSAGE } from "../jobs/records.js";
import { jobTable, type SubagentJob } from "../jobs/registry.js";
import { SteerQueue, STEER_CANCELLED, STEER_FAILED, steerText } from "./steer.js";

export { PI_BASE_MODULE_INSTANCE_MARKER } from "./constants.js";
export const PI_BASE_MODULE_INSTANCE_TOKEN = Object.freeze({});

export interface RunResult {
  sessionId: string;
  block?: string;
  state: "completed" | "error" | "cancelled";
  report?: string;
  /** Bounded text from an interrupted terminal response that did not contain tool calls. */
  partialReport?: string;
  error?: string;
}

/** A bound, runnable subagent session. Abstracted so the orchestration is unit-testable with a fake. */
type MessageEvent = Extract<AgentSessionEvent, { type: "message_start" }>;
type ToolUpdateEvent = Extract<AgentSessionEvent, { type: "tool_execution_update" }>;
type ToolEndEvent = Extract<AgentSessionEvent, { type: "tool_execution_end" }>;
export type SubagentViewMessage = MessageEvent["message"];
export type SubagentAssistantMessage = Extract<SubagentViewMessage, { role: "assistant" }>;

export interface SubagentViewModel {
  provider: string;
  modelId: string;
}

export interface SubagentActiveTool {
  toolCallId: string;
  toolName: string;
  args: unknown;
  executionStarted: boolean;
  argsComplete: boolean;
  partialResult?: ToolUpdateEvent["partialResult"];
}

export interface SubagentCompletedTool {
  toolCallId: string;
  result: ToolEndEvent["result"];
  isError: boolean;
}

/** Read-only access used by the interactive subagent transcript panel. */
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
  /** Final outcomes not yet represented by source-ordered toolResult messages. */
  getCompletedTools: () => readonly SubagentCompletedTool[];
  getToolDefinition: (name: string) => ToolDefinition | undefined;
  subscribe: (listener: (event: AgentSessionEvent) => void) => () => void;
}

export interface SubagentSession {
  sessionId: string;
  agentType?: string;
  prompt: (text: string, onEntered: () => void, canEnter?: () => boolean) => Promise<void>;
  setStepEnd?: (shouldEnd: () => boolean) => void;
  switchAgent?: (agentType: string) => Promise<void>;
  /** Read the final report (last assistant text) and tool-use count after a prompt resolves. */
  collect: () => { report?: string; toolCount: number };
  /** Subscribe to child-session events for best-effort progress reporting. */
  subscribe?: (listener: (event: unknown) => void) => () => void;
  /** Optional read-only source for the interactive transcript panel. */
  view?: SubagentViewSource;
  /** Inject a steering message after the current assistant turn. Used for soft stop nudges. */
  steer?: (text: string) => Promise<void>;
  /** Abort the child session. Implementations may complete synchronously or asynchronously. */
  abort: () => void | Promise<void>;
  dispose: () => void | Promise<void>;
}

export interface SubagentSessionFactory {
  spawn: (params: { ctx: ExtensionContext; agentType: string; childDepth: number }) => Promise<SubagentSession>;
  resume: (params: { ctx: ExtensionContext; sessionId: string; agentType?: string; childDepth: number; validateAgent?: (type: string) => void }) => Promise<SubagentSession>;
}

export interface SubagentProgressUpdate {
  kind: "status" | "tool" | "assistant";
  text: string;
  turns?: number;
  toolCalls?: number;
}

export interface RunSubagentArgs {
  agentType?: string;
  onStarted?: (job: SubagentJob) => void;
  validateAgent?: (type: string) => void;
  prompt: string;
  sessionId?: string;
  childDepth: number;
  idleTimeoutMs?: number;
  maxTurns?: number;
  signal?: AbortSignal;
  /** Called once the child session has been registered as running. */
  onRegistered?: (sessionId: string) => void;
  /** Best-effort progress sink for live task rendering. */
  onProgress?: (update: SubagentProgressUpdate) => void;
}

const MAX_TURNS_FINISH_PROMPT = readFileSync(
  new URL("../../prompts/subagent-max-turns.md", import.meta.url),
  "utf8",
).trim();
const MAX_TURNS_REMINDER_INTERVAL = 5;
const TASK_PARTIAL_REPORT_MAX_CHARS = 4_000;
const TASK_PARTIAL_REPORT_TRUNCATION_NOTICE = "... [truncated; see child session for full output]";

function formatDurationMs(value: number): string {
  if (value < 1000) return `${value}ms`;
  const seconds = value / 1000;
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}

const liveHandles = new Map<string, SubagentSession>();
const closingSessions = new Map<string, Promise<void>>();

export function getLiveSubagentView(sessionId: string): SubagentViewSource | undefined {
  return liveHandles.get(sessionId)?.view;
}

interface PersistedSubagentSession {
  sessionId: string;
  cwd: string;
  entries: SessionEntry[];
}

export type PersistedSubagentViewResult =
  | { sessionId: string; source: SubagentViewSource }
  | "ambiguous";

function readPersistedSubagentSession(path: string): PersistedSubagentSession | undefined {
  try {
    const fileEntries = parseSessionEntries(readFileSync(path, "utf8")) as Array<SessionHeader | SessionEntry>;
    if (fileEntries.length === 0) return undefined;
    migrateSessionEntries(fileEntries);
    const header = fileEntries.find((entry): entry is SessionHeader => entry.type === "session");
    if (!header) return undefined;
    const entries = fileEntries.filter((entry): entry is SessionEntry => entry.type !== "session");
    return { sessionId: header.id, cwd: header.cwd, entries };
  } catch {
    return undefined;
  }
}

const TIMESTAMPED_SUBAGENT_SESSION_FILE_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)\.jsonl$/;

function readSubagentSessionIdFromFileName(file: string): string | undefined {
  if (!file.endsWith(".jsonl")) return undefined;
  const timestamped = TIMESTAMPED_SUBAGENT_SESSION_FILE_PATTERN.exec(file);
  if (timestamped?.[1]) return timestamped[1];
  const sessionId = file.slice(0, -".jsonl".length);
  return sessionId || undefined;
}

function resolvePersistedSubagentSession(cwd: string, query: string): PersistedSubagentSession | "ambiguous" | undefined {
  const exactPath = findSubagentSessionPath(cwd, query);
  if (exactPath) {
    const exact = readPersistedSubagentSession(exactPath);
    return exact?.sessionId === query ? exact : undefined;
  }

  const matches = new Map<string, string>();
  for (const dir of [subagentSessionDir(cwd), legacySubagentSessionDir(cwd)]) {
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      const sessionId = readSubagentSessionIdFromFileName(file);
      if (!sessionId?.startsWith(query) || matches.has(sessionId)) continue;
      matches.set(sessionId, join(dir, file));
    }
  }
  if (matches.size === 0) return undefined;
  if (matches.size > 1) return "ambiguous";
  const [sessionId, path] = matches.entries().next().value as [string, string];
  const record = readPersistedSubagentSession(path);
  return record?.sessionId === sessionId ? record : undefined;
}

function assistantTurnCount(messages: RuntimeMessage[]): number {
  let turns = 0;
  for (const message of messages) {
    if (isCountedAssistantMessage(message)) turns += 1;
  }
  return turns;
}

function readPersistedAgentType(entries: SessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.type !== "custom" || entry.customType !== AGENT_STATE_ENTRY || !isRecord(entry.data)) continue;
    const name = entry.data.name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return undefined;
}

function readPersistedStatus(messages: RuntimeMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    // Skip incomplete stream snapshots so a later terminal stopReason can win.
    if (message.stopReason === "pending") continue;
    if (message.stopReason === "error") return "error";
    if (message.stopReason === "aborted") return "cancelled";
    if (message.stopReason === "length") return "error";
    break;
  }
  return "done";
}

function readPersistedModel(
  messages: RuntimeMessage[],
  fallback: SubagentViewModel | null,
): SubagentViewModel | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    if (typeof message.provider === "string" && typeof message.model === "string") {
      return { provider: message.provider, modelId: message.model };
    }
  }
  return fallback ?? undefined;
}

export function getPersistedSubagentView(cwd: string, query: string): PersistedSubagentViewResult | undefined {
  const record = resolvePersistedSubagentSession(cwd, query);
  if (!record) return undefined;
  if (record === "ambiguous") return "ambiguous";
  const context = buildSessionContext(record.entries);
  const messages = context.messages as RuntimeMessage[];
  const model = readPersistedModel(messages, context.model);
  const { toolCount } = collectFromMessages(messages);
  return {
    sessionId: record.sessionId,
    source: {
      cwd: record.cwd,
      agentType: readPersistedAgentType(record.entries),
      status: readPersistedStatus(messages),
      turns: assistantTurnCount(messages),
      toolCount,
      getModel: () => model,
      getThinkingLevel: () => context.thinkingLevel,
      getMessages: () => context.messages as SubagentViewMessage[],
      getStreamingMessage: () => undefined,
      getActiveTools: () => [],
      getCompletedTools: () => [],
      getToolDefinition: () => undefined,
      subscribe: () => () => undefined,
    },
  };
}

function cancelledByUserMessage(sessionId: string): string {
  return `Cancelled by user. Session preserved as \`${sessionRef(sessionId)}\`; resume later with \`session_id: "${sessionRef(sessionId)}"\`.`;
}

function waitForSubagentSession(promise: Promise<SubagentSession>, signal: AbortSignal | undefined): Promise<SubagentSession> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("Operation aborted"));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new Error("Operation aborted")));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    promise.then(
      (session) => finish(() => resolve(session)),
      (error) => finish(() => reject(error)),
    );
  });
}

function disposeLateSubagentSession(promise: Promise<SubagentSession>): void {
  void promise.then(async (session) => {
    try {
      await session.dispose();
    } catch {
      // The caller has already been released; late-session cleanup is best-effort.
    }
  }, () => undefined);
}

/**
 * Run a subagent to its first idle. Background callers use onStarted to return once the prompt
 * enters the conversation, without waiting for disposal or the final receipt.
 */
export async function runSubagent(
  ctx: ExtensionContext,
  args: RunSubagentArgs,
  factory: SubagentSessionFactory,
): Promise<RunResult> {
  if (args.signal?.aborted) {
    const sessionId = args.sessionId ?? "";
    return {
      sessionId,
      state: "cancelled",
      error: sessionId
        ? cancelledByUserMessage(sessionId)
        : "Cancelled by user before subagent session started.",
    };
  }

  const parentSessionId = ctx.sessionManager.getSessionId();
  const rootSessionId = readRootSessionId(ctx) || parentSessionId;
  let handle: SubagentSession;
  let sessionPromise: Promise<SubagentSession> | undefined;
  try {
    const closing = args.sessionId && closingSessions.get(args.sessionId);
    if (closing) {
      await closing;
      if (args.signal?.aborted) throw new Error("Operation aborted");
    }
    sessionPromise = args.sessionId
      ? Promise.resolve(factory.resume({ ctx, sessionId: args.sessionId, agentType: args.agentType, childDepth: args.childDepth, ...(args.validateAgent ? { validateAgent: args.validateAgent } : {}) }))
      : Promise.resolve(factory.spawn({ ctx, agentType: args.agentType!, childDepth: args.childDepth }));
    handle = await waitForSubagentSession(sessionPromise, args.signal);
  } catch (error) {
    if (args.signal?.aborted) {
      if (sessionPromise) disposeLateSubagentSession(sessionPromise);
      const sessionId = args.sessionId ?? "";
      return {
        sessionId,
        state: "cancelled",
        error: sessionId
          ? cancelledByUserMessage(sessionId)
          : "Cancelled by user before subagent session started.",
      };
    }
    return { sessionId: args.sessionId ?? "", state: "error", error: describeError(error) };
  }

  const job: SubagentJob | undefined = args.onStarted && {
    id: newJobId(), kind: "subagent", ownerSessionId: parentSessionId, rootSessionId,
    sessionId: handle.sessionId, agentType: handle.agentType ?? args.agentType!,
    state: "running", turns: 0, toolCount: 0, startedAt: Date.now(), summary: args.prompt.split(/\r?\n/, 1)[0]!,
  };
  liveHandles.set(handle.sessionId, handle);
  let started = false;
  let stopRequested = false;
  let completion!: Promise<RunResult>;
  let beginStop!: () => void;
  const stoppingOwnWork = new Promise<void>((resolve) => { beginStop = resolve; });
  let queue: SteerQueue | undefined;
  let maxTurns = args.maxTurns;
  let budgetStart = 0;
  const startedPrompt = () => {
    if (started || args.signal?.aborted) return;
    started = true;
    if (job) {
      queue = new SteerQueue(job, (limit) => { maxTurns = limit; budgetStart = assistantTurns; }, () => !terminalAssistant && !idleTimedOut);
      handle.setStepEnd?.(queue.switchPending);
      startJob(job, {
        async stop(reason) {
          stopRequested = true;
          queue!.stop(reason);
          clearIdleTimer();
          try { await handle.abort(); } catch { /* Collect and dispose even when abort rejects. */ }
          beginStop();
          const result = await completion;
          return formatRunResult({ ...result, state: "cancelled", partialReport: result.partialReport || result.report }, args.prompt, job, queue!.delivered);
        },
      });
      args.onStarted!(job);
    }
    try { args.onRegistered?.(handle.sessionId); } catch { /* Best-effort notification. */ }
  };

  let idleTimedOut = false;
  let assistantTurns = 0;
  let toolCalls = 0;
  let activeToolCalls = 0;
  let lastFinishReminderTurn: number | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let cancellationRequested = false;
  const publishProgress = (update: SubagentProgressUpdate): void => {
    const lastActivity = update.kind !== "assistant" ? update.text.replace(/\s+/g, " ").trim() : "";
    if (update.turns || update.toolCalls || lastActivity) {
      if (job) jobTable.updateSubagent(job.id, {
        turns: assistantTurns,
        toolCount: toolCalls,
        ...(lastActivity ? { lastActivity } : {}),
      });
    }
    args.onProgress?.(update);
  };
  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  let waiting = jobTable.isWaiting(handle.sessionId);
  const resetIdleTimer = () => {
    clearIdleTimer();
    if (waiting || activeToolCalls > 0 || stopRequested || cancellationRequested) return;
    if (args.idleTimeoutMs === undefined || args.idleTimeoutMs < 1) return;
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      publishProgress({
        kind: "status",
        text: `idle timeout after ${formatDurationMs(args.idleTimeoutMs ?? 0)} without assistant/session progress; aborting`,
      });
      try {
        void Promise.resolve(handle.abort()).catch(() => undefined);
      } catch {
        // The watchdog has already recorded the timeout; abort cleanup is best-effort.
      }
    }, args.idleTimeoutMs);
    idleTimer.unref?.();
  };
  const unsubscribeWaiting = args.idleTimeoutMs ? jobTable.onChange(() => {
    const now = jobTable.isWaiting(handle.sessionId);
    if (waiting === now) return;
    waiting = now;
    resetIdleTimer();
  }) : undefined;
  const maybeQueueFinishReminder = (assistantToolCalls: number) => {
    if (assistantToolCalls < 1) return;
    if (typeof handle.steer !== "function") return;
    if (maxTurns === undefined || maxTurns < 1) return;
    const budgetTurns = assistantTurns - budgetStart;
    const turnsPastLimit = budgetTurns - maxTurns;
    if (turnsPastLimit < 0 || turnsPastLimit % MAX_TURNS_REMINDER_INTERVAL !== 0) return;
    if (lastFinishReminderTurn === assistantTurns) return;
    lastFinishReminderTurn = assistantTurns;
    const repeated = turnsPastLimit > 0;
    publishProgress({
      kind: "status",
      text: repeated
        ? `turn limit still exceeded (${budgetTurns}/${maxTurns}); asking subagent for an updated phase report`
        : `turn limit reached (${budgetTurns}/${maxTurns}); asking subagent for a phase report`,
    });
    try {
      const repeatContext = repeated
        ? `\n\nThis is a repeated reminder. You are ${turnsPastLimit} successful assistant turns past the limit (${budgetTurns}/${maxTurns}). Return an updated phase report now.`
        : "";
      void Promise.resolve(handle.steer(`${MAX_TURNS_FINISH_PROMPT}${repeatContext}`)).catch(() => undefined);
    } catch {
      // The finish reminder is advisory; steering failures must not replace the child report.
    }
  };

  publishProgress({ kind: "status", text: `started ${args.agentType} session ${handle.sessionId}` });
  const activeToolArgs = new Map<string, string>();
  let lastReport: string | undefined;
  let terminalAssistant: {
    stopReason: "error" | "aborted" | "length";
    errorMessage?: string;
    partialReport?: string;
  } | undefined;
  const recordTerminalAssistant = (event: unknown) => {
    if (!isRecord(event) || event.type !== "message_end" || !isRecord(event.message)) return;
    const message = event.message;
    if (message.role !== "assistant" || message.stopReason === "pending") return;
    if (
      message.stopReason !== "error"
      && message.stopReason !== "aborted"
      && message.stopReason !== "length"
    ) {
      terminalAssistant = undefined;
      if (toolCallCountFromContent(message.content) === 0) lastReport = rawTextFromContent(message.content) || lastReport;
      return;
    }
    const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
    const partialReport = toolCallCountFromContent(message.content) === 0
      ? boundedPartialReport(rawTextFromContent(message.content))
      : "";
    terminalAssistant = {
      stopReason: message.stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      ...(partialReport ? { partialReport } : {}),
    };
  };
  const unsubscribeProgress = handle.subscribe?.((event) => {
    if (queue && isRecord(event)) {
      const entry = event.type === "entry_appended" ? event.entry : event.type === "message_end" ? event.message : undefined;
      if (isRecord(entry) && entry.customType === JOB_STEER_MESSAGE) queue.acknowledge(entry.details);
    }
    recordTerminalAssistant(event);
    if (isToolExecutionStartEvent(event)) activeToolCalls += 1;
    else if (isToolExecutionEndEvent(event)) activeToolCalls = Math.max(0, activeToolCalls - 1);
    resetIdleTimer();
    const update = formatProgressEvent(event, activeToolArgs);
    if (update?.turns) assistantTurns += update.turns;
    if (update?.toolCalls) toolCalls += update.toolCalls;
    if (update) publishProgress(update);
    const assistantToolCalls = assistantToolCallCountFromEvent(event);
    maybeQueueFinishReminder(assistantToolCalls);
  });
  const requestCancellation = () => {
    if (cancellationRequested) return;
    cancellationRequested = true;
    clearIdleTimer();
    publishProgress({ kind: "status", text: "cancel requested by user; aborting active subagent tree" });
    void stopOwnedJobs(handle.sessionId, "owner_stopped").finally(() => handle.abort()).catch(() => undefined);
  };
  const onAbort = () => {
    if (!started || !job) requestCancellation();
  };
  args.signal?.addEventListener("abort", onAbort, { once: true });
  const complete = async (result: RunResult): Promise<RunResult> => {
    if (job?.state === "stopping") await stoppingOwnWork;
    queue?.close(result.state === "error" ? STEER_FAILED : STEER_CANCELLED);
    const reportResult = job?.state === "running" && result.state === "cancelled"
      ? { ...result, state: "error" as const } : result;
    const receipt = formatRunResult(reportResult, args.prompt, job, queue?.delivered);
    // End the job before yielding: a later call is a resume, not a steer into a closed queue.
    // The resumed session cannot bind until the old instance has finished shutting down.
    const closing = Promise.resolve().then(async () => {
      try { await handle.dispose(); } catch { /* Cleanup is best effort. */ }
      liveHandles.delete(handle.sessionId);
      closingSessions.delete(handle.sessionId);
    });
    closingSessions.set(handle.sessionId, closing);
    if (job && started) finishJob(job.id, result.state === "completed" ? "completed" : "failed", receipt);
    await closing;
    return { ...result, block: receipt };
  };
  const run = async (): Promise<RunResult> => {
    try {
      if (args.signal?.aborted) {
        requestCancellation();
        const failure = cancelledByUserMessage(handle.sessionId);
        publishProgress({ kind: "status", text: "cancelled" });
        return complete({ sessionId: handle.sessionId, state: "cancelled", error: failure });
      }
      resetIdleTimer();
      await handle.prompt(args.prompt, startedPrompt, () => !args.signal?.aborted && !idleTimedOut);
      if (!started && job && !args.signal?.aborted) throw new Error("Subagent prompt did not enter the conversation.");
      while (queue && job?.state === "running" && !idleTimedOut && !terminalAssistant) {
        const steer = queue.peek();
        if (!steer) break;
        const previousType = job.agentType;
        const switchedTo = steer.agentType && steer.agentType !== previousType ? steer.agentType : undefined;
        const canEnter = () => queue!.peek() === steer && job.state === "running" && !idleTimedOut;
        if (switchedTo) {
          if (!handle.switchAgent) throw new Error("Subagent does not support switching agents.");
          await handle.switchAgent(switchedTo);
          jobTable.updateSubagent(job.id, { agentType: switchedTo });
          if (!canEnter()) {
            await handle.switchAgent(previousType);
            jobTable.updateSubagent(job.id, { agentType: previousType });
            continue;
          }
        }
        let entered = false;
        await handle.prompt(steerText(steer.prompt), () => {
          entered = true;
          if (canEnter()) queue!.accept(steer, switchedTo);
        }, canEnter);
        if (!entered) {
          if (canEnter()) throw new Error("Steer prompt did not enter the conversation.");
          if (switchedTo && handle.switchAgent) {
            await handle.switchAgent(previousType);
            jobTable.updateSubagent(job.id, { agentType: previousType });
          }
        }
      }
      clearIdleTimer();
      if (stopRequested || job?.state === "stopping" || (!job || !started) && args.signal?.aborted) {
        const failure = cancelledByUserMessage(handle.sessionId);
        publishProgress({ kind: "status", text: "cancelled" });
        return complete({ sessionId: handle.sessionId, state: "cancelled", error: failure,
          ...(terminalAssistant?.partialReport || lastReport ? { partialReport: terminalAssistant?.partialReport ?? lastReport } : {}) });
      }
      if (idleTimedOut) throw new Error("idle timeout watchdog triggered");
      if (terminalAssistant?.stopReason === "error" || terminalAssistant?.stopReason === "length") {
        const failure = terminalAssistant.errorMessage || (
          terminalAssistant.stopReason === "length"
            ? "Subagent assistant response was truncated before completion."
            : "Subagent assistant message terminated with error."
        );
        publishProgress({ kind: "status", text: `error: ${failure}` });
        return complete({ sessionId: handle.sessionId, state: "error", error: failure,
          ...(terminalAssistant.partialReport ? { partialReport: terminalAssistant.partialReport } : {}) });
      }
      if (terminalAssistant?.stopReason === "aborted") {
        const failure = terminalAssistant.errorMessage || 'Subagent assistant message ended with stopReason "aborted".';
        publishProgress({ kind: "status", text: "cancelled" });
        return complete({ sessionId: handle.sessionId, state: "cancelled", error: failure,
          ...(terminalAssistant.partialReport ? { partialReport: terminalAssistant.partialReport } : {}) });
      }
      const { report, toolCount } = handle.collect();
      publishProgress({ kind: "status", text: "completed" });
      if (job) jobTable.updateSubagent(job.id, { toolCount: Math.max(toolCalls, toolCount) });
      return complete({ sessionId: handle.sessionId, state: "completed", report });
    } catch (error) {
      clearIdleTimer();
      const cancelled = stopRequested || job?.state === "stopping" || ((!job || !started) && !!args.signal?.aborted);
      const failure = idleTimedOut
        ? `idle timeout after ${formatDurationMs(args.idleTimeoutMs ?? 0)} without assistant/session progress`
        : cancelled
          ? cancelledByUserMessage(handle.sessionId)
          : describeError(error);
      if (!idleTimedOut) {
        publishProgress({ kind: "status", text: cancelled ? "cancelled" : `error: ${failure}` });
      }
      const partialReport = terminalAssistant?.partialReport ?? (cancelled ? lastReport : undefined);
      return complete({ sessionId: handle.sessionId, state: cancelled ? "cancelled" : "error", error: failure,
        ...(partialReport ? { partialReport } : {}) });
    } finally {
      clearIdleTimer();
      args.signal?.removeEventListener("abort", onAbort);
      unsubscribeProgress?.();
      unsubscribeWaiting?.();
    }
  };
  completion = run();
  return completion;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCountedAssistantMessage(message: unknown): boolean {
  // pi 0.83+ may emit stopReason "pending" for partial streaming messages; those are not finished turns.
  return isRecord(message)
    && message.role === "assistant"
    && message.stopReason !== "error"
    && message.stopReason !== "aborted"
    && message.stopReason !== "pending";
}

function rawTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type?: unknown; text?: unknown } => isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("")
    .replace(/\r\n?/g, "\n")
    .trim();
}

function toolCallCountFromContent(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const part of content) {
    if (part?.type === "toolCall" || part?.type === "tool_use" || part?.type === "tool_call") count += 1;
  }
  return count;
}

function assistantToolCallCountFromEvent(event: unknown): number {
  if (!isRecord(event) || event.type !== "message_end" || !isRecord(event.message) || !isCountedAssistantMessage(event.message)) return 0;
  return toolCallCountFromContent(event.message.content);
}

function isToolExecutionStartEvent(event: unknown): boolean {
  return isRecord(event) && event.type === "tool_execution_start" && typeof event.toolName === "string";
}

function isToolExecutionEndEvent(event: unknown): boolean {
  return isRecord(event) && event.type === "tool_execution_end" && typeof event.toolName === "string";
}

function summarizeText(text: string, maxChars = 140): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function stringifyPreview(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized === "string") return serialized;
  } catch {
    // Fall back to a plain string preview for unusual event payloads.
  }
  return String(value ?? "");
}

function truncateMultiline(text: string, maxLines = 8, maxChars = 1200): string {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const lines = normalized.split("\n");
  const visible: string[] = [];
  let usedChars = 0;
  for (const line of lines) {
    const nextChars = line.length + (visible.length > 0 ? 1 : 0);
    if (visible.length >= maxLines || usedChars + nextChars > maxChars) break;
    visible.push(line);
    usedChars += nextChars;
  }
  const body = visible.join("\n");
  if (body.length === normalized.length && visible.length === lines.length) return body;
  const remainingLines = Math.max(0, lines.length - visible.length);
  const suffix = remainingLines > 0 ? `${remainingLines} more lines` : "truncated";
  return `${body}\n… (${suffix})`;
}

function formatToolArgsPreview(args: unknown): string {
  if (args === undefined) return "";
  const serialized = stringifyPreview(args).trim();
  if (!serialized || serialized === "{}") return "";
  return ` ${summarizeText(serialized, 160)}`;
}

function formatProgressEvent(event: unknown, activeToolArgs: Map<string, string>): SubagentProgressUpdate | undefined {
  if (!isRecord(event) || typeof event.type !== "string") return undefined;
  if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    const argsPreview = formatToolArgsPreview(event.args);
    if (toolCallId) activeToolArgs.set(toolCallId, argsPreview);
    return { kind: "tool", text: `→ ${event.toolName}${argsPreview}`, toolCalls: 1 };
  }
  if (event.type === "tool_execution_end" && typeof event.toolName === "string") {
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    const argsPreview = toolCallId ? (activeToolArgs.get(toolCallId) ?? "") : "";
    if (toolCallId) activeToolArgs.delete(toolCallId);
    const prefix = event.isError === true ? "✗" : "✓";
    return { kind: "tool", text: `${prefix} ${event.toolName}${argsPreview}` };
  }
  if (event.type === "message_end" && isRecord(event.message) && isCountedAssistantMessage(event.message)) {
    const body = truncateMultiline(rawTextFromContent(event.message.content));
    return { kind: "assistant", text: body ? `assistant\n${body}` : "", turns: 1 };
  }
  if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant") {
    const body = truncateMultiline(rawTextFromContent(event.message.content));
    return { kind: "assistant", text: body ? `assistant\n${body}` : "" };
  }
  return undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function boundedPartialReport(report: string): string {
  const normalized = report.trim();
  if (normalized.length <= TASK_PARTIAL_REPORT_MAX_CHARS) return normalized;
  const prefixLength = TASK_PARTIAL_REPORT_MAX_CHARS - TASK_PARTIAL_REPORT_TRUNCATION_NOTICE.length;
  return `${normalized.slice(0, prefixLength).trimEnd()}${TASK_PARTIAL_REPORT_TRUNCATION_NOTICE}`;
}

/** Format the tool result the delegating agent sees (report/error + session id for resume). */
export function formatRunResult(result: RunResult, prompt = "", job?: SubagentJob, steers: string[] = []): string {
  const state = result.state === "error" ? "failed" : result.state;
  const block = (tag: string, text: string) => `<${tag}>\n${escapeXml(text)}\n</${tag}>`;
  const id = result.sessionId ? sessionRef(result.sessionId) : "";
  const lines = [`<subagent_result${job ? ` job_id="${escapeXml(job.id)}"` : ""} session_id="${escapeXml(id)}" state="${state}">`,
    block("task", prompt), ...steers.map((text) => block("steer", text))];
  if (state === "completed") lines.push(block("result", result.report ?? "(no textual report produced)"));
  else {
    if (result.error || state === "failed") lines.push(block("error", result.error ?? state));
    if (result.partialReport) lines.push(block("partial_result", boundedPartialReport(result.partialReport)));
  }
  const detached = job && jobTable.detachedVisibleTo(job.sessionId).filter((proc) => proc.startedAt >= job.startedAt);
  if (detached?.length) lines.push(block("detached", detached.map((proc) =>
    `- ${proc.id} PID ${proc.pid}: \`${proc.command}\`. Output: ${proc.outputPath}`).join("\n")));
  return [...lines, "</subagent_result>"].join("\n");
}

// ---------------------------------------------------------------------------
// Real factory: creates persistent, isolated subagent sessions in-process.
// ---------------------------------------------------------------------------

function normalizeScopePath(cwd: string): string {
  return resolve(cwd).replace(/\\/g, "/");
}

function buildSubagentSessionDirName(cwd: string): string {
  const resolvedCwd = normalizeScopePath(cwd);
  const label = basename(resolvedCwd) || "root";
  const safeLabel = label.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "root";
  const hash = createHash("sha256").update(resolvedCwd).digest("hex").slice(0, 16);
  return `${safeLabel}-${hash}`;
}

function legacySubagentSessionDir(cwd: string): string {
  const resolvedCwd = resolve(cwd);
  const resolvedAgentDir = resolve(getAgentDir());
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolvedAgentDir, "subagent-sessions", safePath);
}

/** Isolated storage dir for subagent sessions, sibling to the default `sessions/` so they never
 *  pollute `/resume`. Uses a hashed cwd-derived directory name to avoid lexical path collisions. */
export function subagentSessionDir(cwd: string): string {
  const resolvedAgentDir = resolve(getAgentDir());
  return join(resolvedAgentDir, "subagent-sessions", buildSubagentSessionDirName(cwd));
}

function findSubagentSessionPath(cwd: string, sessionId: string): string | undefined {
  let legacySuffixMatch: string | undefined;
  for (const dir of [subagentSessionDir(cwd), legacySubagentSessionDir(cwd)]) {
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    const exactMatch = files.find((file) => readSubagentSessionIdFromFileName(file) === sessionId);
    if (exactMatch) return join(dir, exactMatch);
    if (legacySuffixMatch === undefined) {
      const suffixMatch = files.find((file) => file.endsWith(`_${sessionId}.jsonl`));
      if (suffixMatch) legacySuffixMatch = join(dir, suffixMatch);
    }
  }
  return legacySuffixMatch;
}

interface RuntimeMessage {
  role?: string;
  provider?: string;
  model?: string;
  stopReason?: string;
  content?: Array<{ type?: string; text?: string }>;
}

/** Extract the report (last assistant text) and tool-use count from final session messages. */
export function collectFromMessages(messages: RuntimeMessage[]): { report?: string; toolCount: number } {
  let toolCount = 0;
  let report: string | undefined;
  for (const message of messages) {
    const parts = Array.isArray(message?.content) ? message.content : [];
    for (const part of parts) {
      if (part?.type === "toolCall" || part?.type === "tool_use" || part?.type === "tool_call") toolCount += 1;
    }
    if (message?.role === "assistant") {
      const text = parts
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text as string)
        .join("")
        .trim();
      report = text || undefined;
    }
  }
  return { report, toolCount };
}

function createLiveViewSource(session: AgentSession, cwd: string): { source: SubagentViewSource; dispose: () => void } {
  let streamingMessage: SubagentAssistantMessage | undefined;
  const activeTools = new Map<string, SubagentActiveTool>();
  // Pi emits parallel tool completions immediately but persists their result messages only after
  // every sibling finishes. Retain that gap so a panel opened late can reconstruct final colors.
  const completedTools = new Map<string, SubagentCompletedTool>();
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_start" && event.message.role === "assistant") {
      streamingMessage = event.message;
      return;
    }
    if (event.type === "message_update" && event.message.role === "assistant") {
      streamingMessage = event.message;
      for (const content of event.message.content) {
        if (content.type !== "toolCall") continue;
        const existing = activeTools.get(content.id);
        activeTools.set(content.id, {
          toolCallId: content.id,
          toolName: content.name,
          args: content.arguments,
          executionStarted: existing?.executionStarted ?? false,
          argsComplete: existing?.argsComplete ?? false,
          ...(existing?.partialResult === undefined ? {} : { partialResult: existing.partialResult }),
        });
      }
      return;
    }
    if (event.type === "message_end") {
      if (event.message.role === "assistant") {
        streamingMessage = undefined;
        for (const content of event.message.content) {
          if (content.type !== "toolCall") continue;
          const existing = activeTools.get(content.id);
          if (existing) activeTools.set(content.id, { ...existing, args: content.arguments, argsComplete: true });
        }
        return;
      }
      if (event.message.role === "toolResult") {
        // AgentSession exposes the finalized message through session.messages before listeners run.
        completedTools.delete(event.message.toolCallId);
        return;
      }
    }
    if (event.type === "tool_execution_start") {
      completedTools.delete(event.toolCallId);
      const existing = activeTools.get(event.toolCallId);
      activeTools.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
        executionStarted: true,
        argsComplete: existing?.argsComplete ?? true,
        ...(existing?.partialResult === undefined ? {} : { partialResult: existing.partialResult }),
      });
      return;
    }
    if (event.type === "tool_execution_update") {
      const existing = activeTools.get(event.toolCallId);
      activeTools.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
        executionStarted: true,
        argsComplete: existing?.argsComplete ?? true,
        partialResult: event.partialResult,
      });
      return;
    }
    if (event.type === "tool_execution_end") {
      activeTools.delete(event.toolCallId);
      completedTools.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        result: event.result,
        isError: event.isError,
      });
    }
  });

  return {
    source: {
      cwd,
      getModel: () => {
        if (streamingMessage) {
          const streamingModel = readPersistedModel([streamingMessage as RuntimeMessage], null);
          if (streamingModel) return streamingModel;
        }
        const selectedModel = session.model;
        if (selectedModel) return { provider: selectedModel.provider, modelId: selectedModel.id };
        return readPersistedModel(session.messages as unknown as RuntimeMessage[], null);
      },
      getThinkingLevel: () => session.thinkingLevel,
      getMessages: () => session.messages as SubagentViewMessage[],
      getStreamingMessage: () => streamingMessage,
      getActiveTools: () => [...activeTools.values()].map((tool) => ({ ...tool })),
      getCompletedTools: () => [...completedTools.values()].map((tool) => ({ ...tool })),
      getToolDefinition: (name) => session.getToolDefinition(name),
      subscribe: (listener) => session.subscribe(listener),
    },
    dispose: unsubscribe,
  };
}

export interface RealSubagentFactoryOptions {
  getContextFilePolicy?: (ctx: ExtensionContext) => ContextFilePolicy | undefined;
  resolveAgentRuntimeConfig?: (agentType: string) => AgentRuntimeConfig | undefined;
  resolveModelMaxRetries?: (cwd: string) => number | undefined;
}

type ResolvedAgentRuntime = {
  model: ExtensionContext["model"];
  thinkingLevel?: AgentRuntimeConfig["thinkingLevel"];
  configuredModel?: { provider: string; modelId: string };
};

function resolveAgentRuntime(
  ctx: ExtensionContext,
  agentType: string,
  options: RealSubagentFactoryOptions,
): ResolvedAgentRuntime {
  const config = options.resolveAgentRuntimeConfig?.(agentType);
  if (!config) return { model: ctx.model };

  let model = ctx.model;
  let configuredModel: ResolvedAgentRuntime["configuredModel"];
  if (config.model) {
    const candidate = ctx.modelRegistry.find(config.model.provider, config.model.modelId);
    if (candidate && ctx.modelRegistry.hasConfiguredAuth(candidate)) {
      model = candidate;
      configuredModel = { provider: candidate.provider, modelId: candidate.id };
    } else {
      reportRuntimeWarning(
        ctx,
        `Agent "${agentType}": model ${config.model.provider}/${config.model.modelId} is unavailable or has no configured auth. Subagent will keep the parent model.`,
      );
    }
  }

  const canApplyThinkingLevel = config.model === undefined || configuredModel !== undefined;
  return {
    model,
    ...(canApplyThinkingLevel && config.thinkingLevel ? { thinkingLevel: config.thinkingLevel } : {}),
    ...(configuredModel ? { configuredModel } : {}),
  };
}

const CURRENT_PI_BASE_EXTENSION_ENTRY = resolve(fileURLToPath(new URL("../../index.ts", import.meta.url)));

type LoadedExtensionIdentity = {
  resolvedPath: string;
  tools?: { get: (name: string) => { definition?: unknown } | undefined };
};

function hasCurrentPiBaseExtension(extensionsResult: { extensions: LoadedExtensionIdentity[] }): boolean {
  // Path equality is insufficient: Pi/Jiti can reload the same file into a second module instance
  // after cache invalidation or through a symlink. The task-tool marker proves that child and parent
  // share the process-local registries and permission hosts owned by this exact module instance.
  return extensionsResult.extensions.some((extension) => {
    if (resolve(extension.resolvedPath) !== CURRENT_PI_BASE_EXTENSION_ENTRY) return false;
    const definition = extension.tools?.get(TASK_TOOL_NAME)?.definition as Record<PropertyKey, unknown> | undefined;
    return definition?.[PI_BASE_MODULE_INSTANCE_MARKER] === PI_BASE_MODULE_INSTANCE_TOKEN;
  });
}

function missingCurrentPiBaseExtensionError(): Error {
  return new Error(
    `Cannot start the subagent because its resource loader did not reuse this pi-base module instance (${CURRENT_PI_BASE_EXTENSION_ENTRY}). `
      + "Register the same load path as a persistent Pi extension (normally by installing it as a Pi package); source-only `pi -e` loading is not inherited by child sessions. If that path is already configured, reload or restart the parent session so both sessions share one module instance.",
  );
}

/**
 * Default factory: subagent sessions are ordinary persistent pi sessions in the isolated dir,
 * created in-process via `createAgentSession`. The target agent's model/thinking configuration is
 * resolved before creation; persisted agent-state activates its system prompt and tools during
 * extension binding. Sessions are headless (no uiContext) — permission prompts relay to the root.
 */
export function createRealSubagentFactory(options: RealSubagentFactoryOptions = {}): SubagentSessionFactory {
  const build = async (
    sm: SessionManager,
    sessionId: string,
    agentType: string,
    ctx: ExtensionContext,
    runtime: ResolvedAgentRuntime,
    contextFilePolicy: ContextFilePolicy | undefined,
    prepareSession: () => void,
  ): Promise<SubagentSession> => {
    // pi 0.82+ createAgentSession takes modelRuntime (not modelRegistry). ModelRegistry
    // wraps a private runtime; reuse it when present so subagents share parent auth.
    const parentModelRuntime = (ctx.modelRegistry as unknown as { runtime?: CreateAgentSessionOptions["modelRuntime"] } | undefined)?.runtime;
    const modelMaxRetries = options.resolveModelMaxRetries?.(ctx.cwd);
    const agentDir = contextFilePolicy?.agentDir ?? getAgentDir();
    const settingsManager = SettingsManager.create(ctx.cwd, agentDir);
    settingsManager.setProjectTrusted(ctx.isProjectTrusted());
    if (modelMaxRetries !== undefined) settingsManager.applyOverrides({ retry: { maxRetries: modelMaxRetries } });
    // SDK sessions do not install CLI builtins. Let the native loader apply configured
    // builtin enable/disable settings to the same discovery extensions as the CLI.
    const resourceLoader = new DefaultResourceLoader({
      cwd: ctx.cwd,
      agentDir,
      settingsManager,
      ...(contextFilePolicy?.noContextFiles ? { noContextFiles: true } : {}),
      extensionFactories: [
        { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
        { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
        { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
      ],
    });
    await resourceLoader.reload();
    const { session, extensionsResult } = await createAgentSession({
      cwd: ctx.cwd,
      agentDir,
      resourceLoader,
      sessionManager: sm,
      model: runtime.model,
      thinkingLevel: runtime.thinkingLevel,
      ...(parentModelRuntime ? { modelRuntime: parentModelRuntime } : {}),
      settingsManager,
    });
    const liveView = createLiveViewSource(session, ctx.cwd);
    let disposed = false;
    let extensionBindingStarted = false;
    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      try {
        if (extensionBindingStarted) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        liveView.dispose();
        session.dispose();
      }
    };
    try {
      if (!hasCurrentPiBaseExtension(extensionsResult)) throw missingCurrentPiBaseExtensionError();
      prepareSession();
      extensionBindingStarted = true;
      await session.bindExtensions({});
    } catch (error) {
      await dispose().catch(() => undefined);
      throw error;
    }
    let shouldEnd: (() => boolean) | undefined;
    const finishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (input, signal) => {
      const end = shouldEnd?.();
      const decision = await finishTurn?.call(session.agent, input, signal);
      return end || shouldEnd?.() ? { action: "end" } : decision || undefined;
    };
    return {
      sessionId,
      agentType,
      setStepEnd: (check) => { shouldEnd = check; },
      switchAgent: (type) => switchSubagentAgent(sessionId, type),
      async prompt(text, onEntered, canEnter) {
        // Pi prepares prompts asynchronously (model/auth, compaction, extension hooks). Check
        // withdrawal again at the actual handoff to the agent, not just before preflight.
        const agent = session.agent;
        const prompt = agent.prompt;
        const withdrawn = new Error("Subagent prompt withdrawn before entering the conversation.");
        type Messages = typeof agent.state.messages;
        const guardedPrompt: typeof prompt = (input: string | Messages[number] | Messages, images?: Parameters<typeof prompt>[1]) => {
          agent.prompt = prompt;
          if (canEnter && !canEnter()) throw withdrawn;
          return typeof input === "string" ? agent.prompt(input, images) : agent.prompt(input);
        };
        if (canEnter) agent.prompt = guardedPrompt;
        const unsubscribe = session.subscribe((event) => {
          if (event.type === "message_end" && event.message.role === "user") {
            unsubscribe();
            onEntered?.();
          }
        });
        try {
          await session.prompt(text, { expandPromptTemplates: false });
        } catch (error) {
          if (error !== withdrawn) throw error;
        } finally {
          if (agent.prompt === guardedPrompt) agent.prompt = prompt;
          unsubscribe();
        }
      },
      collect: () => collectFromMessages(session.messages as unknown as RuntimeMessage[]),
      subscribe: (listener: (event: unknown) => void) => liveView.source.subscribe(listener),
      view: liveView.source,
      steer: async (text: string) => { await session.steer(text); },
      abort: () => session.abort(),
      dispose,
    };
  };

  return {
    async spawn({ ctx, agentType, childDepth }) {
      const runtime = resolveAgentRuntime(ctx, agentType, options);
      const contextFilePolicy = options.getContextFilePolicy?.(ctx);
      const sm = SessionManager.create(ctx.cwd, subagentSessionDir(ctx.cwd));
      return build(sm, sm.getSessionId(), agentType, ctx, runtime, contextFilePolicy, () => {
        sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: agentType });
        sm.appendCustomEntry(DEPTH_ENTRY, { depth: childDepth });
        const rootSessionId = readRootSessionId(ctx);
        if (rootSessionId) sm.appendCustomEntry(ROOT_SESSION_ENTRY, rootSessionEntryData(rootSessionId));
      });
    },
    async resume({ ctx, sessionId, agentType, childDepth, validateAgent }) {
      const contextFilePolicy = options.getContextFilePolicy?.(ctx);
      const path = findSubagentSessionPath(ctx.cwd, sessionId);
      if (!path) throw new Error(`subagent session "${sessionId}" not found`);
      const sm = SessionManager.open(path, dirname(path));
      if (!agentType) {
        const entry = sm.getBranch().slice().reverse().find((item) => item.type === "custom" && item.customType === AGENT_STATE_ENTRY);
        if (entry?.type === "custom" && isRecord(entry.data) && typeof entry.data.name === "string") agentType = entry.data.name;
        if (agentType) validateAgent?.(agentType);
      }
      if (!agentType) throw new Error(`subagent session "${sessionId}" has no recorded agent type`);
      const runtime = resolveAgentRuntime(ctx, agentType, options);
      const hasExistingMessages = sm.buildSessionContext().messages.length > 0;
      return build(sm, sm.getSessionId(), agentType, ctx, runtime, contextFilePolicy, () => {
        // Last agent-state/depth/model/thinking entries win when resuming in a new delegation layer.
        sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: agentType });
        sm.appendCustomEntry(DEPTH_ENTRY, { depth: childDepth });
        if (hasExistingMessages && runtime.configuredModel) {
          sm.appendModelChange(runtime.configuredModel.provider, runtime.configuredModel.modelId);
        }
        if (hasExistingMessages && runtime.thinkingLevel) sm.appendThinkingLevelChange(runtime.thinkingLevel);
        const rootSessionId = readRootSessionId(ctx);
        if (rootSessionId) sm.appendCustomEntry(ROOT_SESSION_ENTRY, rootSessionEntryData(rootSessionId));
      });
    },
  };
}
