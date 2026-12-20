import { basename } from "node:path";
import { DEFAULT_MAX_BYTES, formatSize, type BashToolOptions } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  ERROR_RESULT_PREVIEW_LINES,
  ERROR_RESULT_PREVIEW_MAX_CHARS,
  resolveCollapsedResultLines,
  resolveCollapsedResultMaxChars,
  shortenHomePath,
  styleAccent,
  styleMuted,
  styleOutput,
  styleToolTitle,
  styleWarning,
  withLeadingResultNewline,
} from "./render.js";
import { describeToolWorkdirForDisplay, resolveToCwd } from "./path-utils.js";
import { loadToolDescription, loadToolPromptSnippet } from "./tool-prompt.js";

export type BashExecutionTool = { execute: (toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx?: any) => Promise<any> };
export type BashRenderDefinition = { renderResult?: (result: any, options: any, theme: any, context: any) => any };
export type BashFactory = (cwd: string) => BashExecutionTool;
export type BashDefinitionFactory = (cwd: string) => BashRenderDefinition;

export function formatBashCall(args: any, theme: any, cwd?: string): string {
  const rawCommand = args?.command;
  const command = typeof rawCommand === "string" ? rawCommand : "<missing-command>";
  const { rawWorkdir, usedDefault } = describeToolWorkdirForDisplay(args?.workdir, cwd);
  const workdir = usedDefault ? "" : `${styleMuted(theme, " in ")}${styleAccent(theme, shortenHomePath(rawWorkdir))}`;
  const timeoutSeconds = args?.timeout_seconds;
  const timeoutSuffix = timeoutSeconds ? styleMuted(theme, ` (timeout ${timeoutSeconds}s)`) : "";
  const modeSuffix = args?.background === true && args?.detach !== true
    ? styleMuted(theme, " ⟳")
    : args?.detach === true && args?.background !== true
      ? styleMuted(theme, " ⧉")
      : "";
  return `${styleToolTitle(theme, `$ ${command}`)}${timeoutSuffix}${workdir}${modeSuffix}`;
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function extractBashText(result: any): string {
  if (!Array.isArray(result?.content)) return "";
  return result.content
    .filter((item: any) => item?.type === "text")
    .map((item: any) => String(item.text ?? ""))
    .join("\n\n");
}

function formatFullOutputStatus(details: any): string | undefined {
  if (details?.fullOutputPath) return `Full output: ${details.fullOutputPath}`;
  if (details?.fullOutputError) return `Could not save the full output: ${details.fullOutputError}`;
  return undefined;
}

function stripStructuredTruncationFooter(output: string, result: any, options: any): string {
  if (options?.isPartial || !result?.details?.truncation?.truncated) return output;
  const fullOutputStatus = formatFullOutputStatus(result.details);
  if (!fullOutputStatus) return output;

  // A non-zero exit appends its own status after the host's truncation footer.
  const exitStatus = output.match(/\n\nCommand exited with code -?\d+$/)?.[0] ?? "";
  const body = exitStatus ? output.slice(0, -exitStatus.length) : output;
  const footerStart = body.lastIndexOf("\n\n[Showing ");
  if (footerStart !== -1 && body.endsWith(`. ${fullOutputStatus}]`)) {
    return body.slice(0, footerStart).trimEnd() + exitStatus;
  }
  return output;
}

export function formatBashWarnings(result: any): string[] {
  const truncation = result?.details?.truncation;
  const fullOutputStatus = formatFullOutputStatus(result?.details);
  const warnings: string[] = [];
  if (fullOutputStatus) warnings.push(fullOutputStatus);
  if (truncation?.truncated) {
    if (truncation.truncatedBy === "lines") {
      warnings.push(`Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`);
    } else {
      warnings.push(`Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`);
    }
  }
  return warnings;
}

function formatBashResultText(result: any, options: any, theme: any, context: any, collapsedLines: number, maxCollapsedChars: number | undefined): string {
  const state = context?.state ?? {};
  let output = extractBashText(result).trim();
  output = stripStructuredTruncationFooter(output, result, options);

  const outputLines = output ? output.split("\n") : [];
  const errorPreview = !options?.expanded && collapsedLines <= 0 && Boolean(context?.isError);
  const effectiveCollapsedLines = errorPreview ? ERROR_RESULT_PREVIEW_LINES : collapsedLines;
  const bodyLineBudget = errorPreview ? Math.max(0, effectiveCollapsedLines - 1) : effectiveCollapsedLines;
  const effectiveMaxCollapsedChars = errorPreview
    ? Math.min(maxCollapsedChars ?? ERROR_RESULT_PREVIEW_MAX_CHARS, ERROR_RESULT_PREVIEW_MAX_CHARS)
    : maxCollapsedChars;
  const collapsedOutput = options?.expanded
    ? output
    : bodyLineBudget === 0
      ? ""
      : outputLines.slice(-bodyLineBudget).join("\n");
  const wasCharTruncated = !options?.expanded
    && typeof effectiveMaxCollapsedChars === "number"
    && collapsedOutput.length > effectiveMaxCollapsedChars;
  const visibleOutput = wasCharTruncated ? `${collapsedOutput.slice(0, effectiveMaxCollapsedChars)}...` : collapsedOutput;
  const visibleLines = visibleOutput
    ? visibleOutput.split("\n").map((line) => styleOutput(theme, line))
    : [];
  const hiddenLineCount = !options?.expanded
    ? (bodyLineBudget === 0 ? outputLines.length : Math.max(0, outputLines.length - bodyLineBudget))
    : 0;
  const sections: string[] = [];

  if (!options?.expanded && (hiddenLineCount > 0 || wasCharTruncated)) {
    const details = [
      hiddenLineCount > 0 ? `${hiddenLineCount} earlier lines` : undefined,
      wasCharTruncated ? "output truncated" : undefined,
      "ctrl+o to expand",
    ].filter((part): part is string => Boolean(part));
    sections.push(styleMuted(theme, `... (${details.join(", ")})`));
  }
  if (visibleLines.length > 0) sections.push(...visibleLines);

  const warnings = formatBashWarnings(result);
  if (warnings.length > 0) {
    sections.push(styleWarning(theme, `[${warnings.join(". ")}]`));
  }

  if (state.startedAt !== undefined) {
    const label = options?.isPartial ? "Elapsed" : "Took";
    const endTime = state.endedAt ?? Date.now();
    sections.push(styleMuted(theme, `${label} ${formatDuration(endTime - state.startedAt)}`));
  }

  return sections.length > 0 ? sections.join("\n") : "";
}

function hostShellName(shellPath: string | undefined): string | undefined {
  if (!shellPath) return undefined;
  const name = basename(shellPath).toLowerCase();
  if (name === "bash" || name === "zsh") return name;
  return undefined;
}

export type RuntimePlatform = NodeJS.Platform | string;

export function describeShellFor(options: { platform: RuntimePlatform; shellPath: string | undefined }): string {
  const { platform, shellPath } = options;
  const shellName = hostShellName(shellPath);
  if (shellName) return shellName;
  if (platform === "win32") return "platform-default";
  return "/bin/bash or sh fallback";
}

function describeShell(): string {
  return describeShellFor({ platform: process.platform, shellPath: process.env.SHELL });
}

// loadToolDescription wraps each key as ${key}, so these must be bare names.
function bashPromptReplacements(): Record<string, string> {
  return { shell: describeShell() };
}

export function loadBashDescription(): string {
  return loadToolDescription("shell", bashPromptReplacements());
}

export function loadBashPromptSnippet(): string {
  return loadToolPromptSnippet("shell", bashPromptReplacements());
}

export function buildHostShellOptionsFor(options: { platform: RuntimePlatform; shellPath: string | undefined }): BashToolOptions | undefined {
  const { platform, shellPath } = options;
  if (platform === "win32") return undefined;
  const shellName = hostShellName(shellPath);
  if (!shellPath || !shellName) return undefined;

  const commandPrefix =
    shellName === "zsh"
      ? [
          '__pi_base_cwd="$PWD"',
          '[[ -f ~/.zshenv ]] && source ~/.zshenv >/dev/null 2>&1 || true',
          '[[ -f ~/.zprofile ]] && source ~/.zprofile >/dev/null 2>&1 || true',
          '[[ -f "${ZDOTDIR:-$HOME}/.zshrc" ]] && source "${ZDOTDIR:-$HOME}/.zshrc" >/dev/null 2>&1 || true',
          'cd "$__pi_base_cwd"',
        ].join("\n")
      : [
          '__pi_base_cwd="$PWD"',
          'if [[ -f ~/.bash_profile ]]; then source ~/.bash_profile >/dev/null 2>&1; elif [[ -f ~/.bash_login ]]; then source ~/.bash_login >/dev/null 2>&1; elif [[ -f ~/.profile ]]; then source ~/.profile >/dev/null 2>&1; fi',
          '[[ -f ~/.bashrc ]] && source ~/.bashrc >/dev/null 2>&1 || true',
          'cd "$__pi_base_cwd"',
        ].join("\n");

  return {
    shellPath,
    commandPrefix,
  };
}

export function buildHostShellOptions(): BashToolOptions | undefined {
  return buildHostShellOptionsFor({ platform: process.platform, shellPath: process.env.SHELL });
}

export class BashRenderText extends Text {
  private onDispose?: () => void;

  setOnDispose(callback: (() => void) | undefined): void {
    this.onDispose = callback;
  }

  dispose(): void {
    const callback = this.onDispose;
    this.onDispose = undefined;
    callback?.();
  }
}

interface ActiveBashRefreshEntry {
  state: Record<string, any>;
  toolCallId?: string;
  invalidate: () => void;
  interval: ReturnType<typeof setInterval>;
  component?: BashRenderText;
  disposed: boolean;
  dispose: () => void;
}

export interface BashRenderTimerRegistry {
  ensure(options: {
    state: Record<string, any>;
    toolCallId?: string;
    invalidate: () => void;
    component?: BashRenderText;
  }): void;
  clearState(state: Record<string, any> | undefined): void;
  clearToolCall(toolCallId: string | undefined): void;
  clearAll(): void;
}

export function createBashRenderTimerRegistry(): BashRenderTimerRegistry {
  const entries = new Set<ActiveBashRefreshEntry>();
  const byState = new Map<Record<string, any>, ActiveBashRefreshEntry>();
  const byToolCallId = new Map<string, ActiveBashRefreshEntry>();

  const clearForeignInterval = (state: Record<string, any>) => {
    if (!state.interval) return;
    clearInterval(state.interval);
    state.interval = undefined;
  };

  const disposeEntry = (entry: ActiveBashRefreshEntry | undefined) => {
    if (!entry || entry.disposed) return;
    entry.disposed = true;
    clearInterval(entry.interval);
    if (entry.state.interval === entry.interval) {
      entry.state.interval = undefined;
    }
    if (entry.state.dispose === entry.dispose) {
      entry.state.dispose = undefined;
    }
    entries.delete(entry);
    if (byState.get(entry.state) === entry) {
      byState.delete(entry.state);
    }
    if (entry.toolCallId !== undefined && byToolCallId.get(entry.toolCallId) === entry) {
      byToolCallId.delete(entry.toolCallId);
    }
    if (entry.component) {
      entry.component.setOnDispose(undefined);
      entry.component = undefined;
    }
    entry.invalidate = () => undefined;
  };

  const attachComponent = (entry: ActiveBashRefreshEntry, component: BashRenderText | undefined) => {
    if (entry.component === component) return;
    entry.component?.setOnDispose(undefined);
    entry.component = component;
    component?.setOnDispose(entry.dispose);
  };

  return {
    ensure({ state, toolCallId, invalidate, component }) {
      const existing = byState.get(state);
      if (existing && !existing.disposed && state.interval === existing.interval) {
        if (toolCallId !== undefined && existing.toolCallId !== toolCallId) {
          if (existing.toolCallId !== undefined && byToolCallId.get(existing.toolCallId) === existing) {
            byToolCallId.delete(existing.toolCallId);
          }
          const displaced = byToolCallId.get(toolCallId);
          if (displaced && displaced !== existing) disposeEntry(displaced);
          existing.toolCallId = toolCallId;
          byToolCallId.set(toolCallId, existing);
        }
        existing.invalidate = invalidate;
        attachComponent(existing, component);
        return;
      }

      disposeEntry(existing);
      if (toolCallId !== undefined) {
        disposeEntry(byToolCallId.get(toolCallId));
      }
      clearForeignInterval(state);

      const entry: ActiveBashRefreshEntry = {
        state,
        toolCallId,
        invalidate,
        interval: undefined as unknown as ReturnType<typeof setInterval>,
        component: undefined,
        disposed: false,
        dispose: () => disposeEntry(entry),
      };
      const interval = setInterval(() => {
        if (entry.disposed || entry.state.endedAt !== undefined || entry.state.interval !== interval) {
          disposeEntry(entry);
          return;
        }
        try {
          entry.invalidate();
        } catch {
          disposeEntry(entry);
        }
      }, 1000);
      interval.unref?.();

      entry.interval = interval;
      state.interval = interval;
      state.dispose = entry.dispose;
      entries.add(entry);
      byState.set(state, entry);
      if (toolCallId !== undefined) {
        byToolCallId.set(toolCallId, entry);
      }
      attachComponent(entry, component);
    },
    clearState(state) {
      if (!state) return;
      disposeEntry(byState.get(state));
      clearForeignInterval(state);
    },
    clearToolCall(toolCallId) {
      if (!toolCallId) return;
      disposeEntry(byToolCallId.get(toolCallId));
    },
    clearAll() {
      for (const entry of [...entries]) {
        disposeEntry(entry);
      }
    },
  };
}

const defaultBashRenderTimerRegistry = createBashRenderTimerRegistry();

export function buildBashRenderText(
  result: any,
  renderOptions: any,
  theme: any,
  context: any,
  collapsedLinesResolver?: (cwd: string, toolName: string) => number | undefined,
  maxCharsResolver?: (cwd: string, toolName: string) => number | undefined,
  timerRegistry: BashRenderTimerRegistry = defaultBashRenderTimerRegistry,
): { text: Text; collapsedLines: number; maxCollapsedChars: number | undefined; cwd: string; state: any } {
  const state = context?.state ?? {};
  const toolCallId = typeof context?.toolCallId === "string" && context.toolCallId.length > 0
    ? context.toolCallId
    : undefined;
  const text = context?.lastComponent instanceof Text ? context.lastComponent : new BashRenderText("", 0, 0);

  if (!renderOptions?.isPartial || context?.isError) {
    state.endedAt ??= Date.now();
    timerRegistry.clearState(state);
    if (toolCallId) timerRegistry.clearToolCall(toolCallId);
  } else if (state.startedAt !== undefined && typeof context?.invalidate === "function") {
    timerRegistry.ensure({
      state,
      toolCallId,
      invalidate: context.invalidate,
      component: text instanceof BashRenderText ? text : undefined,
    });
  }

  const cwd = resolveToCwd(String(context?.args?.workdir ?? "."), context?.cwd ?? process.cwd());
  const collapsedLines = resolveCollapsedResultLines("shell", undefined, context, collapsedLinesResolver) ?? 20;
  const maxCollapsedChars = resolveCollapsedResultMaxChars("shell", undefined, context, maxCharsResolver);
  text.setText(withLeadingResultNewline(formatBashResultText(result, renderOptions, theme, { ...context, state }, collapsedLines, maxCollapsedChars)));
  return { text, collapsedLines, maxCollapsedChars, cwd, state };
}
