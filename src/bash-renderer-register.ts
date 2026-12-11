import { createBashTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createGracefulBashOperations } from "./bash-operations.js";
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
import { parseTimeoutSeconds } from "./timeout.js";
import { withPiBaseErrorMarker } from "./tool-error-marker.js";

const BASH_DEFAULT_TIMEOUT_SECONDS = 120;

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
      return renderStreamingCallText(formatBashCall(args, theme, context?.cwd), theme, context);
    },
    renderResult(result: any, renderOptions: any, theme: any, context: any) {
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
      try {
        const { cwd } = resolveToolWorkdir(params.workdir, ctx.cwd ?? process.cwd());
        const builtIn = getBuiltIn(cwd);
        const timeoutSeconds = parseTimeoutSeconds(params.timeout_seconds, "timeout_seconds", BASH_DEFAULT_TIMEOUT_SECONDS);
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
        return { content: [{ type: "text" as const, text: `Error: ${(error as Error).message}` }], isError: true };
      }
    },
  };
  const markedTool = withPiBaseErrorMarker(tool);
  pi.registerTool(markedTool as any);
  return markedTool;
}
