import { createBashTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGracefulBashOperations, spawnShellCommand } from "./bash-operations.js";
import { renderStreamingCallText, renderRawResult } from "./render.js";
import { shellSchema } from "./schemas/shell.js";
import {
  buildBashRenderText,
  buildHostShellOptions,
  formatBashCall,
  loadBashDescription,
  loadBashPromptSnippet,
  type BashDefinitionFactory,
  type BashFactory,
} from "./bash-renderer-core.js";
import { resolveToolWorkdir } from "./path-utils.js";
import { BACKGROUND_TIMEOUT_SECONDS, parseTimeoutSeconds, SHELL_TIMEOUT_SECONDS } from "./timeout.js";
import { withPiBaseErrorMarker } from "./tool-error-marker.js";
import { getShellEnv } from "./internal/pi-coding-agent-utils.js";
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

export function registerBashRendererTool(
  pi: Pick<ExtensionAPI, "registerTool">,
  options: { createBuiltInBashTool?: BashFactory; createBuiltInBashToolDefinition?: BashDefinitionFactory; getCollapsedResultLines?: any; getCollapsedResultMaxChars?: any } = {},
) {
  const shellOptions = buildHostShellOptions();
  const builtins = new Map<string, { tool: ReturnType<BashFactory>; definition: ReturnType<BashDefinitionFactory> }>();
  const getBuiltIn = (cwd: string) => {
    let entry = builtins.get(cwd);
    if (!entry) {
      entry = {
        tool: options.createBuiltInBashTool
          ? options.createBuiltInBashTool(cwd)
          : createBashTool(cwd, {
              ...shellOptions,
              operations: createGracefulBashOperations({ shellPath: shellOptions?.shellPath, maxPostExitWaitMs: 1_000 }),
            }),
        definition: options.createBuiltInBashToolDefinition ? options.createBuiltInBashToolDefinition(cwd) : {},
      };
      builtins.set(cwd, entry);
    }
    return entry;
  };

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
      const built = buildBashRenderText(result, renderOptions, theme, context, options.getCollapsedResultLines, options.getCollapsedResultMaxChars);
      const builtIn = getBuiltIn(built.cwd);
      const configuredCollapsedLines = options.getCollapsedResultLines?.(context?.cwd ?? process.cwd(), "shell");
      if (configuredCollapsedLines === undefined && built.maxCollapsedChars === undefined && options.createBuiltInBashToolDefinition && builtIn.definition.renderResult) {
        const builtInContext = {
          ...context,
          state: built.state,
          invalidate: context?.invalidate ?? (() => undefined),
        };
        try {
          return builtIn.definition.renderResult(result, renderOptions, theme, builtInContext);
        } catch {
          // Fall back when an injected test renderer cannot run.
        }
      }

      try {
        return built.text;
      } catch {
        return renderRawResult(result, { ...renderOptions, collapsedLines: built.collapsedLines, maxCollapsedChars: built.maxCollapsedChars }, theme, context);
      }
    },
    async execute(toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx: any = {}) {
      let timeoutSeconds: number | undefined;
      const errorResult = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
      try {
        if (params.background && params.detach) return errorResult("Use either background or detach, not both.");
        if (params.detach && params.timeout_seconds !== undefined) return errorResult("timeout_seconds does not apply to detach: a detached process has no time limit.");
        if (params.background && isNestedCall(toolCallId)) return errorResult("background is not available in nested tool calls such as code mode. Run the command in the foreground, or call shell directly.");
        try {
          timeoutSeconds = parseTimeoutSeconds(params.timeout_seconds, "timeout_seconds", params.background ? BACKGROUND_TIMEOUT_SECONDS : SHELL_TIMEOUT_SECONDS);
        } catch (error) {
          if (error instanceof Error && error.message === "timeout_seconds must be a positive number.") {
            return errorResult("timeout_seconds must be a positive number. To keep a server or watcher running, use detach: true instead.");
          }
          throw error;
        }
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
        const builtIn = getBuiltIn(cwd);
        // pi 0.82+ injects PI_* session env from ctx.sessionManager; unit/partial
        // contexts without a session must omit ctx so spawn does not throw.
        const bashCtx = ctx?.sessionManager
          ? Object.defineProperties({}, {
              ...Object.getOwnPropertyDescriptors(ctx),
              cwd: { configurable: true, enumerable: true, value: cwd },
            })
          : undefined;
        return await builtIn.tool.execute(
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
        const message = (error as Error).message;
        const hint = !params.background && !params.detach && timeoutSeconds !== undefined && message.endsWith(`Command timed out after ${timeoutSeconds} seconds`)
          ? `\n\nThe command was killed after reaching timeout_seconds (${timeoutSeconds}). If it needs longer, rerun it with a larger timeout_seconds, or with background: true.`
          : "";
        return errorResult(`Error: ${message}${hint}`);
      }
    },
  };
  const markedTool = withPiBaseErrorMarker(tool);
  pi.registerTool(markedTool as any);
  return markedTool;
}
