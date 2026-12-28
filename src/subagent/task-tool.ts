import type { Static } from "typebox";
import { defineTool, type AgentToolUpdateCallback, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { TASK_TOOL_NAME } from "./constants.js";
import { readDepth, readRootSessionId } from "./depth.js";
import { missingJobReceiptBinding } from "../jobs/delivery.js";
import { jobRegistry, type SubagentJob } from "../jobs/registry.js";
import { isJobId, isNestedCall, parseSessionRef, sessionRef, shortId } from "../jobs/ids.js";
import { expandHint, plainText } from "../jobs/ui/format.js";
import { readJobStart, shortJobLabel, type JobStartRecord, type TaskAction } from "../jobs/records.js";
import { getSteerQueue } from "./steer.js";
import {
  formatRunResult,
  PI_BASE_MODULE_INSTANCE_MARKER,
  PI_BASE_MODULE_INSTANCE_TOKEN,
  runSubagent,
  validSessionId,
  waitForOpen,
  type RunResult,
  type SubagentSessionFactory,
} from "./runner.js";
import { taskSchema } from "./schema.js";
import { loadToolDescription, loadToolPromptSnippet } from "../tool-prompt.js";
import {
  ERROR_RESULT_PREVIEW_LINES,
  ERROR_RESULT_PREVIEW_MAX_CHARS,
  formatOptionalArgs,
  resolveCollapsedResultLines,
  resolveCollapsedResultMaxChars,
  styleAccent,
  styleMuted,
  styleOutput,
  styleToolTitle,
  type CollapsedResultLinesResolver,
  type CollapsedResultMaxCharsResolver,
} from "../render.js";
import { unescapeXml } from "../xml.js";

export interface SubagentTaskToolDeps {
  canDelegate?: (ctx: ExtensionContext) => boolean;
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
  getSessionCwd?: () => string | undefined;
  getCollapsedResultLines?: CollapsedResultLinesResolver;
  getCollapsedResultMaxChars?: CollapsedResultMaxCharsResolver;
  factory: SubagentSessionFactory;
}

const TASK_PROMPT_SNIPPET = loadToolPromptSnippet(TASK_TOOL_NAME);
const TASK_DEFAULT_COLLAPSED_RESULT_LINES = 10;
const refusal = {
  interrupted: "Not delivered: the steer was interrupted.",
  failed: "Not delivered: the subagent failed before receiving this prompt.",
  cancelled: "Not delivered: the subagent's job was cancelled before it received this prompt.",
  stopped: "Not delivered: the user stopped the subagent before it received this prompt.",
};
const NOT_DISPATCHED = "Task was not started: dispatch was interrupted.";

interface TaskToolDetails {
  result?: RunResult;
  job?: JobStartRecord;
  taskAction?: TaskAction;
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

function paint(theme: Theme, color: Parameters<Theme["fg"]>[0], text: string): string {
  return theme?.fg ? theme.fg(color, text) : text;
}

function title(theme: Theme, text: string): string {
  return theme?.bold ? paint(theme, "toolTitle", theme.bold(text)) : paint(theme, "toolTitle", text);
}

function formatAvailableAgents(agentNames: string[]): string {
  return agentNames.length > 0 ? agentNames.join(" / ") : "no available agents";
}

function formatTaskHeader(params: Static<typeof taskSchema>, theme: Theme): string {
  const agentType = plainText(readString(params?.subagent_type));
  const ref = readString(params?.session_id);
  const session = !isJobId(ref) && validSessionId(parseSessionRef(ref)) ? plainText(sessionRef(ref)) : "";
  const titleLabel = shortJobLabel(readString(params?.title)) || undefined;
  const maxTurns = typeof params?.max_turns === "number" && Number.isInteger(params.max_turns) && params.max_turns > 0
    ? params.max_turns
    : undefined;
  const target = agentType || (session ? "" : "<missing-subagent_type>");
  const suffix = formatOptionalArgs([
    ["title", titleLabel],
    ["max_turns", maxTurns],
    ["session_id", session || undefined],
  ]);
  return `${styleToolTitle(theme, "task")}${target ? ` ${styleAccent(theme, target)}` : ""}${styleOutput(theme, suffix)}`;
}

function readOptionalPositiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`\`${name}\` must be a positive integer.`);
  return value as number;
}

function dimBlock(text: string, theme: Theme): string {
  const body = text.length > 0 ? text : "<missing-prompt>";
  return body
    .split("\n")
    .map((line) => paint(theme, "dim", line))
    .join("\n");
}

function actionLabel(action: TaskAction): string {
  return action.action === "dispatch" ? `⟳ dispatched ${action.agentType}`
    : action.action === "resume" ? `⟳ resumed ${action.agentType}`
    : `↪ steered ${action.previousType ? `${action.previousType} → ` : ""}${action.agentType}`;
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

function renderTaskCall(args: Static<typeof taskSchema>, theme: Theme, lastComponent: unknown, hidePrompt = false) {
  const text = lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
  const header = formatTaskHeader(args, theme);
  if (hidePrompt) {
    text.setText(header);
    return text;
  }
  const prompt = displayString(args?.prompt);
  text.setText([
    header,
    "",
    dimBlock(plainText(prompt), theme),
  ].join("\n"));
  return text;
}

function renderTaskReportBody(
  report: string,
  expanded: boolean | undefined,
  isError: boolean,
  theme: Theme,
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
    remaining > 0 || charTruncated ? expandHint(context, "") : undefined,
  ].filter((part): part is string => Boolean(part));
  if (tailDetails.length === 0) return normalized;
  const tail = paint(theme, "muted", `... (${tailDetails.join(", ")})`);
  return visibleBody ? `${visibleBody}\n${tail}` : tail;
}

function renderFinalResult(
  result: unknown,
  expanded: boolean | undefined,
  theme: Theme,
  isError: boolean | undefined,
  context: { cwd?: string } | undefined,
  deps: Pick<SubagentTaskToolDeps, "getCollapsedResultLines" | "getCollapsedResultMaxChars">,
) {
  const parsed = extractRunResult(result);
  if (!parsed && !isError) return new Text(plainText(textContent(result)), 0, 0);
  const state = parsed?.state ?? "error";
  const sessionId = parsed?.sessionId;
  const fallbackError = textContent(result) || state;
  const report = state === "completed"
    ? (parsed?.report ?? (textContent(result) || "(no textual report produced)"))
    : parsed?.partialReport
      ? `Error: ${parsed.error ?? fallbackError}\n\nPartial result (incomplete):\n${parsed.partialReport}`
      : (parsed?.error ?? fallbackError);
  const icon = state === "completed" ? paint(theme, "success", "✓") : paint(theme, "error", "✗");
  const sessionSuffix = sessionId ? paint(theme, "muted", ` (se_${shortId(plainText(parseSessionRef(sessionId)))})`) : "";
  const header = `${icon} ${title(theme, `task ${state}`)}${sessionSuffix}`;
  const body = renderTaskReportBody(plainText(report), expanded, state !== "completed", theme, context, deps);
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
  const description = loadToolDescription(TASK_TOOL_NAME);
  const sessionDescription = () => {
    const cwd = deps.getSessionCwd?.();
    if (cwd === undefined) return;
    try {
      return `${description}\n- Default \`max_turns\` on dispatch or resume: ${deps.getMaxTurns(cwd)}.`;
    } catch {
      return undefined;
    }
  };
  const tool = defineTool({
    name: TASK_TOOL_NAME,
    label: "Task",
    // Codemode reads the registered definition via getAllTools(), while direct calls use
    // a wrapped tool whose description Pi may have copied before the session started.
    get description() {
      return sessionDescription() ?? description;
    },
    prepareLoadout() {
      const current = sessionDescription();
      if (current === undefined) return;
      return { descriptions: { [TASK_TOOL_NAME]: current } };
    },
    promptSnippet: TASK_PROMPT_SNIPPET,
    parameters: taskSchema,
    executionMode: "parallel",
    renderCall(args: Static<typeof taskSchema>, theme, context) {
      // Until a titled dispatch or resume is confirmed, show the actual instructions, including during approval.
      return renderTaskCall(args, theme, context.lastComponent, !context.expanded && Boolean(context.state?.hidePrompt));
    },
    renderResult(result, renderOptions, theme, context) {
      if (renderOptions.isPartial) return new Text("", 0, 0);
      const action = context.isError ? undefined : (result.details as TaskToolDetails | undefined)?.taskAction;
      // Only dispatch/resume has a job start record. Pi renders the call before the result; hide the
      // collapsed prompt once confirmed when the header already carries a non-empty title.
      const hidePrompt = !context.isError
        && readJobStart(result.details)?.kind === "subagent"
        && Boolean(shortJobLabel(readString(context.args?.title)));
      if (context.state && Boolean(context.state.hidePrompt) !== hidePrompt) {
        context.state.hidePrompt = hidePrompt;
        queueMicrotask(() => context.invalidate?.());
      }
      if (action) {
        const header = `${title(theme, plainText(actionLabel(action)))}${styleMuted(theme, plainText(` · ${sessionRef(action.sessionId)} · ${action.jobId}`))}`;
        const body = renderOptions.expanded
          ? `\n\n${styleMuted(theme, "Reply to agent")}\n${styleOutput(theme, plainText(textContent(result)))}`
          : "";
        return new Text(`\n${header}${body}`, 0, 0);
      }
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
      const parentSessionId = ctx.sessionManager.getSessionId();
      const sessionId = ref ? parseSessionRef(ref) : undefined;
      const nested = isNestedCall(toolCallId);
      const validateAgent = (type: string, target?: string) => {
        deps.refreshAgentCatalog(ctx);
        jobRegistry.assertCanStart(parentSessionId);
        if (ctx.sessionManager.getSessionId() !== parentSessionId || deps.canDelegate?.(ctx) === false) {
          throw Error("The current agent is not allowed to delegate.");
        }
        const allowed = deps.getActiveAgentSubagents();
        const available = formatAvailableAgents(allowed);
        for (const name of new Set([type, target])) {
          if (!name) continue;
          if (!deps.hasAgent(name)) throw Error(`subagent_type "${name}" does not exist. Current available agents: ${available}.`);
          if (!allowed.includes(name)) throw Error(`subagent_type "${name}" is not allowed. The current agent may delegate to: ${available}.`);
        }
      };
      if (isJobId(ref)) {
        const job = jobRegistry.get(ref);
        let hint = "";
        if (job?.kind === "subagent" && job.ownerSessionId === parentSessionId) {
          try { validateAgent(job.agentType); hint = ` Job ${ref} belongs to subagent session ${sessionRef(job.sessionId)}.`; }
          catch { /* No metadata outside the current delegation policy. */ }
        }
        return reply(`session_id takes a subagent session ID (se_…), not a job ID.${hint}`, true);
      }
      if (params.session_id !== undefined && !validSessionId(sessionId ?? "")) return errorResult("Expected a full subagent session ID.");

      if (!agentType && !sessionId) return errorResult("`subagent_type` is required.");
      if (!prompt) return errorResult("`prompt` is required.");
      let requestedMaxTurns: number | undefined;
      try {
        requestedMaxTurns = readOptionalPositiveInteger(params?.max_turns, "max_turns");
      } catch (error) {
        return errorResult((error as Error).message);
      }

      if (!nested) {
        const reason = missingJobReceiptBinding(pi, ctx);
        if (reason) return errorResult(reason);
      }
      const rootSessionId = readRootSessionId(ctx) || parentSessionId;
      try {
        while (sessionId) {
          const existing = jobRegistry.currentSubagentJob(sessionId);
          if (!existing) {
            const busy = jobRegistry.busy(sessionId);
            if (!busy) break;
            if (jobRegistry.isWithin(parentSessionId, sessionId)) return errorResult("Cannot resume an active ancestor.");
            await waitForOpen(busy, signal);
            continue;
          }
          if (existing.ownerSessionId !== parentSessionId) return reply(`Not delivered: subagent session ${sessionRef(sessionId)} is working on a job started by another session; only the delegating session can steer it.`, true);
          if (existing.state === "stopping") return reply(`Not delivered: the job in subagent session ${sessionRef(sessionId)} is stopping.`, true);
          if (nested) return errorResult(`Not delivered: subagent session ${sessionRef(sessionId)} is currently running and nested calls cannot steer it.`);
          const authorize = (source: string) => validateAgent(source, agentType);
          try { authorize(existing.agentType); }
          catch (error) { return reply(`Not delivered: ${(error as Error).message}`, true); }
          const queue = getSteerQueue(existing.id);
          if (!queue) return reply(`Not delivered: job ${existing.id} has no active steer queue.`, true);
          const steer = await queue.enqueue(prompt, agentType || undefined, requestedMaxTurns, signal, authorize, displayString(params.title));
          if (!steer.delivered) return reply(steer.error ? `Not delivered: ${steer.error}` : refusal[steer.reason], true);
          const { action } = steer;
          return reply(`Steered job ${action.jobId}. Input delivered to session ${sessionRef(action.sessionId)}${action.previousType ? `, now as ${action.agentType}` : ""}.\n` +
            "The original task and delivered steers share one report.", false, { taskAction: action });
        }
        validateAgent(agentType);
      } catch (error) {
        return signal?.aborted ? reply(NOT_DISPATCHED, true) : errorResult((error as Error).message);
      }
      if (signal?.aborted) return reply(NOT_DISPATCHED, true);
      const childDepth = readDepth(ctx) + 1;
      const max = deps.getMaxConcurrency(ctx.cwd);
      const maxTotal = deps.getMaxTotalConcurrency(ctx.cwd);
      const { direct: directActive, total: totalActive } = jobRegistry.counts(parentSessionId, rootSessionId);
      if (directActive >= max) {
        return reply(`Task was not started: direct subagent concurrency limit reached (${directActive}/${max} slots in use).`, true);
      }
      if (maxTotal !== undefined && totalActive >= maxTotal) {
        return reply(`Task was not started: total subagent concurrency limit reached (${totalActive}/${maxTotal} slots in use across this delegation tree).`, true);
      }
      let onStarted!: (job: SubagentJob) => void;
      const started = new Promise<SubagentJob>((resolve) => { onStarted = resolve; });
      const run = runSubagent(
        ctx,
        {
          agentType: agentType || undefined,
          validateAgent,
          onStarted: nested ? undefined : onStarted,
          prompt,
          title: displayString(params.title),
          sessionId,
          childDepth,
          idleTimeoutMs: deps.getIdleTimeoutMs(ctx.cwd),
          maxTurns: requestedMaxTurns ?? deps.getMaxTurns(ctx.cwd),
          signal,
        },
        deps.factory,
      );
      const ready = await Promise.race([
        started.then(job => ({ tag: "started" as const, job })),
        run.then(result => ({ tag: "finished" as const, result })),
      ]);
      if (ready.tag === "started") {
        const { id, kind, summary, sessionId: childId, agentType: type } = ready.job;
        const text = sessionId
          ? `Resumed session ${sessionRef(childId)} as new job ${id}. Role: ${type}.`
          : `Dispatched to new subagent session ${sessionRef(childId)} as job ${id}. Role: ${type}.`;
        return reply(`${text}\nExpect <subagent_result> asynchronously on completion, failure, or timeout.`, false, {
          job: { id, kind, summary, sessionId: childId, agentType: type },
          taskAction: { action: sessionId ? "resume" : "dispatch", jobId: id, sessionId: childId, agentType: type },
        });
      }
      const { result } = ready;
      if (nested) return reply(result.block ?? formatRunResult(result, prompt), result.state !== "completed", { result });
      return result.state === "cancelled" ? reply(NOT_DISPATCHED, true) : errorResult(`Task was not started: ${result.error ?? "unknown error"}`);
    },
  });
  Object.defineProperty(tool, PI_BASE_MODULE_INSTANCE_MARKER, { value: PI_BASE_MODULE_INSTANCE_TOKEN });
  pi.registerTool(tool);
}
