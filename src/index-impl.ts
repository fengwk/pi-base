import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createFindToolDefinition } from "./find-tool.js";
import { registerReadTool } from "./read.js";
import { registerEditTool } from "./edit.js";
import { registerGrepTool } from "./grep.js";
import { registerWriteTool } from "./write.js";
import { registerBashRendererTool } from "./bash-renderer.js";
import { type LoadedPiBaseSettings } from "./config.js";
import { registerPermissionGuard, selectPermissionChoice, truncatePermissionLine } from "./permission.js";
import { loadRuntimePiBaseSettings, reloadRuntimePiBaseSettings, reportRuntimeSettingsWarnings, toggleRuntimeYolo } from "./runtime-settings.js";
import { lspManager } from "./lsp/client.js";
import { registerLspTools, type LspResolverFactory } from "./lsp/tools.js";
import { LspDiscoveryResolver } from "./lsp/discovery.js";
import { applyUnifiedOutputTruncation } from "./tool-output.js";
import { mapFilePathToPath } from "./tool-arg-aliases.js";
import { canonicalizeAssistantToolCalls } from "./tool-call-canonicalization.js";
import { findSchema } from "./schemas/find.js";
import { inferToolResultIsError } from "./tool-result.js";
import { loadToolDescription, loadToolPromptSnippet } from "./tool-prompt.js";
import { formatOptionalArgs, renderStreamingCallText, renderRawResult, resolveCollapsedResultLines, resolveCollapsedResultMaxChars, resolveToolPatternValue, shortenHomePath, styleAccent, styleMuted, styleOutput, styleToolTitle, type CollapsedResultLinesResolver, type CollapsedResultMaxCharsResolver } from "./render.js";
import { applyContextCompressionToMessages, shouldApplyContextCompression } from "./context-compression.js";
import { applyAnthropicCompressionBoundaryCacheMarker } from "./anthropic-cache-boundary.js";
import { registerCompactionModel } from "./compaction-model.js";
import { registerRuntimeDiagnosticHost, reportRuntimeWarning } from "./runtime-diagnostics.js";
import { registerResumeAllCommand } from "./resume-all.js";
import { createTimeoutSignal, parseTimeoutSeconds } from "./timeout.js";
import { withPiBaseErrorMarker } from "./tool-error-marker.js";
import { describeToolWorkdirForDisplay, resolveToolPath, resolveToolWorkdir } from "./path-utils.js";
import { LSP_TOOL_NAMES } from "./schemas/lsp.js";
import { JOB_TOOL_NAMES } from "./schemas/jobs.js";
import { registerNotifySupport, type RegisterNotifySupportOptions } from "./notify.js";
import { hasUnfinishedJobs } from "./jobs/registry.js";
import { hasPendingJobWake } from "./jobs/delivery.js";
import { registerJobSupport } from "./jobs/index.js";
import { registerJobsStatus } from "./jobs/rpc-status.js";
import { registerJobsTools } from "./jobs/jobs-tool.js";
import { cleanJobLogsOnce } from "./jobs/shell-jobs.js";
import { registerAgentSupport } from "./agent-support.js";
import { getStartupCliOverrides } from "./cli-options.js";
import { registerGlobalAgentsFile } from "./global-agents.js";
import { registerSystemPromptModelControl } from "./system-prompt-model.js";
import { getContextFilePolicy, isSessionDisposed, markSessionStartSeen, observePiSessions, onSessionClose, type ContextFilePolicy } from "./pi-session.js";
import { TASK_TOOL_NAME } from "./subagent/constants.js";
import { resolveSubagentConfig } from "./subagent/config.js";
import { isRootSession, readDepth, readRootSessionId, ROOT_DEPTH } from "./subagent/depth.js";
import {
  clearSubagentPermissionHost,
  setSubagentPermissionHost,
  type SubagentPermissionHost,
} from "./subagent/permission-host.js";
import { createRealSubagentFactory, getLiveSubagentView } from "./subagent/runner.js";
import { stopJobs } from "./jobs/control.js";
import { pauseJobWake } from "./jobs/delivery.js";
import { stopDetached } from "./jobs/shell-jobs.js";
import { registerJobsCommand } from "./jobs/ui/command.js";
import { mountJobsWidget } from "./jobs/ui/widget.js";
import { registerJobMessageRenderers } from "./jobs/ui/messages.js";
import { registerSubagentTaskTool } from "./subagent/task-tool.js";
import { registerSubagentCommand } from "./subagent/command.js";
export { LspDiscoveryResolver, type LspDiscoveryConfig, type LspSupportInfo, type LspServerConfig, type LspServerEntry, type LspWorkspaceDataConfig, type LspWorkspaceDataMode } from "./lsp/discovery.js";
export { loadPiBaseSettings, type PermissionAction, type PermissionConfig, type PermissionRuleEntry, type PiBaseSettings, type RenderConfig, type CollapsedToolResultLinesConfig, type CollapsedToolResultMaxCharsConfig, type NotifyConfig, type YoloMode, type CompactionModelConfig, type CompactionThinkingLevel, type ContextCompressionConfig, type SubagentConfig, type SystemPromptConfig, type ToolModelsConfig } from "./config.js";
export type { PiBaseNotifyKind, PiBaseNotifyPayload } from "./notify.js";

const BASE_TOOL_NAMES = [
  "read",
  "grep",
  "find",
  "shell",
  "edit",
  "write",
  ...LSP_TOOL_NAMES,
] as const;

type RegisteredToolInfo = ReturnType<ExtensionAPI["getAllTools"]>[number];

// Pi's basic host tools only; native MCP/codemode/discovery extensions
// also use the builtin source and must remain available.
const REPLACED_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read", "bash", "powershell", "edit", "write", "grep", "find", "ls",
]);

function isReplacedBuiltinTool(tool: RegisteredToolInfo): boolean {
  return tool.sourceInfo?.source === "builtin" && REPLACED_BUILTIN_TOOL_NAMES.has(tool.name);
}

export interface PiBaseExtensionOptions {
  notify?: Omit<RegisterNotifySupportOptions, "hasUnfinishedJobs">;
  /** Optional context policy for SDK hosts whose custom resource loader does not expose one. */
  contextFilePolicy?: ContextFilePolicy;
}


type CachedLspResolverFactory = LspResolverFactory & { clear: () => void };
function createResolverFactory(loadSettings: (cwd: string) => LoadedPiBaseSettings): CachedLspResolverFactory {
  const cache = new Map<string, { loaded: LoadedPiBaseSettings; resolver: LspDiscoveryResolver }>();
  const create = ((cwd: string) => {
    const loaded = loadSettings(cwd);
    const key = JSON.stringify([loaded.globalPath, loaded.projectPath, cwd]);
    const cached = cache.get(key);
    if (cached && cached.loaded === loaded) return cached.resolver;
    const resolver = new LspDiscoveryResolver(loaded.settings.lsp ?? {});
    cache.set(key, { loaded, resolver });
    return resolver;
  }) as CachedLspResolverFactory;
  create.clear = () => cache.clear();
  return create;
}

function createCollapsedResultLinesResolver(loadSettings: (cwd: string) => LoadedPiBaseSettings): CollapsedResultLinesResolver {
  return (cwd: string, toolName: string) => {
    const config = loadSettings(cwd).settings.render?.collapsedToolResultLines;
    return resolveToolPatternValue(config, toolName);
  };
}
function createCollapsedResultMaxCharsResolver(loadSettings: (cwd: string) => LoadedPiBaseSettings): CollapsedResultMaxCharsResolver {
  return (cwd: string, toolName: string) => {
    const config = loadSettings(cwd).settings.render?.collapsedToolResultMaxChars;
    return resolveToolPatternValue(config, toolName);
  };
}

type FindToolDefinitionFactory = (cwd: string) => any;
function formatFindCall(args: any, theme: any, cwd?: string): string {
  const pattern = String(args?.pattern ?? "<missing-pattern>");
  const path = shortenHomePath(String(args?.path ?? "<missing-path>"));
  const { rawWorkdir, usedDefault } = describeToolWorkdirForDisplay(args?.workdir, cwd);
  const workdir = usedDefault ? "" : `${styleMuted(theme, " from ")}${styleAccent(theme, shortenHomePath(rawWorkdir))}`;
  const suffix = formatOptionalArgs([
    ["limit", args?.limit],
    ["timeout_seconds", args?.timeout_seconds],
  ]);
  return `${styleToolTitle(theme, "find")} ${styleOutput(theme, pattern)} ${styleMuted(theme, "in")} ${styleAccent(theme, path)}${workdir}${styleOutput(theme, suffix)}`;
}

/**
 * Wrap upstream's `find` so that `path` is required.
 *
 * Two layers of enforcement, by design:
 * 1. Schema: we override `parameters` with `findSchema` (path is a non-optional
 *    string), so the model sees a required field in its tool description.
 * 2. Runtime: we re-check `params.path` in `execute` and return `isError: true`
 *    if it is missing or empty. The schema is the contract; the runtime check
 *    is defense in depth in case the model bypasses schema validation.
 *
 * `path` resolution defaults to the session `ctx.cwd`. If `workdir` is provided,
 * resolution uses that directory instead. Callers should pass `workdir` whenever
 * they intend to search outside the current workspace root.
 */
export function registerFindTool(
  pi: ExtensionAPI,
  createToolDefinition: FindToolDefinitionFactory = createFindToolDefinition,
  options: { getCollapsedResultLines?: CollapsedResultLinesResolver; getCollapsedResultMaxChars?: CollapsedResultMaxCharsResolver } = {},
): void {
  const template = createToolDefinition(process.cwd());
  const tool = withPiBaseErrorMarker({
    ...template,
    prepareArguments(args: unknown) {
      return mapFilePathToPath(args);
    },
    parameters: findSchema,
    description: loadToolDescription("find"),
    promptSnippet: loadToolPromptSnippet("find"),
    renderCall(args: any, theme: any, context: any) {
      const mappedArgs = mapFilePathToPath(args);
      return renderStreamingCallText(formatFindCall(mappedArgs, theme, context?.cwd), theme, context);
    },
    renderResult(result: any, renderOptions: any, theme: any, context: any) {
      const collapsedLines = resolveCollapsedResultLines("find", undefined, context, options.getCollapsedResultLines);
      const maxCollapsedChars = resolveCollapsedResultMaxChars("find", undefined, context, options.getCollapsedResultMaxChars);
      return renderRawResult(result, { ...renderOptions, collapsedLines, maxCollapsedChars }, theme, context);
    },
    async execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any = {}) {
      try {
        const { cwd } = resolveToolWorkdir(params?.workdir, ctx.cwd ?? process.cwd());
        const { rawPath, absolutePath } = resolveToolPath(typeof params?.path === "string" ? params.path : "", cwd);
        if (!rawPath.trim()) {
          throw new Error('find requires an explicit `path` argument. There is no default search directory.');
        }
        const scopedTool = createToolDefinition(cwd);
        const timeoutSeconds = params.timeout_seconds === undefined ? undefined : parseTimeoutSeconds(params.timeout_seconds, "timeout_seconds", 1);
        const scopedParams = { ...params, path: absolutePath };
        delete scopedParams.workdir;
        delete scopedParams.timeout_seconds;
        const timeout = timeoutSeconds === undefined ? undefined : createTimeoutSignal(signal, timeoutSeconds);
        try {
          return await scopedTool.execute(toolCallId, scopedParams, timeout?.signal ?? signal, onUpdate, ctx);
        } catch (error) {
          if (timeout?.didTimeout()) {
            return {
              content: [{
                type: "text" as const,
                text: `Error: find timed out after ${timeoutSeconds}s.`,
              }],
              isError: true,
            };
          }
          throw error;
        } finally {
          timeout?.cleanup();
        }
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Error: ${(error as Error).message}` }], isError: true };
      }
    },
  });
  pi.registerTool(tool as any);
}

export default function piBaseExtension(pi: ExtensionAPI, options: PiBaseExtensionOptions = {}): void {
  observePiSessions();
  const contextFilePolicy = (ctx: ExtensionContext) => getContextFilePolicy(ctx) ?? options.contextFilePolicy;
  let sessionAgentDir: string | undefined = options.contextFilePolicy?.agentDir;
  let sessionCwd: string | undefined;
  const syncSessionAgentDir = (ctx: ExtensionContext, resetWhenMissing = false): string | undefined => {
    const agentDir = contextFilePolicy(ctx)?.agentDir;
    if (agentDir !== undefined || resetWhenMissing) {
      sessionAgentDir = agentDir;
    }
    return agentDir ?? sessionAgentDir;
  };
  const resolveAgentDir = (ctx?: ExtensionContext): string | undefined =>
    ctx ? syncSessionAgentDir(ctx) : sessionAgentDir;
  const loadSettings = (cwd: string, ctx?: ExtensionContext) =>
    loadRuntimePiBaseSettings(cwd, resolveAgentDir(ctx));
  pi.on("message_end", (event) => {
    const message = canonicalizeAssistantToolCalls(event.message);
    // Returning a replacement lets Pi keep agent state, session persistence, and execution
    // on the same canonical tool-call arguments.
    return message === event.message ? undefined : { message };
  });
  registerCompactionModel(pi, (cwd, ctx) => {
    const { compactionModel, compactionThinkingLevel } = loadSettings(cwd, ctx).settings;
    return { compactionModel, compactionThinkingLevel };
  });
  // This exact resolver is passed to both the permission guard and mutation call renderers.
  // A yolo-enabled tool call bypasses approval, so it must not briefly expand only to collapse
  // again when its fast execution settles.
  const isYoloEnabled = (cwd: string, ctx?: ExtensionContext): boolean => loadSettings(cwd, ctx).settings.yolo === true;
  const toggleYolo = (cwd: string, ctx?: ExtensionContext): boolean => toggleRuntimeYolo(cwd, resolveAgentDir(ctx));
  const resolverFactory = createResolverFactory(loadSettings);
  const getCollapsedResultLines = createCollapsedResultLinesResolver(loadSettings);
  const getCollapsedResultMaxChars = createCollapsedResultMaxCharsResolver(loadSettings);
  const syncLsp = (absolutePath: string) => {
    void lspManager.syncFileIfOpen(absolutePath).catch(() => undefined);
  };
  pi.on("session_start", async (event, ctx) => {
    sessionCwd = ctx.cwd;
    markSessionStartSeen(ctx);
    const agentDir = syncSessionAgentDir(ctx, true);
    if (event.reason === "reload") {
      reloadRuntimePiBaseSettings();
      resolverFactory.clear();
      if (isRootSession(ctx)) await lspManager.shutdownAll();
    } else {
      resolverFactory.clear();
    }
    reportRuntimeSettingsWarnings(ctx.cwd, (message) => reportRuntimeWarning(ctx, message), agentDir);
  });
  // Sync settings context even on unbound SDK sessions, before the SDK prepares the tool loadout.
  const syncFromEventContext = (_event: unknown, ctx: ExtensionContext) => {
    if (isSessionDisposed(pi)) return;
    sessionCwd = ctx.cwd;
    syncSessionAgentDir(ctx);
  };
  pi.on("before_agent_start", syncFromEventContext);
  pi.on("tool_call", syncFromEventContext);
  pi.on("session_tree", syncFromEventContext);
  pi.on("model_select", syncFromEventContext);

  registerReadTool(pi, {
    createResolver: resolverFactory,
    getCollapsedResultLines,
    getCollapsedResultMaxChars,
  });
  registerGrepTool(pi, { getCollapsedResultLines, getCollapsedResultMaxChars });
  // `find` uses the same `fd` backend as pi-coding-agent, but pi-base owns the
  // child-process termination strategy so timeout/abort handling is consistent
  // with the local grep/bash wrappers.
  registerFindTool(pi, createFindToolDefinition, { getCollapsedResultLines, getCollapsedResultMaxChars });
  registerBashRendererTool(pi, { getCollapsedResultLines, getCollapsedResultMaxChars });
  registerJobsTools(pi);
  pi.on("session_start", async (_event, ctx) => {
    if (isRootSession(ctx)) await cleanJobLogsOnce();
  });
  registerEditTool(pi, {
    getCollapsedResultLines,
    getCollapsedResultMaxChars,
    onSuccessfulEdit: (absolutePath) => { syncLsp(absolutePath); },
  });
  registerWriteTool(pi, {
    onSuccessfulWrite: syncLsp,
    getCollapsedResultLines,
    getCollapsedResultMaxChars,
    isYoloEnabled,
  });
  registerLspTools(pi, { resolverFactory, getCollapsedResultLines, getCollapsedResultMaxChars });
  const subagentControls = {
    taskToolName: TASK_TOOL_NAME,
    getMaxDepth: (cwd: string) => resolveSubagentConfig(loadSettings(cwd)).maxDepth,
    readDepth,
  };
  pi.registerFlag("agent", {
    type: "string",
    description: "Start in a specific pi-base agent by name (e.g. --agent reviewer). Ignored if the resumed session already has an agent.",
  });
  registerGlobalAgentsFile(pi, contextFilePolicy);
  registerSystemPromptModelControl(pi, loadSettings);
  const agentHandle = registerAgentSupport(pi, {
    subagentControls,
    getStartupAgentName: () => {
      const value = pi.getFlag("agent");
      return typeof value === "string" && value.length > 0 ? value : undefined;
    },
    getConfiguredDefaultAgentName: (cwd: string) => loadSettings(cwd).settings.defaultAgent,
    getSessionAgentDir: (ctx) => resolveAgentDir(ctx),
    getToolModels: (cwd) => loadSettings(cwd).settings.toolModels,
    getStartupCliOverrides,
    defaultToolNames: [...BASE_TOOL_NAMES, ...JOB_TOOL_NAMES],
    isToolActivatable: (tool) => !isReplacedBuiltinTool(tool) && tool.name !== "bash",
    runtimeOwnedToolNames: [...JOB_TOOL_NAMES],
  });
  pi.on("context", ({ messages }) => {
    // Exclude incomplete drafts before estimating the request. Pi would also replay retired
    // automation messages as user instructions. Keep both in the saved transcript only.
    const kept = messages.filter(message => {
      if (message.role === "assistant") return message.stopReason !== "aborted" && message.stopReason !== "error";
      return message.role !== "custom" || message.customType !== "pi-base-goal-control";
    });
    if (kept.length !== messages.length) return { messages: kept };
  });
  registerJobSupport(pi);
  registerJobsStatus(pi);
  // Stop jobs before awaiting shared LSP shutdown; a late result must not wake the outgoing session.
  onSessionClose(pi, (ctx) => {
    const root = isRootSession(ctx);
    resolverFactory.clear();
    if (root) return lspManager.shutdownAll();
  });
  const hasJobWork = (sessionId: string) =>
    hasUnfinishedJobs(sessionId) || hasPendingJobWake(sessionId);
  const notifyHooks = registerNotifySupport(pi, {
    loadSettings,
    ...options.notify,
    hasUnfinishedJobs: hasJobWork,
  });
  registerSubagentTaskTool(pi, {
    canDelegate: agentHandle.canDelegate,
    refreshAgentCatalog: agentHandle.refreshAgentCatalog,
    getActiveAgentSubagents: agentHandle.getActiveAgentSubagents,
    hasAgent: agentHandle.hasAgent,
    getMaxConcurrency: (cwd: string) => resolveSubagentConfig(loadSettings(cwd)).maxConcurrency,
    getMaxTotalConcurrency: (cwd: string) => resolveSubagentConfig(loadSettings(cwd)).maxTotalConcurrency,
    getIdleTimeoutMs: (cwd: string) => resolveSubagentConfig(loadSettings(cwd)).idleTimeoutMs,
    getMaxTurns: (cwd: string) => resolveSubagentConfig(loadSettings(cwd)).maxTurns,
    getSessionCwd: () => sessionCwd,
    getCollapsedResultLines,
    getCollapsedResultMaxChars,
    factory: createRealSubagentFactory({
      getContextFilePolicy: contextFilePolicy,
      resolveAgentRuntimeConfig: agentHandle.resolveAgentRuntimeConfig,
      resolveModelMaxRetries: (cwd: string) => resolveSubagentConfig(loadSettings(cwd)).modelMaxRetries,
    }),
  });
  registerPermissionGuard(pi, {
    loadSettings,
    toggleYolo,
    isYoloEnabled,
    onPermissionAsked: notifyHooks.onPermissionAsked,
    onPermissionRejected: notifyHooks.onPermissionRejected,
    resolveSubagentInfo: (ctx) => {
      const depth = readDepth(ctx);
      if (depth <= ROOT_DEPTH) return undefined;
      const originSessionId = ctx.sessionManager.getSessionId?.()?.trim();
      return {
        agentType: agentHandle.getActiveAgentName(),
        depth,
        rootSessionId: readRootSessionId(ctx),
        ...(originSessionId ? { originSessionId } : {}),
        originInstanceId: notifyHooks.getOriginInstanceId(ctx),
        originTurn: notifyHooks.getTurnNumber(ctx),
      };
    },
  });
  registerResumeAllCommand(pi, (ctx) => resolveAgentDir(ctx));
  const openJobs = registerJobsCommand(pi, {
    stopJobs: (ids) => stopJobs(ids, "user", "jobs_panel"),
    stopDetached,
    pauseWake: pauseJobWake,
  });
  registerSubagentCommand(pi, openJobs);
  registerJobMessageRenderers(pi);
  // Every root owns the process-local diagnostic relay for its child tree. A UI-owning root also
  // hosts subagent permission prompts and the live tree widget.
  let registeredHost: SubagentPermissionHost | null = null;
  let registeredHostRootSessionId: string | null = null;
  let hostChain: Promise<unknown> = Promise.resolve();
  let unsubscribeWidget: (() => void) | null = null;
  let disposeRuntimeDiagnosticHost: (() => void) | null = null;
  let runtimeDiagnosticHostRootSessionId: string | null = null;
  pi.on("session_start", async (_event, ctx?: ExtensionContext) => {
    if (!ctx || !isRootSession(ctx)) return;
    disposeRuntimeDiagnosticHost?.();
    const rootSessionId = readRootSessionId(ctx);
    disposeRuntimeDiagnosticHost = registerRuntimeDiagnosticHost(ctx);
    runtimeDiagnosticHostRootSessionId = rootSessionId;
    if (!ctx.hasUI) return;
    if (registeredHost) {
      if (registeredHostRootSessionId === null) clearSubagentPermissionHost(registeredHost);
      else clearSubagentPermissionHost(registeredHostRootSessionId, registeredHost);
      registeredHost = null;
      registeredHostRootSessionId = null;
    }
    const host: SubagentPermissionHost = async (req) => {
      const run = hostChain.then(async () => {
        if (registeredHost !== host || registeredHostRootSessionId !== rootSessionId) {
          throw new Error("Subagent permission host is no longer active");
        }
        if (req.signal?.aborted) throw new Error("Operation aborted");
        await notifyHooks.onPermissionAsked({
          ctx,
          originSessionId: req.originSessionId,
          originInstanceId: req.originInstanceId,
          originTurn: req.originTurn,
        });
        if (req.signal?.aborted) throw new Error("Operation aborted");
        const summary = req.prompt.replace(/^Permission request:\s*/i, "");
        const title = truncatePermissionLine(`⟳ subagent「${req.agentType}」(depth ${req.depth}) requests permission: ${summary}`);
        const choice = await selectPermissionChoice(ctx, title, ["Yes", "No"], req.signal);
        if (registeredHost !== host || registeredHostRootSessionId !== rootSessionId) {
          throw new Error("Subagent permission host is no longer active");
        }
        if (req.signal?.aborted) throw new Error("Operation aborted");
        if (choice !== "Yes") notifyHooks.onPermissionRejected({ ctx });
        return choice === "Yes";
      });
      hostChain = run.catch(() => undefined);
      return run;
    };
    registeredHost = host;
    registeredHostRootSessionId = rootSessionId;
    setSubagentPermissionHost(rootSessionId, host);

    unsubscribeWidget?.();
    unsubscribeWidget = mountJobsWidget(ctx.ui, rootSessionId, {
      getSubagentLiveInfo: (sessionId) => {
        const view = getLiveSubagentView(sessionId);
        if (!view) return undefined;
        const activeTool = view.getActiveTools().find((tool) => tool.executionStarted)?.toolName;
        const model = view.getModel?.()?.modelId;
        return { activeTool, model };
      },
    });
  });
  onSessionClose(pi, (ctx) => {
    const shutdownRootSessionId = isRootSession(ctx) ? readRootSessionId(ctx) : null;
    if (shutdownRootSessionId !== null && runtimeDiagnosticHostRootSessionId === shutdownRootSessionId) {
      disposeRuntimeDiagnosticHost?.();
      disposeRuntimeDiagnosticHost = null;
      runtimeDiagnosticHostRootSessionId = null;
    }
    const ownsRegisteredUi = shutdownRootSessionId !== null
      && registeredHostRootSessionId === shutdownRootSessionId;
    if (registeredHost && ownsRegisteredUi) {
      clearSubagentPermissionHost(shutdownRootSessionId, registeredHost);
      registeredHost = null;
      registeredHostRootSessionId = null;
    }
    if (ownsRegisteredUi && unsubscribeWidget) {
      unsubscribeWidget();
      unsubscribeWidget = null;
    }
  });

  pi.on("context", async (event, ctx) => {
    if (isSessionDisposed(pi) || !Array.isArray(event.messages)) return undefined;
    const compressionConfig = loadSettings(ctx.cwd, ctx).settings.contextCompression;
    if (!shouldApplyContextCompression(compressionConfig, ctx.model?.provider)) return undefined;
    const messages = applyContextCompressionToMessages(event.messages, ctx.cwd, compressionConfig, { systemPrompt: ctx.getSystemPrompt?.() });
    return messages === event.messages ? undefined : { messages };
  });
  pi.on("before_provider_request", async (event) => {
    if (!applyAnthropicCompressionBoundaryCacheMarker(event.payload)) return undefined;
    return event.payload;
  });

  // Global output guard: applies to every tool result that flows through Pi, including third-party tools.
  pi.on("tool_result", async (event) => {
    const original = {
      content: event.content,
      details: event.details,
      isError: event.isError,
      structuredContent: event.structuredContent,
    };
    const nextIsError = inferToolResultIsError(event.toolName, original);
    const truncated = await applyUnifiedOutputTruncation(event.toolName, original);
    const isErrorChanged = Boolean(event.isError) !== nextIsError;
    if (!truncated.truncated && !isErrorChanged) return undefined;
    return {
      content: truncated.result.content,
      details: truncated.result.details,
      ...(nextIsError ? { isError: true } : {}),
    };
  });

}
