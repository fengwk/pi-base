import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstat, realpath } from "node:fs/promises";
import { sep as nativePathSep } from "node:path";
import { analyzeBashSurfaceCommand, buildBashSurfaceCandidates } from "./bash-command-analyzer.js";
import { type LoadedPiBaseSettings, type PermissionAction, type PermissionConfig, type PermissionRuleEntry } from "./config.js";
import {
  describeToolWorkdirForDisplay,
  expandHomePath,
  normalizeSlashes,
  pathApiForPlatform,
  relativePathWithinRoot,
  resolveLspToolPath,
  resolveToolPath,
  resolveToolWorkdir,
} from "./path-utils.js";
import { isSessionDisposed } from "./pi-session.js";
import { LSP_TOOL_NAMES } from "./schemas/lsp.js";
import { PI_BASE_PERMISSION_STATUS_KEY } from "./yolo-footer.js";
import { loadRuntimePiBaseSettings, toggleRuntimeYolo } from "./runtime-settings.js";
import { BACKGROUND_TIMEOUT_SECONDS, parseTimeoutSeconds, SHELL_TIMEOUT_SECONDS } from "./timeout.js";
import { askSubagentPermissionHost } from "./subagent/permission-host.js";

const STATUS_KEY = PI_BASE_PERMISSION_STATUS_KEY;
const ALLOW_LABEL = "Yes";
const DENY_LABEL = "No";
const PERMISSION_PROMPT_MAX_CHARS = 80;

export interface PermissionPathFs {
  realpath: (path: string) => Promise<string>;
  lstat: (path: string) => Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>;
}

const DEFAULT_PATH_FS: PermissionPathFs = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
};

interface TargetDescriptor {
  /** Trusted canonical target spellings for non-path targets (and canonical restrictive candidates for paths). */
  allowCandidates: string[];
  /** Canonical path relative to the trusted root (set only when a resolved path target is inside root). */
  allowRelativeCandidate?: string;
  /** Canonical absolute path for a resolved path target. */
  allowAbsoluteCandidate?: string;
  /** Additional legacy/untrusted aliases that may only match restrictive (`ask`/`deny`) rules. */
  restrictiveAliases?: string[];
  /** True when the real filesystem target could not be reliably determined. */
  indeterminate?: boolean;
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

function uniquePathStrings(values: Array<string | undefined>): string[] {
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

function getErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function isWindowsDriveOrUncPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value) || /^\/\/[^/]/.test(value);
}

function resolvePathSyntaxPlatform(platform: NodeJS.Platform, cwd: string, hasCustomFs: boolean): NodeJS.Platform {
  if (platform !== "win32") return platform;
  if (nativePathSep === "\\" || hasCustomFs || isWindowsDriveOrUncPath(cwd)) return "win32";
  return "linux";
}

function resolveTrustedRoot(cwd: string, loaded: LoadedPiBaseSettings, syntaxPlatform: NodeJS.Platform): string {
  const pathApi = pathApiForPlatform(syntaxPlatform);
  if (loaded.projectPath) {
    return pathApi.resolve(pathApi.dirname(pathApi.dirname(loaded.projectPath)));
  }
  return pathApi.resolve(cwd);
}

type CanonicalPathResolution =
  | { ok: true; canonicalPath: string }
  | { ok: false };

async function resolveCanonicalPath(
  absolutePath: string,
  syntaxPlatform: NodeJS.Platform,
  fsOps: PermissionPathFs,
): Promise<CanonicalPathResolution> {
  const pathApi = pathApiForPlatform(syntaxPlatform);
  try {
    return { ok: true, canonicalPath: await fsOps.realpath(absolutePath) };
  } catch (error) {
    if (getErrorCode(error) !== "ENOENT") return { ok: false };
  }

  const remaining: string[] = [];
  let cursor = absolutePath;
  while (true) {
    let entryStat: { isSymbolicLink(): boolean; isDirectory(): boolean } | undefined;
    try {
      entryStat = await fsOps.lstat(cursor);
    } catch (error) {
      if (getErrorCode(error) !== "ENOENT") return { ok: false };
    }

    if (entryStat) {
      if (remaining.length === 0) {
        // The leaf exists according to lstat, yet realpath threw ENOENT -> broken symlink (or race).
        if (entryStat.isSymbolicLink()) return { ok: false };
        try {
          return { ok: true, canonicalPath: await fsOps.realpath(absolutePath) };
        } catch {
          return { ok: false };
        }
      }

      let canonicalParent: string;
      try {
        canonicalParent = await fsOps.realpath(cursor);
      } catch {
        return { ok: false };
      }

      let parentStat: { isDirectory(): boolean };
      try {
        parentStat = await fsOps.lstat(canonicalParent);
      } catch {
        return { ok: false };
      }
      if (!parentStat.isDirectory()) return { ok: false };

      return {
        ok: true,
        canonicalPath: pathApi.join(canonicalParent, ...remaining.reverse()),
      };
    }

    const parent = pathApi.dirname(cursor);
    if (parent === cursor) return { ok: false };
    remaining.push(pathApi.basename(cursor));
    cursor = parent;
  }
}

function buildCommandTargetDescriptor(commandValue: string): TargetDescriptor {
  const command = commandValue.trim() || "<missing-command>";
  return { allowCandidates: [command] };
}

function buildGenericTargetDescriptor(_toolName: string): TargetDescriptor {
  return { allowCandidates: ["*"] };
}

async function describePathTarget(
  toolName: string,
  rawInputPath: string,
  rawWorkdir: unknown,
  cwd: string,
  loaded: LoadedPiBaseSettings,
  platform: NodeJS.Platform,
  syntaxPlatform: NodeJS.Platform,
  fsOps: PermissionPathFs,
): Promise<TargetDescriptor> {
  const pathApi = pathApiForPlatform(syntaxPlatform);
  const trustedRoot = resolveTrustedRoot(cwd, loaded, syntaxPlatform);
  let targetCwd: string;
  let malformedWorkdir = false;
  try {
    targetCwd = resolveToolWorkdir(rawWorkdir, cwd, syntaxPlatform).cwd;
  } catch {
    // Argument validation belongs to the tool. Keep session cwd aliases for explicit deny rules,
    // and treat the target as indeterminate so malformed workdir cannot auto-grant allow.
    malformedWorkdir = true;
    targetCwd = pathApi.resolve(cwd);
  }
  const resolvePath = LSP_TOOL_NAMES.some((name) => name === toolName) ? resolveLspToolPath : resolveToolPath;
  let target: { rawPath: string; absolutePath: string };
  try {
    target = resolvePath(rawInputPath, targetCwd, syntaxPlatform);
  } catch {
    // A malformed file URL will be rejected by the LSP tool itself; preserve the raw input for
    // explicit deny rules and avoid auto-allowing when restrictive rules apply.
    return {
      allowCandidates: [],
      restrictiveAliases: uniquePathStrings([rawInputPath]),
      indeterminate: true,
      pathPlatform: platform,
    };
  }

  const relativeToWorkdir = normalizeRelativePath(pathApi.relative(targetCwd, target.absolutePath));
  const lexicalRelativeToTrustedRoot = relativePathWithinRoot(trustedRoot, target.absolutePath, syntaxPlatform);
  const lexicalAliases = uniquePathStrings([
    target.rawPath,
    relativeToWorkdir,
    lexicalRelativeToTrustedRoot,
    target.absolutePath,
  ]);

  if (malformedWorkdir) {
    return {
      allowCandidates: [],
      restrictiveAliases: lexicalAliases,
      indeterminate: true,
      pathPlatform: platform,
    };
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = await fsOps.realpath(trustedRoot);
  } catch {
    return {
      allowCandidates: [],
      restrictiveAliases: lexicalAliases,
      indeterminate: true,
      pathPlatform: platform,
    };
  }

  const resolvedTarget = await resolveCanonicalPath(target.absolutePath, syntaxPlatform, fsOps);
  if (!resolvedTarget.ok) {
    return {
      allowCandidates: [],
      restrictiveAliases: lexicalAliases,
      indeterminate: true,
      pathPlatform: platform,
    };
  }

  const canonicalRelative = relativePathWithinRoot(canonicalRoot, resolvedTarget.canonicalPath, syntaxPlatform);
  const allowRelativeCandidate = canonicalRelative ? normalizeSlashes(canonicalRelative) : undefined;
  const allowAbsoluteCandidate = normalizeSlashes(resolvedTarget.canonicalPath);
  const allowCandidates = uniquePathStrings([
    allowRelativeCandidate,
    allowAbsoluteCandidate,
  ]);
  const allowSet = new Set(allowCandidates);
  const restrictiveAliases = lexicalAliases.filter((alias) => !allowSet.has(alias));
  return {
    allowCandidates,
    allowRelativeCandidate,
    allowAbsoluteCandidate,
    restrictiveAliases,
    pathPlatform: platform,
  };
}

function moreRestrictiveAction(first: PermissionAction, second: PermissionAction): PermissionAction {
  if (first === "deny" || second === "deny") return "deny";
  if (first === "ask" || second === "ask") return "ask";
  return "allow";
}

function getDecompileFileTarget(toolName: string, input: Record<string, unknown>): string | undefined {
  if (toolName !== "lsp_java_decompile") return undefined;
  if (typeof input.target !== "string") return undefined;
  const trimmed = input.target.trim();
  if (!trimmed || trimmed.includes("jdt://")) return undefined;
  return trimmed;
}

async function describeTarget(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  loaded: LoadedPiBaseSettings,
  platform: NodeJS.Platform,
  syntaxPlatform: NodeJS.Platform,
  fsOps: PermissionPathFs,
): Promise<TargetDescriptor> {
  if (typeof input.path === "string" && input.path.length > 0) {
    return describePathTarget(toolName, input.path, input.workdir, cwd, loaded, platform, syntaxPlatform, fsOps);
  }
  if (typeof input.command === "string") {
    return buildCommandTargetDescriptor(input.command);
  }
  return buildGenericTargetDescriptor(toolName);
}

function hasRestrictiveRule(...rulesets: Array<PermissionRuleEntry[] | undefined>): boolean {
  for (const ruleset of rulesets) {
    if (!ruleset) continue;
    for (const rule of ruleset) {
      if (rule.action !== "allow") return true;
    }
  }
  return false;
}

function normalizeRulePattern(pattern: string, isPathTarget: boolean): string {
  return isPathTarget ? normalizeSlashes(expandHomePath(pattern)) : pattern.trim();
}

function normalizeCandidateValue(value: string, isPathTarget: boolean): string {
  return isPathTarget ? normalizeSlashes(value) : value.trim();
}

function isAbsolutePathPattern(normalizedPattern: string, platform: NodeJS.Platform): boolean {
  return normalizedPattern.startsWith("/")
    || (platform === "win32" && /^[A-Za-z]:\//.test(normalizedPattern));
}

function matchesPathAllowRule(
  normalizedPattern: string,
  matcher: RegExp,
  platform: NodeJS.Platform,
  allowRelativeCandidate: string | undefined,
  allowAbsoluteCandidate: string | undefined,
): boolean {
  if (normalizedPattern === "*") return allowAbsoluteCandidate !== undefined;
  const candidate = isAbsolutePathPattern(normalizedPattern, platform)
    ? allowAbsoluteCandidate
    : allowRelativeCandidate;
  return candidate !== undefined && matcher.test(candidate);
}

function evaluateRules(target: TargetDescriptor, ...rulesets: Array<PermissionRuleEntry[] | undefined>): PermissionAction {
  const isPathTarget = target.pathPlatform !== undefined;
  const caseSensitive = target.pathPlatform !== "win32";
  const allowCandidates = target.allowCandidates.map((value) => normalizeCandidateValue(value, isPathTarget));
  const allowRelativeCandidate = target.allowRelativeCandidate
    ? normalizeCandidateValue(target.allowRelativeCandidate, true)
    : undefined;
  const allowAbsoluteCandidate = target.allowAbsoluteCandidate
    ? normalizeCandidateValue(target.allowAbsoluteCandidate, true)
    : undefined;
  const restrictiveCandidates = target.restrictiveAliases
    ? [...allowCandidates, ...target.restrictiveAliases.map((value) => normalizeCandidateValue(value, isPathTarget))]
    : allowCandidates;

  let action: PermissionAction = "allow";
  for (const ruleset of rulesets) {
    if (!ruleset) continue;
    for (const rule of ruleset) {
      const normalizedPattern = normalizeRulePattern(rule.pattern, isPathTarget);
      const matcher = wildcardToRegExp(normalizedPattern, caseSensitive);
      if (rule.action === "allow") {
        if (target.indeterminate) continue;
        const matched = isPathTarget
          ? matchesPathAllowRule(
              normalizedPattern,
              matcher,
              target.pathPlatform!,
              allowRelativeCandidate,
              allowAbsoluteCandidate,
            )
          : allowCandidates.some((candidate) => matcher.test(candidate));
        if (matched) {
          action = "allow";
        }
      } else if (restrictiveCandidates.some((candidate) => matcher.test(candidate))) {
        action = rule.action;
      }
    }
  }
  if (target.indeterminate) {
    return action === "deny" ? "deny" : "ask";
  }
  return action;
}

function evaluateBashRules(command: string, ...rulesets: Array<PermissionRuleEntry[] | undefined>): PermissionAction {
  const analysis = analyzeBashSurfaceCommand(command);
  if (analysis.kind === "unsupported") {
    const staticAction = evaluateRules({
      allowCandidates: [],
      restrictiveAliases: [command.trim() || "<missing-command>"],
      indeterminate: true,
    }, ...rulesets);
    if (staticAction === "deny") return "deny";
    for (const segment of analysis.segments) {
      const segmentAction = evaluateRules({
        allowCandidates: [],
        restrictiveAliases: buildBashSurfaceCandidates(segment),
        indeterminate: true,
      }, ...rulesets);
      if (segmentAction === "deny") return "deny";
    }
    return "ask";
  }
  if (analysis.segments.length === 0) return evaluateRules(buildCommandTargetDescriptor(command), ...rulesets);

  let action: PermissionAction = "allow";
  for (const segment of analysis.segments) {
    const trimmed = segment.trim();
    const restrictiveAliases = buildBashSurfaceCandidates(trimmed).filter((candidate) => candidate !== trimmed);
    const next = evaluateRules({
      allowCandidates: [trimmed],
      restrictiveAliases,
    }, ...rulesets);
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
  if (typeof record.path === "string") {
    if (typeof record.target === "string" && record.target.trim().length > 0 && !record.target.includes("jdt://")) {
      return `${record.path} -> ${record.target.trim()}`;
    }
    return record.path;
  }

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
    loadSettings?: (cwd: string, ctx?: ExtensionContext) => LoadedPiBaseSettings;
    toggleYolo?: (cwd: string, ctx?: ExtensionContext) => boolean;
    /** Must match mutation call renderers so yolo bypass and compact previews use one runtime state. */
    isYoloEnabled?: (cwd: string, ctx?: ExtensionContext) => boolean;
    onPermissionAsked?: (input: { ctx: ExtensionContext }) => Promise<void>;
    onPermissionRejected?: (input: { ctx: ExtensionContext }) => void;
    /** Resolve the delegating agent/depth/root-session of a headless subagent session, for the relayed prompt label. */
    resolveSubagentInfo?: (ctx: ExtensionContext) => {
      agentType: string;
      depth: number;
      rootSessionId: string;
      originSessionId?: string;
      originInstanceId?: string;
      originTurn?: number;
    } | undefined;
    /** Overrides the runtime platform for deterministic path-matching tests. */
    platform?: NodeJS.Platform;
    /** Overrides async filesystem canonicalization for deterministic cross-platform/error tests. */
    pathFs?: PermissionPathFs;
  } = {},
): void {
  const loadSettings = options.loadSettings ?? ((cwd: string) => loadRuntimePiBaseSettings(cwd));
  const toggleYolo = options.toggleYolo ?? ((cwd: string) => toggleRuntimeYolo(cwd));
  const isYoloEnabled = options.isYoloEnabled ?? ((cwd: string, ctx?: ExtensionContext) => loadSettings(cwd, ctx).settings.yolo === true);
  const onPermissionAsked = options.onPermissionAsked;
  const onPermissionRejected = options.onPermissionRejected;
  const resolveSubagentInfo = options.resolveSubagentInfo;
  const platform = options.platform ?? process.platform;
  const pathFs = options.pathFs ?? DEFAULT_PATH_FS;
  const hasCustomFs = options.pathFs !== undefined;

  pi.registerCommand("yolo", {
    description: "Toggle yolo mode (bypass permission checks)",
    handler: async (args: string, ctx) => {
      if (args.trim().length > 0) {
        if (ctx.hasUI) ctx.ui.notify("Usage: /yolo", "warning");
        return;
      }
      const enabled = toggleYolo(ctx.cwd, ctx);
      updateYoloStatus(ctx, enabled);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    updateYoloStatus(ctx, isYoloEnabled(ctx.cwd, ctx));
  });

  pi.on("tool_call", async (event, ctx) => {
    if (isSessionDisposed(pi)) return { block: true, reason: "Session has been disposed." };
    const signal = ctx.signal;
    const loaded = loadSettings(ctx.cwd, ctx);
    const yoloEnabled = isYoloEnabled(ctx.cwd, ctx);
    updateYoloStatus(ctx, yoloEnabled);
    if (yoloEnabled) return undefined;

    const permission = loaded.settings.permission;
    if (!permission) return undefined;

    const globalRules = getToolPermissionRules(permission, "*");
    const toolRules = getToolPermissionRules(permission, event.toolName);
    if (!hasRestrictiveRule(globalRules, toolRules)) return undefined;

    const syntaxPlatform = resolvePathSyntaxPlatform(platform, ctx.cwd, hasCustomFs);
    let action: PermissionAction;
    if (event.toolName === "shell" && typeof event.input.command === "string") {
      action = evaluateBashRules(event.input.command, globalRules, toolRules);
    } else {
      action = evaluateRules(
        await describeTarget(event.toolName, event.input, ctx.cwd, loaded, platform, syntaxPlatform, pathFs),
        globalRules,
        toolRules,
      );
      const decompileFileTarget = getDecompileFileTarget(event.toolName, event.input);
      if (decompileFileTarget && action !== "deny") {
        const workdir = (event.input as Record<string, unknown>).workdir;
        const targetAction = evaluateRules(
          await describePathTarget(event.toolName, decompileFileTarget, workdir, ctx.cwd, loaded, platform, syntaxPlatform, pathFs),
          globalRules,
          toolRules,
        );
        action = moreRestrictiveAction(action, targetAction);
      }
    }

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
          originInstanceId: info.originInstanceId,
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
