import { createBashTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGracefulBashOperations, spawnShellCommand } from "./bash-operations.js";
import { renderStreamingCallText } from "./render.js";
import { shellSchema } from "./schemas/shell.js";
import {
  buildBashRenderText,
  buildHostShellOptions,
  createBashRenderTimerRegistry,
  formatBashCall,
  loadBashDescription,
  loadBashPromptSnippet,
  type BashDefinitionFactory,
  type BashFactory,
  type BashRenderTimerRegistry,
} from "./bash-renderer-core.js";
import { resolveToolWorkdir } from "./path-utils.js";
import { onSessionClose } from "./pi-session.js";
import { BACKGROUND_TIMEOUT_SECONDS, parseTimeoutSeconds, SHELL_TIMEOUT_SECONDS } from "./timeout.js";
import { withPiBaseErrorMarker } from "./tool-error-marker.js";
import { getShellEnv } from "./internal/pi-coding-agent-utils.js";
import { missingJobReceiptBinding } from "./jobs/delivery.js";
import { isNestedCall, shortId } from "./jobs/ids.js";
import { readJobStart } from "./jobs/records.js";
import { startBackgroundShell, startDetachedShell } from "./jobs/shell-jobs.js";
import { readRootSessionId } from "./subagent/depth.js";

// Match the session environment Pi supplies to foreground shell operations.
function sessionShellEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const env = getShellEnv();
  for (const name of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) delete env[name];
  env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
  const file = ctx.sessionManager.getSessionFile();
  if (file) env.PI_SESSION_FILE = file;
  if (ctx.model) {
    env.PI_PROVIDER = ctx.model.provider;
    env.PI_MODEL = ctx.model.id;
  }
  if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  return env;
}

export { buildHostShellOptionsFor, describeShellFor } from "./bash-renderer-core.js";

const MAX_BUILTIN_CACHE_ENTRIES = 16;
const headlessTimerRegistries = new Set<BashRenderTimerRegistry>();

function getOrCreateBounded<V>(cache: Map<string, V>, key: string, create: (key: string) => V): V {
  const existing = cache.get(key);
  if (existing !== undefined) {
    // Refresh recency for simple LRU eviction.
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  if (cache.size >= MAX_BUILTIN_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const value = create(key);
  cache.set(key, value);
  return value;
}

export function registerBashRendererTool(
  pi: Pick<ExtensionAPI, "registerTool"> & Partial<Pick<ExtensionAPI, "on">>,
  options: { createBuiltInBashTool?: BashFactory; createBuiltInBashToolDefinition?: BashDefinitionFactory; getCollapsedResultLines?: any; getCollapsedResultMaxChars?: any } = {},
) {
  const shellOptions = buildHostShellOptions();
  const executionTools = new Map<string, ReturnType<BashFactory>>();
  const renderDefinitions = new Map<string, ReturnType<BashDefinitionFactory>>();
  const timerRegistry = createBashRenderTimerRegistry();

  const clearCaches = () => {
    executionTools.clear();
    renderDefinitions.clear();
  };

  const getBuiltInExecutionTool = (cwd: string): ReturnType<BashFactory> =>
    getOrCreateBounded(executionTools, cwd, (dir): ReturnType<BashFactory> =>
      options.createBuiltInBashTool
        ? options.createBuiltInBashTool(dir)
        : createBashTool(dir, {
            ...shellOptions,
            operations: createGracefulBashOperations({ shellPath: shellOptions?.shellPath, maxPostExitWaitMs: 1_000 }),
          }) as ReturnType<BashFactory>);

  const getBuiltInRenderDefinition = (cwd: string) =>
    getOrCreateBounded(renderDefinitions, cwd, (dir) =>
      options.createBuiltInBashToolDefinition ? options.createBuiltInBashToolDefinition(dir) : {});

  if (typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx) => {
      timerRegistry.clearAll();
      clearCaches();
      if (ctx?.hasUI === false) {
        headlessTimerRegistries.add(timerRegistry);
      } else {
        headlessTimerRegistries.delete(timerRegistry);
      }
    });
    onSessionClose(pi as Pick<ExtensionAPI, "on">, () => {
      timerRegistry.clearAll();
      clearCaches();
      headlessTimerRegistries.delete(timerRegistry);
    });
    pi.on("session_tree", () => {
      timerRegistry.clearAll();
    });
    pi.on("agent_end", () => {
      timerRegistry.clearAll();
    });
    pi.on("tool_execution_end", (event) => {
      if (event?.toolCallId) timerRegistry.clearToolCall(event.toolCallId);
    });
    pi.on("tool_result", (event) => {
      if (event?.toolName === "shell" && event?.toolCallId) {
        timerRegistry.clearToolCall(event.toolCallId);
      }
    });
    pi.on("ui_prompt_end", (event) => {
      if (event?.kind === "custom") {
        for (const registry of headlessTimerRegistries) {
          registry.clearAll();
        }
      }
    });
  }

  const tool = {
    name: "shell",
    label: "shell",
    description: loadBashDescription(),
    promptSnippet: loadBashPromptSnippet(),
    parameters: shellSchema,
    renderCall(args: any, theme: any, context: any) {
      const state = context.state ?? {};
      if (context.executionStarted && state.startedAt === undefined) {
        state.startedAt = Date.now();
        state.endedAt = undefined;
      }
      return renderStreamingCallText(formatBashCall(args, theme, context?.cwd) + (state.jobMarker ?? ""), theme, context);
    },
    renderResult(result: any, renderOptions: any, theme: any, context: any) {
      const job = readJobStart(result?.details);
      const marker = job?.kind === "shell" ? `  ⟳ jb_${shortId(job.id)}`
        : job?.kind === "detached" && job.pid !== undefined ? `  ⧉ PID ${job.pid}` : undefined;
      if (marker && context?.state && context.state.jobMarker !== marker) {
        context.state.jobMarker = marker;
        // Pi renders the call first; redraw after the current result render completes.
        queueMicrotask(() => context.invalidate?.());
      }
      const built = buildBashRenderText(
        result,
        renderOptions,
        theme,
        context,
        options.getCollapsedResultLines,
        options.getCollapsedResultMaxChars,
        timerRegistry,
      );
      const configuredCollapsedLines = options.getCollapsedResultLines?.(context?.cwd ?? process.cwd(), "shell");
      if (configuredCollapsedLines === undefined && built.maxCollapsedChars === undefined && options.createBuiltInBashToolDefinition) {
        const definition = getBuiltInRenderDefinition(built.cwd);
        if (definition.renderResult) {
          const builtInContext = {
            ...context,
            state: built.state,
            invalidate: context?.invalidate ?? (() => undefined),
          };
          try {
            return definition.renderResult(result, renderOptions, theme, builtInContext);
          } catch {
            // Fall back when an injected test renderer cannot run.
          }
        }
      }

      return built.text;
    },
    async execute(toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx: any = {}) {
      let timeoutSeconds: number | undefined;
      const errorResult = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
      try {
        if (params.background && params.detach) return errorResult("background and detach are mutually exclusive.");
        if (params.detach && params.timeout_seconds !== undefined) return errorResult("timeout_seconds does not apply to detach: a detached process has no time limit.");
        if (params.background && isNestedCall(toolCallId)) return errorResult("background is not available in nested tool calls such as code mode.");
        if (params.background) {
          const reason = missingJobReceiptBinding(pi, ctx);
          if (reason) return errorResult(reason);
        }
        timeoutSeconds = parseTimeoutSeconds(params.timeout_seconds, "timeout_seconds", params.background ? BACKGROUND_TIMEOUT_SECONDS : SHELL_TIMEOUT_SECONDS);
        const { cwd } = resolveToolWorkdir(params.workdir, ctx.cwd ?? process.cwd());
        if (params.background || params.detach) {
          if (signal?.aborted) return errorResult("Command aborted");
          const ownerSessionId = ctx.sessionManager.getSessionId();
          const jobOptions = {
            command: params.command, signal,
            cwd, ownerSessionId, rootSessionId: readRootSessionId(ctx) || ownerSessionId,
            shellPath: shellOptions?.shellPath, env: sessionShellEnv(ctx),
            spawnCommand: ((command, cwd, options) => spawnShellCommand(
              shellOptions?.commandPrefix ? `${shellOptions.commandPrefix}\n${command}` : command, cwd, options,
            )) satisfies typeof spawnShellCommand,
          };
          const result = params.detach ? await startDetachedShell(jobOptions) : await startBackgroundShell({ ...jobOptions, timeoutSeconds });
          if (!result.details && result.isError) return errorResult(result.content);
          return { content: [{ type: "text" as const, text: result.content }], details: result.details };
        }
        const builtInTool = getBuiltInExecutionTool(cwd);
        // pi 0.82+ injects PI_* session env from ctx.sessionManager; unit/partial
        // contexts without a session must omit ctx so spawn does not throw.
        const bashCtx = ctx?.sessionManager
          ? Object.defineProperties({}, {
              ...Object.getOwnPropertyDescriptors(ctx),
              cwd: { configurable: true, enumerable: true, value: cwd },
            })
          : undefined;
        return await builtInTool.execute(
          toolCallId,
          {
            command: params.command,
            timeout: timeoutSeconds,
          },
          signal,
          onUpdate,
          bashCtx,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = !params.background && !params.detach && timeoutSeconds !== undefined && message.endsWith(`Command timed out after ${timeoutSeconds} seconds`)
          ? "\n\nTermination was requested. Exit of the entire process tree was not verified."
          : "";
        return errorResult(`Error: ${message}${status}`);
      } finally {
        timerRegistry.clearToolCall(toolCallId);
      }
    },
  };
  const markedTool = withPiBaseErrorMarker(tool);
  pi.registerTool(markedTool as any);
  return markedTool;
}
