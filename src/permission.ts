import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { analyzeBashSurfaceCommand, buildBashSurfaceCandidates } from "./bash-command-analyzer.js";
import { dirname, relative } from "node:path";
import { type LoadedPiBaseSettings, type PermissionAction, type PermissionConfig, type PermissionRuleEntry } from "./config.js";
import { describeToolWorkdirForDisplay, expandHomePath, normalizeSlashes, resolveLspToolPath, resolveToolPath, resolveToolWorkdir } from "./path-utils.js";
import { LSP_TOOL_NAMES } from "./schemas/lsp.js";
import { PI_BASE_PERMISSION_STATUS_KEY } from "./yolo-footer.js";
import { loadRuntimePiBaseSettings, toggleRuntimeYolo } from "./runtime-settings.js";
import { BACKGROUND_TIMEOUT_SECONDS, parseTimeoutSeconds, SHELL_TIMEOUT_SECONDS } from "./timeout.js";
import { askSubagentPermissionHost } from "./subagent/permission-host.js";

const STATUS_KEY = PI_BASE_PERMISSION_STATUS_KEY;
const ALLOW_LABEL = "Yes";
const DENY_LABEL = "No";
const PERMISSION_PROMPT_MAX_CHARS = 80;

interface TargetDescriptor {
  candidates: string[];
  // Paths preserve spaces and follow platform case rules. Commands are trimmed and case-sensitive.
  pathPlatform?: NodeJS.Platform;
}

function escapeRegexCharacter(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function wildcardToRegExp(pattern: string, caseSensitive: boolean): RegExp {
  let body = "";
  for (const char of pattern) {
    if (char === "*") {
      body += ".*";
      continue;
    }
    if (char === "?") {
      body += ".";
      continue;
    }
    body += escapeRegexCharacter(char);
  }
  // File names and command arguments can include line breaks. '*' must still match them.
  return new RegExp(`^${body}$`, caseSensitive ? "s" : "is");
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const normalized = normalizeSlashes(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}


function normalizeRelativePath(value: string): string {
  const normalized = normalizeSlashes(value);
  return normalized === "" ? "." : normalized;
}

function projectRootFromSettingsPath(settingsPath: string): string {
  return dirname(dirname(settingsPath));
}

function buildPathTargetDescriptor(
  { rawPath, absolutePath }: ReturnType<typeof resolveToolPath>,
  cwd: string,
  loaded: LoadedPiBaseSettings,
  platform: NodeJS.Platform,
): TargetDescriptor {
  const normalizedAbsolutePath = normalizeSlashes(absolutePath);
  const relativeToCwd = normalizeRelativePath(relative(cwd, absolutePath));
  const projectRoot = projectRootFromSettingsPath(loaded.projectPath);
  const relativeToProject = normalizeRelativePath(relative(projectRoot, absolutePath));
  const inProjectRoot = relativeToProject !== ".." && !relativeToProject.startsWith("../");
  return {
    candidates: uniqueStrings([
      rawPath,
      relativeToCwd,
      inProjectRoot ? relativeToProject : undefined,
      normalizedAbsolutePath,
    ]),
    pathPlatform: platform,
  };
}


function buildCommandTargetDescriptor(commandValue: string): TargetDescriptor {
  const command = commandValue.trim() || "<missing-command>";
  return { candidates: [command] };
}

function buildGenericTargetDescriptor(_toolName: string): TargetDescriptor {
  return { candidates: ["*"] };
}

function describeTarget(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  loaded: LoadedPiBaseSettings,
  platform: NodeJS.Platform,
): TargetDescriptor {
  if (typeof input.path === "string" && input.path.length > 0) {
    // Argument validation belongs to the tool. Permission falls back to the session cwd when
    // workdir is malformed instead of throwing.
    let targetCwd: string;
    try {
      targetCwd = resolveToolWorkdir(input.workdir, cwd).cwd;
    } catch {
      targetCwd = cwd;
    }
    const resolvePath = LSP_TOOL_NAMES.some((name) => name === toolName) ? resolveLspToolPath : resolveToolPath;
    let target: ReturnType<typeof resolveToolPath>;
    try {
      target = resolvePath(input.path, targetCwd);
    } catch {
      // A malformed file URL will be rejected by the LSP tool itself.
      return buildGenericTargetDescriptor(toolName);
    }
    return buildPathTargetDescriptor(target, targetCwd, loaded, platform);
  }
  if (typeof input.command === "string") {
    return buildCommandTargetDescriptor(input.command);
  }
  return buildGenericTargetDescriptor(toolName);
}

function evaluateRules(target: TargetDescriptor, ...rulesets: Array<PermissionRuleEntry[] | undefined>): PermissionAction {
  const normalize = (value: string) => normalizeSlashes(target.pathPlatform ? value : value.trim());
  let action: PermissionAction = "allow";
  for (const ruleset of rulesets) {
    if (!ruleset) continue;
    for (const rule of ruleset) {
      const matcher = wildcardToRegExp(normalize(expandHomePath(rule.pattern)), target.pathPlatform !== "win32");
      if (target.candidates.some((candidate) => matcher.test(normalize(candidate)))) {
        action = rule.action;
      }
    }
  }
  return action;
}

function evaluateBashRules(command: string, ...rulesets: Array<PermissionRuleEntry[] | undefined>): PermissionAction {
  const analysis = analyzeBashSurfaceCommand(command);
  if (analysis.kind === "unsupported") {
    const staticAction = evaluateRules(buildCommandTargetDescriptor(command), ...rulesets);
    return staticAction === "deny" ? "deny" : "ask";
  }
  if (analysis.segments.length === 0) return evaluateRules(buildCommandTargetDescriptor(command), ...rulesets);

  let action: PermissionAction = "allow";
  for (const segment of analysis.segments) {
    const next = evaluateRules({ candidates: buildBashSurfaceCandidates(segment) }, ...rulesets);
    if (next === "deny") return "deny";
    if (next === "ask") action = "ask";
  }
  return action;
}

function getToolPermissionRules(permission: PermissionConfig, toolName: string): PermissionRuleEntry[] | undefined {
  return Object.prototype.hasOwnProperty.call(permission, toolName) ? permission[toolName] : undefined;
}

function updateYoloStatus(ctx: ExtensionContext, enabled: boolean): void {
  if (!ctx.hasUI) return;
  ctx.ui.setStatus(STATUS_KEY, enabled ? ctx.ui.theme.fg("warning", "YOLO") : undefined);
}

function stringifyPromptArguments(input: unknown): string {
  try {
    const serialized = JSON.stringify(input, (_key, value) => {
      if (typeof value === "bigint") return `${value.toString()}n`;
      if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
      return value;
    });
    if (serialized !== undefined) return serialized;
  } catch {
    // Fall through to a compact fallback for unusual tool input objects.
  }
  return String(input);
}

function toSingleLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
}

export function truncatePermissionLine(value: string, maxChars = PERMISSION_PROMPT_MAX_CHARS): string {
  const singleLine = toSingleLine(value);
  if (singleLine.length <= maxChars) return singleLine;
  const sliceLength = Math.max(0, maxChars - 3);
  return `${singleLine.slice(0, sliceLength)}...`;
}

function getPromptWorkdirSuffix(input: unknown, cwd: string): string {
  let workdir: unknown = input && typeof input === "object" ? (input as Record<string, unknown>).workdir : undefined;
  const { rawWorkdir, usedDefault } = describeToolWorkdirForDisplay(workdir, cwd);
  return usedDefault ? "" : ` in ${rawWorkdir}`;
}

function summarizePromptInput(input: unknown): string {
  if (!input || typeof input !== "object") return stringifyPromptArguments(input);
  const record = input as Record<string, unknown>;
  if (typeof record.command === "string") return record.command;
  if (typeof record.path === "string") return record.path;

  const summaryEntries = Object.entries(record).filter(([key]) => ![
    "workdir",
    "content",
    "old_string",
    "new_string",
    "edits",
  ].includes(key));
  return summaryEntries.length > 0 ? stringifyPromptArguments(Object.fromEntries(summaryEntries)) : "";
}

function shellMode(input: Record<string, unknown>): string {
  if (input.detach) return "detach no timeout";
  const mode = input.background ? "background" : "foreground";
  try {
    // Match shell execution defaults; leave invalid argument handling to the tool.
    const seconds = parseTimeoutSeconds(input.timeout_seconds, "timeout_seconds", input.background ? BACKGROUND_TIMEOUT_SECONDS : SHELL_TIMEOUT_SECONDS);
    return `${mode} ${seconds}s`;
  } catch {
    return `${mode} invalid timeout`;
  }
}

function buildPrompt(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): string {
  const summary = summarizePromptInput(input);
  const detail = summary ? ` ${summary}` : "";
  const mode = toolName === "shell" ? ` [${shellMode(input)}]` : "";
  return truncatePermissionLine(`Permission request: ${toolName}${mode}${detail}${getPromptWorkdirSuffix(input, cwd)}`);
}

function formatSettingsPaths(loaded: LoadedPiBaseSettings): string {
  return `Permission settings paths: ${loaded.projectPath}, ${loaded.globalPath}.`;
}

function buildDeniedReason(toolName: string, loaded: LoadedPiBaseSettings): string {
  return `Permission denied for ${toolName} by policy. ${formatSettingsPaths(loaded)}`;
}

function buildAskWithoutUiReason(toolName: string, loaded: LoadedPiBaseSettings): string {
  return `Permission approval is required for ${toolName}, but no interactive UI is available. ${formatSettingsPaths(loaded)}`;
}

function buildRejectedReason(toolName: string): string {
  return `Permission denied by user for ${toolName}.`;
}

export async function selectPermissionChoice(
  ctx: ExtensionContext,
  title: string,
  options: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) throw new Error("Operation aborted");
  try {
    // Pi before 1.6.1 still receives the cancellation signal and ignores blockedKind.
    const dialogOptions = { signal, blockedKind: "permission" } as const;
    const choice = await ctx.ui.select(title, options, dialogOptions);
    if (signal?.aborted) throw new Error("Operation aborted");
    return choice;
  } catch (error) {
    if (signal?.aborted) throw new Error("Operation aborted");
    throw error;
  }
}

export function registerPermissionGuard(
  pi: Pick<ExtensionAPI, "on" | "registerCommand">,
  options: {
    loadSettings?: (cwd: string) => LoadedPiBaseSettings;
    toggleYolo?: (cwd: string) => boolean;
    /** Must match mutation call renderers so yolo bypass and compact previews use one runtime state. */
    isYoloEnabled?: (cwd: string) => boolean;
    onPermissionAsked?: (input: { ctx: ExtensionContext }) => Promise<void>;
    onPermissionRejected?: (input: { ctx: ExtensionContext }) => void;
    /** Resolve the delegating agent/depth/root-session of a headless subagent session, for the relayed prompt label. */
    resolveSubagentInfo?: (ctx: ExtensionContext) => { agentType: string; depth: number; rootSessionId: string; originSessionId?: string; originTurn?: number } | undefined;
    /** Overrides the runtime platform for deterministic path-matching tests. */
    platform?: NodeJS.Platform;
  } = {},
): void {
  const loadSettings = options.loadSettings ?? loadRuntimePiBaseSettings;
  const toggleYolo = options.toggleYolo ?? toggleRuntimeYolo;
  const isYoloEnabled = options.isYoloEnabled ?? ((cwd: string) => loadSettings(cwd).settings.yolo === true);
  const onPermissionAsked = options.onPermissionAsked;
  const onPermissionRejected = options.onPermissionRejected;
  const resolveSubagentInfo = options.resolveSubagentInfo;
  const platform = options.platform ?? process.platform;

  pi.registerCommand("yolo", {
    description: "Toggle yolo mode (bypass permission checks)",
    handler: async (args: string, ctx) => {
      if (args.trim().length > 0) {
        if (ctx.hasUI) ctx.ui.notify("Usage: /yolo", "warning");
        return;
      }
      const enabled = toggleYolo(ctx.cwd);
      updateYoloStatus(ctx, enabled);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    updateYoloStatus(ctx, isYoloEnabled(ctx.cwd));
  });

  pi.on("tool_call", async (event, ctx) => {
    const signal = ctx.signal;
    const loaded = loadSettings(ctx.cwd);
    const yoloEnabled = isYoloEnabled(ctx.cwd);
    updateYoloStatus(ctx, yoloEnabled);
    if (yoloEnabled) return undefined;

    const permission = loaded.settings.permission;
    if (!permission) return undefined;

    const target = describeTarget(event.toolName, event.input, ctx.cwd, loaded, platform);
    const globalRules = getToolPermissionRules(permission, "*");
    const toolRules = getToolPermissionRules(permission, event.toolName);
    const action = event.toolName === "shell" && typeof event.input.command === "string"
      ? evaluateBashRules(event.input.command, globalRules, toolRules)
      : evaluateRules(target, globalRules, toolRules);

    if (action === "allow") return undefined;
    if (action === "deny") {
      return { block: true, reason: buildDeniedReason(event.toolName, loaded) };
    }
    if (signal?.aborted) throw new Error("Operation aborted");
    if (!ctx.hasUI) {
      // Only genuine subagent sessions (identified by resolveSubagentInfo) relay to the root
      // UI-host; any other headless session (e.g. print/CI top-level) blocks as before.
      const info = resolveSubagentInfo?.(ctx);
      if (info) {
        const decision = await askSubagentPermissionHost({
          agentType: info.agentType,
          depth: info.depth,
          rootSessionId: info.rootSessionId,
          originSessionId: info.originSessionId,
          originTurn: info.originTurn,
          prompt: buildPrompt(event.toolName, event.input, ctx.cwd),
          signal,
        });
        if (signal?.aborted) throw new Error("Operation aborted");
        if (decision !== null) {
          if (decision) return undefined;
          onPermissionRejected?.({ ctx });
          return { block: true, reason: buildRejectedReason(event.toolName) };
        }
      }
      return { block: true, reason: buildAskWithoutUiReason(event.toolName, loaded) };
    }

    await onPermissionAsked?.({ ctx });
    const choice = await selectPermissionChoice(
      ctx,
      buildPrompt(event.toolName, event.input, ctx.cwd),
      [ALLOW_LABEL, DENY_LABEL],
      signal,
    );
    if (signal?.aborted) throw new Error("Operation aborted");
    if (choice === ALLOW_LABEL) return undefined;
    onPermissionRejected?.({ ctx });
    return { block: true, reason: buildRejectedReason(event.toolName) };
  });
}
