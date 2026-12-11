import type { Static } from "typebox";
import { defineTool, type AgentToolUpdateCallback, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { TASK_TOOL_NAME } from "./constants.js";
import { readDepth, readRootSessionId } from "./depth.js";
import { jobTable, type SubagentJob } from "../jobs/registry.js";
import { isJobId, parseSessionRef, sessionRef } from "../jobs/ids.js";
import type { JobStartRecord } from "../jobs/records.js";
import { getSteerQueue, STEER_CANCELLED } from "./steer.js";
import {
  formatRunResult,
  PI_BASE_MODULE_INSTANCE_MARKER,
  PI_BASE_MODULE_INSTANCE_TOKEN,
  runSubagent,
  type RunResult,
  type SubagentSessionFactory,
} from "./runner.js";
import { taskSchema } from "./schema.js";
import { loadToolDescription, loadToolPromptSnippet } from "../tool-prompt.js";
import {
  ERROR_RESULT_PREVIEW_LINES,
  ERROR_RESULT_PREVIEW_MAX_CHARS,
  resolveCollapsedResultLines,
  resolveCollapsedResultMaxChars,
  type CollapsedResultLinesResolver,
  type CollapsedResultMaxCharsResolver,
} from "../render.js";
import { unescapeXml } from "../xml.js";

export interface SubagentTaskToolDeps {
  /** Reloads Agent definitions so validation and runtime config use the current files on disk. */
  refreshAgentCatalog: (ctx: ExtensionContext) => void;
  /** Agents the currently-active agent may delegate to (its `subagents` allowlist). */
  getActiveAgentSubagents: () => string[];
  /** Whether an agent name exists in the loaded catalog (after invalid subagent filtering). */
  hasAgent: (name: string) => boolean;
  getMaxConcurrency: (cwd: string) => number;
  getMaxTotalConcurrency: (cwd: string) => number | undefined;
  getIdleTimeoutMs: (cwd: string) => number | undefined;
  getMaxTurns: (cwd: string) => number;
  getCollapsedResultLines?: CollapsedResultLinesResolver;
  getCollapsedResultMaxChars?: CollapsedResultMaxCharsResolver;
  factory: SubagentSessionFactory;
}

const TASK_PROMPT_SNIPPET = loadToolPromptSnippet(TASK_TOOL_NAME);
const TASK_DEFAULT_COLLAPSED_RESULT_LINES = 10;
const pendingSessionReservations = new Map<string, number>();
const pendingRootReservations = new Map<string, number>();
const pendingResumes = new Map<string, Promise<unknown>>();
const NOT_DISPATCHED = "Your turn was interrupted before the subagent started; nothing was dispatched.";
const directCount = (id: string) => jobTable.owned(id).filter((job) => job.kind === "subagent").length;
const rootCount = (id: string) => jobTable.forRoot(id).filter((job) => job.kind === "subagent").length;

interface TaskToolDetails {
  result?: RunResult;
  job?: JobStartRecord;
}

function reply(text: string, isError: boolean, details?: TaskToolDetails) {
  return { content: [{ type: "text" as const, text }], details, isError };
}

function errorResult(text: string): { content: Array<{ type: "text"; text: string }>; details: undefined; isError: true } {
  return { content: [{ type: "text", text: `Error: ${text}` }], details: undefined, isError: true };
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function displayString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function paint(theme: any, color: string, text: string): string {
  return theme?.fg ? theme.fg(color, text) : text;
}

function title(theme: any, text: string): string {
  return theme?.bold ? paint(theme, "toolTitle", theme.bold(text)) : paint(theme, "toolTitle", text);
}

function formatAvailableAgents(agentNames: string[]): string {
  return agentNames.length > 0 ? agentNames.join(" / ") : "no available agents";
}

function formatTaskCommand(params: { subagent_type?: unknown; max_turns?: unknown; session_id?: unknown }): string {
  const agentType = readString(params.subagent_type);
  const maxTurns = params.max_turns;
  const sessionId = readString(params.session_id);
  const active = sessionId && jobTable.currentSubagentJob(parseSessionRef(sessionId));
  const action = sessionId
    ? `${active ? "steer" : "resume"} ${sessionRef(sessionId)}${active && agentType && agentType !== active.agentType ? ` → ${agentType}` : ""}`
    : `new ${agentType || "<missing-subagent_type>"}`;
  return `task ${action}${typeof maxTurns === "number" && Number.isInteger(maxTurns) && maxTurns > 0 ? ` --max-turns ${maxTurns}` : ""}`;
}

function readOptionalPositiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`\`${name}\` must be a positive integer.`);
  return value as number;
}

function dimBlock(text: string, theme: any): string {
  const body = text.length > 0 ? text : "<missing-prompt>";
  return body
    .split("\n")
    .map((line) => paint(theme, "dim", line))
    .join("\n");
}

function countPendingSessionReservations(parentSessionId: string): number {
  return pendingSessionReservations.get(parentSessionId) ?? 0;
}

function countPendingRootReservations(rootSessionId: string): number {
  return pendingRootReservations.get(rootSessionId) ?? 0;
}

function tryReserveSessionSlot(
  parentSessionId: string,
  rootSessionId: string,
  maxConcurrency: number,
  maxTotalConcurrency: number | undefined,
): (() => void) | undefined {
  const running = directCount(parentSessionId);
  const pending = countPendingSessionReservations(parentSessionId);
  const directActive = running + pending;
  if (directActive >= maxConcurrency) return undefined;

  const totalRunning = rootCount(rootSessionId);
  const totalPending = countPendingRootReservations(rootSessionId);
  const totalActive = totalRunning + totalPending;
  if (maxTotalConcurrency !== undefined && totalActive >= maxTotalConcurrency) return undefined;

  pendingSessionReservations.set(parentSessionId, pending + 1);
  pendingRootReservations.set(rootSessionId, totalPending + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const nextDirect = (pendingSessionReservations.get(parentSessionId) ?? 0) - 1;
    if (nextDirect > 0) pendingSessionReservations.set(parentSessionId, nextDirect);
    else pendingSessionReservations.delete(parentSessionId);
    const nextTotal = (pendingRootReservations.get(rootSessionId) ?? 0) - 1;
    if (nextTotal > 0) pendingRootReservations.set(rootSessionId, nextTotal);
    else pendingRootReservations.delete(rootSessionId);
  };
}

function isTextContentItem(item: unknown): item is { type?: unknown; text?: unknown } {
  return item !== null && typeof item === "object" && (item as { type?: unknown }).type === "text";
}

function textContent(result: unknown): string {
  const content = (result as { content?: unknown })?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isTextContentItem)
    .map((item) => String(item.text ?? ""))
    .join("\n\n");
}

function extractRunResult(result: unknown): RunResult | undefined {
  const details = (result as { details?: TaskToolDetails })?.details;
  if (details?.result) return details.result;
  const raw = textContent(result);
  const completed = raw.match(/^<task id="([^"]*)" state="completed">\n<task_result>\n([\s\S]*?)\n<\/task_result>\n<\/task>$/);
  if (completed) {
    return {
      sessionId: unescapeXml(completed[1] ?? ""),
      state: "completed",
      report: unescapeXml(completed[2] ?? ""),
    };
  }
  const failedWithPartial = raw.match(
    /^<task id="([^"]*)" state="([^"]*)">\n<task_error>([\s\S]*?)<\/task_error>\n<task_partial_result>\n([\s\S]*?)\n<\/task_partial_result>\n<\/task>$/,
  );
  if (failedWithPartial) {
    const state = failedWithPartial[2] === "cancelled" ? "cancelled" : "error";
    return {
      sessionId: unescapeXml(failedWithPartial[1] ?? ""),
      state,
      error: unescapeXml(failedWithPartial[3] ?? ""),
      partialReport: unescapeXml(failedWithPartial[4] ?? ""),
    };
  }
  const failed = raw.match(/^<task id="([^"]*)" state="([^"]*)">\n<task_error>([\s\S]*?)<\/task_error>\n<\/task>$/);
  if (failed) {
    const state = failed[2] === "cancelled" ? "cancelled" : "error";
    return {
      sessionId: unescapeXml(failed[1] ?? ""),
      state,
      error: unescapeXml(failed[3] ?? ""),
    };
  }
  return undefined;
}

function renderTaskCall(args: Static<typeof taskSchema>, theme: any, lastComponent: unknown) {
  const text = lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
  const prompt = displayString(args?.prompt);
  text.setText([
    title(theme, formatTaskCommand(args ?? {})),
    "",
    dimBlock(prompt, theme),
  ].join("\n"));
  return text;
}

function renderTaskReportBody(
  report: string,
  expanded: boolean | undefined,
  isError: boolean,
  theme: any,
  context: { cwd?: string } | undefined,
  deps: Pick<SubagentTaskToolDeps, "getCollapsedResultLines" | "getCollapsedResultMaxChars">,
): string {
  const normalized = report.trim() || "(no textual report produced)";
  if (expanded) return normalized;

  const collapsedLines = resolveCollapsedResultLines(
    TASK_TOOL_NAME,
    TASK_DEFAULT_COLLAPSED_RESULT_LINES,
    context,
    deps.getCollapsedResultLines,
  ) ?? TASK_DEFAULT_COLLAPSED_RESULT_LINES;
  const maxCollapsedChars = resolveCollapsedResultMaxChars(
    TASK_TOOL_NAME,
    undefined,
    context,
    deps.getCollapsedResultMaxChars,
  );

  const errorPreview = collapsedLines <= 0 && isError;
  if (collapsedLines <= 0 && !errorPreview) return "";
  const effectiveCollapsedLines = errorPreview ? ERROR_RESULT_PREVIEW_LINES : collapsedLines;
  const effectiveMaxCollapsedChars = errorPreview
    ? Math.min(maxCollapsedChars ?? ERROR_RESULT_PREVIEW_MAX_CHARS, ERROR_RESULT_PREVIEW_MAX_CHARS)
    : maxCollapsedChars;

  const charTruncated = typeof effectiveMaxCollapsedChars === "number" && normalized.length > effectiveMaxCollapsedChars;
  const charLimitedBody = charTruncated ? normalized.slice(0, effectiveMaxCollapsedChars) : normalized;
  const lines = charLimitedBody ? charLimitedBody.split("\n") : [];
  const bodyLineBudget = errorPreview ? Math.max(0, effectiveCollapsedLines - 1) : effectiveCollapsedLines;
  const lineTruncated = lines.length > bodyLineBudget;
  const visibleLineCount = Math.max(0, lineTruncated ? effectiveCollapsedLines - 1 : lines.length);
  const remaining = Math.max(0, lines.length - visibleLineCount);
  const visibleBody = lines.slice(0, visibleLineCount).join("\n");
  const tailDetails = [
    remaining > 0 ? `${remaining} more lines` : undefined,
    charTruncated ? "output truncated" : undefined,
    remaining > 0 || charTruncated ? "ctrl+o to expand" : undefined,
  ].filter((part): part is string => Boolean(part));
  if (tailDetails.length === 0) return normalized;
  const tail = paint(theme, "muted", `... (${tailDetails.join(", ")})`);
  return visibleBody ? `${visibleBody}\n${tail}` : tail;
}

function renderFinalResult(
  result: unknown,
  expanded: boolean | undefined,
  theme: any,
  isError: boolean | undefined,
  context: { cwd?: string } | undefined,
  deps: Pick<SubagentTaskToolDeps, "getCollapsedResultLines" | "getCollapsedResultMaxChars">,
) {
  const parsed = extractRunResult(result);
  const state = parsed?.state ?? (isError ? "error" : "completed");
  const sessionId = parsed?.sessionId;
  const fallbackError = textContent(result) || state;
  const report = state === "completed"
    ? (parsed?.report ?? (textContent(result) || "(no textual report produced)"))
    : parsed?.partialReport
      ? `Error: ${parsed.error ?? fallbackError}\n\nPartial result (incomplete):\n${parsed.partialReport}`
      : (parsed?.error ?? fallbackError);
  const icon = state === "completed" ? paint(theme, "success", "✓") : paint(theme, "error", "✗");
  const sessionSuffix = sessionId ? paint(theme, "muted", ` (${sessionId})`) : "";
  const header = `${icon} ${title(theme, `task ${state}`)}${sessionSuffix}`;
  const body = renderTaskReportBody(report, expanded, state !== "completed", theme, context, deps);
  const container = new Container();
  container.addChild(new Spacer(1));
  container.addChild(new Text(header, 0, 0));
  if (body) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(paint(theme, "muted", "Result"), 0, 0));
    container.addChild(new Text(paint(theme, state === "completed" ? "toolOutput" : "error", body), 0, 0));
  }
  return container;
}

/**
 * Register the `task` delegation tool. Validation order: required args -> known-agent check ->
 * subagents allowlist -> steer or reserve a slot for a new run.
 */
export function registerSubagentTaskTool(pi: Pick<ExtensionAPI, "registerTool">, deps: SubagentTaskToolDeps): void {
  const tool = defineTool({
    name: TASK_TOOL_NAME,
    label: "Task",
    description: loadToolDescription(TASK_TOOL_NAME),
    promptSnippet: TASK_PROMPT_SNIPPET,
    parameters: taskSchema,
    executionMode: "parallel",
    renderCall(args: Static<typeof taskSchema>, theme, context) {
      return renderTaskCall(args ?? {}, theme, context.lastComponent);
    },
    renderResult(result, renderOptions, theme, context) {
      if (renderOptions.isPartial) return new Text("", 0, 0);
      return renderFinalResult(result, renderOptions.expanded, theme, context.isError, context, deps);
    },
    async execute(
      toolCallId: string,
      params: Static<typeof taskSchema>,
      signal: AbortSignal | undefined,
      _onUpdate: AgentToolUpdateCallback<TaskToolDetails> | undefined,
      ctx: ExtensionContext,
    ) {
      const agentType = readString(params?.subagent_type);
      const prompt = readString(params?.prompt);
      const ref = readString(params?.session_id);
      if (isJobId(ref)) {
        const job = jobTable.get(ref);
        return reply(`session_id takes a subagent session ID (se_…), not a job ID.${job?.kind === "subagent" ? ` Job ${ref} belongs to subagent ${sessionRef(job.sessionId)}.` : ""}`, true);
      }
      const sessionId = ref ? parseSessionRef(ref) : undefined;
      const nested = toolCallId.includes("/");

      if (!agentType && !sessionId) return errorResult("`subagent_type` is required.");
      if (!prompt) return errorResult("`prompt` is required.");
      let requestedMaxTurns: number | undefined;
      try {
        requestedMaxTurns = readOptionalPositiveInteger(params?.max_turns, "max_turns");
      } catch (error) {
        return errorResult((error as Error).message);
      }

      deps.refreshAgentCatalog(ctx);
      const allowed = deps.getActiveAgentSubagents();
      const availableAgents = formatAvailableAgents(allowed);
      const validateAgent = (type: string) => {
        if (!deps.hasAgent(type)) throw new Error(`subagent_type "${type}" does not exist. Current available agents: ${availableAgents}.`);
        if (!allowed.includes(type)) throw new Error(`subagent_type "${type}" is not allowed. The current agent may delegate to: ${availableAgents}.`);
      };
      try { if (agentType) validateAgent(agentType); }
      catch (error) { return errorResult((error as Error).message); }
      const maxTurns = requestedMaxTurns ?? deps.getMaxTurns(ctx.cwd);

      const parentSessionId = ctx.sessionManager.getSessionId();
      const rootSessionId = readRootSessionId(ctx) || parentSessionId;
      let releaseSessionReservation: (() => void) | undefined;
      if (sessionId) {
        while (pendingResumes.has(sessionId)) await pendingResumes.get(sessionId);
        const existing = jobTable.currentSubagentJob(sessionId);
        if (existing) {
          if (existing.ownerSessionId !== parentSessionId) return reply(`Not delivered: subagent ${sessionRef(sessionId)} is working on a job started by another agent; only that agent can steer it.`, true);
          if (nested) return errorResult(`subagent session "${sessionId}" is currently running; cannot resume until it finishes.`);
          const queue = getSteerQueue(existing.id);
          if (!queue) return reply(STEER_CANCELLED, true);
          const steer = await queue.enqueue(prompt, agentType || undefined, maxTurns, signal);
          return reply(steer.text, !steer.delivered);
        }
      }
      if (signal?.aborted) return reply(NOT_DISPATCHED, true);
      const childDepth = readDepth(ctx) + 1;
      const max = deps.getMaxConcurrency(ctx.cwd);
      const maxTotal = deps.getMaxTotalConcurrency(ctx.cwd);
      const reservation = tryReserveSessionSlot(parentSessionId, rootSessionId, max, maxTotal);
      if (!reservation) {
        const directActive = directCount(parentSessionId) + countPendingSessionReservations(parentSessionId);
        if (directActive >= max) {
          return reply(`Task was not started: direct subagent concurrency limit reached (${directActive}/${max} running or starting). Retry after one of them reports back.`, true);
        }
        const totalActive = rootCount(rootSessionId) + countPendingRootReservations(rootSessionId);
        return reply(`Task was not started: total subagent concurrency limit reached (${totalActive}/${maxTotal} running or starting across this delegation tree). Retry after other delegated work reports back.`, true);
      }
      releaseSessionReservation = reservation;
      let onStarted!: (job: SubagentJob) => void;
      const started = new Promise<SubagentJob>((resolve) => { onStarted = resolve; });
      const run = runSubagent(
        ctx,
        {
          agentType: agentType || undefined,
          ...(!agentType ? { validateAgent } : {}),
          onStarted: nested ? undefined : onStarted,
          prompt,
          sessionId,
          childDepth,
          idleTimeoutMs: deps.getIdleTimeoutMs(ctx.cwd),
          maxTurns,
          signal: signal ?? undefined,
          onRegistered: nested ? undefined : () => {
            releaseSessionReservation?.();
            releaseSessionReservation = undefined;
          },
        },
        deps.factory,
      );
      const ready = nested ? run : Promise.race([started, run]);
      if (sessionId) pendingResumes.set(sessionId, ready);
      try {
        const result = await ready;
        if ("kind" in result) {
          const { id, kind, summary, sessionId: childId, agentType: type } = result;
          const text = sessionId
            ? `Resumed the subagent as new job ${id}; it continues in its existing session, with its earlier context.\nIts report arrives in a new <subagent_result> message once it has finished. Do not wait for it or poll it.`
            : `Dispatched to new subagent ${sessionRef(childId)} as job ${id}; it is now working in the background.\nIts report arrives in a <subagent_result> message once it has finished all its work, even if you end your turn first. Do not wait for it, poll it, or do its work yourself; continue with independent work, or end your turn if none remains.`;
          return reply(text, false, { job: { id, kind, summary, sessionId: childId, agentType: type } });
        }
        if (nested) return reply(result.block ?? formatRunResult(result, prompt), result.state !== "completed", { result });
        return result.state === "cancelled" ? reply(NOT_DISPATCHED, true) : errorResult(result.error ?? "Subagent did not start.");
      } finally {
        releaseSessionReservation?.();
        if (sessionId) pendingResumes.delete(sessionId);
      }
    },
  });
  Object.defineProperty(tool, PI_BASE_MODULE_INSTANCE_MARKER, { value: PI_BASE_MODULE_INSTANCE_TOKEN });
  pi.registerTool(tool);
}
