import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { LspDiscoveryConfig, LspServerEntry, LspWorkspaceDataConfig, LspWorkspaceDataMode } from "./lsp/discovery.js";
import { expandHomePath, isHomeShortcutPath } from "./path-utils.js";
import { MAX_TIMEOUT_MS } from "./timeout.js";

export type PermissionAction = "allow" | "ask" | "deny";

export interface PermissionRuleEntry {
  pattern: string;
  action: PermissionAction;
}

export type PermissionConfig = Record<string, PermissionRuleEntry[]>;

/** Exact tool names mapped to the provider/model patterns that allow them. */
export type ToolModelsConfig = Record<string, string[]>;

export type CollapsedToolResultLinesConfig = number | Record<string, number>;
export type CollapsedToolResultMaxCharsConfig = number | Record<string, number>;

export interface RenderConfig {
  collapsedToolResultLines?: CollapsedToolResultLinesConfig;
  collapsedToolResultMaxChars?: CollapsedToolResultMaxCharsConfig;
}

export interface NotifyConfig {
  permissionAsked?: boolean;
  agentEnd?: boolean;
  /**
   * How long (in milliseconds) a "session.completed" notification is
   * suppressed after the user rejects a permission. Defaults to 5000.
   * Set to 0 to disable the suppression entirely.
   */
  suppressCompletedAfterRejectionMs?: number;
}

export interface CompactionModelConfig {
  provider: string;
  modelId: string;
}

export type CompactionThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ContextCompressionConfig {
  anchorHygiene?: boolean;
  retainedUserMessageRounds?: number;
  retainedAssistantTurns?: number;
  tools?: string[];
  /** When set, context compression applies only to listed provider ids (case-insensitive) unless later excluded by `disabledProviders`. */
  enabledProviders?: string[];
  /** When the active model's provider id is listed here, pi-base skips context compression for that LLM call (messages are left unchanged). Use for providers whose prompt cache breaks when tool results are replaced with placeholders (e.g. some xAI setups). */
  disabledProviders?: string[];
}

export type YoloMode = boolean;

export interface SubagentConfig {
  /** Max delegation depth. Root session is depth 1; the `task` tool is injected only while depth < maxDepth. Default 2. */
  maxDepth?: number;
  /** Max number of subagents a single session may run concurrently. Excess `task` calls are rejected. Default 10. */
  maxConcurrency?: number;
  /** Max number of running subagents allowed across one root session's entire delegation tree. Omit to disable this total cap. */
  maxTotalConcurrency?: number;
  /** Abort a delegated subagent after this many milliseconds without any session activity. Omit or set 0 to disable. */
  idleTimeoutMs?: number;
  /** Model-call retry limit for delegated sessions. Omit to inherit Pi's retry.maxRetries; set 0 to disable retries. */
  modelMaxRetries?: number;
  /** Default soft-stop budget for delegated subagents. A task call may override it; an unfinished child is asked for a phase report at the budget and every five later tool-driving turns. Error/aborted messages do not count. Defaults to 50. */
  maxTurns?: number;
}

export interface SystemPromptConfig {
  /** Include Pi's generated `<model>` identity section in requests. Defaults to true. */
  includeModel?: boolean;
}

export interface PiBaseSettings {
  lsp?: LspDiscoveryConfig;
  permission?: PermissionConfig;
  toolModels?: ToolModelsConfig;
  render?: RenderConfig;
  notify?: NotifyConfig;
  yolo?: YoloMode;
  /** Optional provider/model used to generate Pi compaction summaries. */
  compactionModel?: CompactionModelConfig;
  /** Optional thinking level used only for the configured compaction model. */
  compactionThinkingLevel?: CompactionThinkingLevel;
  contextCompression?: ContextCompressionConfig;
  subagent?: SubagentConfig;
  systemPrompt?: SystemPromptConfig;
  /** Fresh sessions start in this named agent when no agent was persisted and no `--agent` flag is provided. */
  defaultAgent?: string;
  /** User-level context file. Omit for ~/.agents/AGENTS.md; null disables global context. */
  globalAgentsFile?: string | null;
}

export interface LoadedPiBaseSettings {
  settings: PiBaseSettings;
  globalPath: string;
  projectPath: string;
}

export function resolveGlobalSettingsPath(agentDir?: string): string {
  if (process.env.PI_BASE_GLOBAL_SETTINGS_PATH) return resolve(expandHomePath(process.env.PI_BASE_GLOBAL_SETTINGS_PATH));
  const resolvedAgentDir = agentDir && agentDir.trim().length > 0 ? expandHomePath(agentDir) : getAgentDir();
  return resolve(resolvedAgentDir, "pi-base.json");
}

function defaultProjectSettingsPath(cwd: string): string {
  const resolvedCwd = resolve(cwd);
  let dir = resolvedCwd;
  let previous = "";
  while (dir !== previous) {
    const candidate = join(dir, ".pi", "pi-base.json");
    if (existsSync(candidate)) return candidate;
    previous = dir;
    dir = dirname(dir);
  }
  return join(resolvedCwd, ".pi", "pi-base.json");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function requireStringArray(value: unknown, path: string): string[] {
  if (!isStringArray(value)) throw new Error(`${path} must be an array of strings.`);
  return value;
}

function requireNonEmptyStringArray(value: unknown, path: string): string[] {
  const output = requireStringArray(value, path);
  if (output.length === 0) throw new Error(`${path} must contain at least one entry.`);
  return output;
}

function assertNoUnknownKeys(
  input: Record<string, unknown>,
  path: string,
  allowedKeys: readonly string[],
  suggestions: Readonly<Record<string, string>> = {},
): void {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(input)) {
    if (allowed.has(key)) continue;
    const suggestion = suggestions[key];
    throw new Error(`${path}.${key} is not recognized.${suggestion ? ` Did you mean "${suggestion}"?` : ""}`);
  }
}

function sanitizeLspWorkspaceDataConfig(value: unknown, path: string): LspWorkspaceDataConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object.`);
  const input = value as Record<string, unknown>;
  assertNoUnknownKeys(input, path, ["mode", "baseDir"]);
  const output: LspWorkspaceDataConfig = {};
  if (input.mode !== undefined) {
    const mode = input.mode;
    if (mode !== "stable" && mode !== "process" && mode !== "disabled") {
      throw new Error(`${path}.mode must be "stable", "process", or "disabled".`);
    }
    output.mode = mode as LspWorkspaceDataMode;
  }
  if (input.baseDir !== undefined) {
    if (typeof input.baseDir !== "string" || input.baseDir.trim().length === 0) {
      throw new Error(`${path}.baseDir must be a non-empty string.`);
    }
    output.baseDir = input.baseDir;
  }
  return output;
}

function sanitizeLspServerEntry(value: unknown, path: string): LspServerEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object.`);
  const input = value as Record<string, unknown>;
  assertNoUnknownKeys(input, path, [
    "command",
    "extensions",
    "rootMarkers",
    "firstMatchMarkers",
    "workspaceData",
    "requestTimeoutMs",
  ]);
  const command = requireNonEmptyStringArray(input.command, `${path}.command`);
  if (command[0]!.trim().length === 0) {
    throw new Error(`${path}.command[0] must be a non-empty string.`);
  }
  const extensions = requireNonEmptyStringArray(input.extensions, `${path}.extensions`);
  for (let index = 0; index < extensions.length; index++) {
    if (extensions[index]!.trim().length === 0) {
      throw new Error(`${path}.extensions[${index}] must be a non-empty string.`);
    }
  }
  const output: LspServerEntry = {
    command,
    extensions,
  };
  if (input.rootMarkers !== undefined) output.rootMarkers = requireStringArray(input.rootMarkers, `${path}.rootMarkers`);
  if (input.firstMatchMarkers !== undefined) output.firstMatchMarkers = requireStringArray(input.firstMatchMarkers, `${path}.firstMatchMarkers`);
  if (input.workspaceData !== undefined) output.workspaceData = sanitizeLspWorkspaceDataConfig(input.workspaceData, `${path}.workspaceData`);
  if (input.requestTimeoutMs !== undefined) {
    if (typeof input.requestTimeoutMs !== "number" || !Number.isFinite(input.requestTimeoutMs) || input.requestTimeoutMs <= 0) {
      throw new Error(`${path}.requestTimeoutMs must be a positive finite number.`);
    }
    output.requestTimeoutMs = input.requestTimeoutMs;
  }
  return output;
}

function sanitizeLspServersRecord(value: unknown, path: string): Record<string, LspServerEntry> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object keyed by server id.`);
  const output: Record<string, LspServerEntry> = {};
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    output[id] = sanitizeLspServerEntry(entry, `${path}.${id}`);
  }
  return output;
}

function sanitizeLspDiscoveryConfig(value: unknown): LspDiscoveryConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("lsp must be an object.");
  const input = value as Record<string, unknown>;
  assertNoUnknownKeys(input, "lsp", ["servers"]);
  const output: LspDiscoveryConfig = {};
  if (input.servers !== undefined) output.servers = sanitizeLspServersRecord(input.servers, "lsp.servers");
  return Object.keys(output).length > 0 ? output : undefined;
}

function isPermissionAction(value: unknown): value is PermissionAction {
  return value === "allow" || value === "ask" || value === "deny";
}

function sanitizeYoloMode(value: unknown): YoloMode {
  if (typeof value !== "boolean") throw new Error("yolo must be a boolean.");
  return value;
}

function sanitizePermissionRule(value: unknown, path: string): PermissionRuleEntry[] {
  if (isPermissionAction(value)) {
    return [{ pattern: "*", action: value }];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be \"allow\", \"ask\", or \"deny\", or an object keyed by pattern.`);
  }
  const entries: PermissionRuleEntry[] = [];
  for (const [pattern, action] of Object.entries(value as Record<string, unknown>)) {
    if (!isPermissionAction(action)) {
      throw new Error(`${path}.${pattern} must be \"allow\", \"ask\", or \"deny\".`);
    }
    entries.push({ pattern, action });
  }
  return entries;
}

function sanitizePermissionConfig(value: unknown): PermissionConfig | undefined {
  if (isPermissionAction(value)) {
    return { "*": [{ pattern: "*", action: value }] };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("permission must be \"allow\", \"ask\", or \"deny\", or an object keyed by tool name.");
  }
  const output: PermissionConfig = {};
  for (const [toolName, rule] of Object.entries(value as Record<string, unknown>)) {
    if (toolName === "bash") throw new Error("permission.bash: the bash tool was renamed to shell; move these rules to permission.shell.");
    output[toolName] = sanitizePermissionRule(rule, `permission.${toolName}`);
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

class InvalidRenderValueError extends Error {}

type RenderWarningHandler = (message: string) => void;

function sanitizeCollapsedToolResultLinesConfig(value: unknown, path: string): CollapsedToolResultLinesConfig {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) {
      throw new InvalidRenderValueError(`${path} must be a non-negative integer.`);
    }
    return value;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidRenderValueError(`${path} must be a non-negative integer or an object keyed by tool name.`);
  }
  const output: Record<string, number> = {};
  for (const [toolName, lineCount] of Object.entries(value as Record<string, unknown>)) {
    if (toolName === "bash") throw new InvalidRenderValueError(`${path}.bash: the bash tool was renamed to shell; use ${path}.shell.`);
    if (!Number.isInteger(lineCount) || Number(lineCount) < 0) {
      throw new InvalidRenderValueError(`${path}.${toolName} must be a non-negative integer.`);
    }
    output[toolName] = Number(lineCount);
  }
  return output;
}

function cloneCollapsedToolResultLinesConfig(value: CollapsedToolResultLinesConfig | undefined): CollapsedToolResultLinesConfig | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? value : { ...value };
}

function mergeCollapsedToolResultLinesConfig(
  base: CollapsedToolResultLinesConfig | undefined,
  override: CollapsedToolResultLinesConfig | undefined,
): CollapsedToolResultLinesConfig | undefined {
  if (override === undefined) return cloneCollapsedToolResultLinesConfig(base);
  if (base === undefined) return cloneCollapsedToolResultLinesConfig(override);
  if (typeof override === "number") return override;
  const baseMap = typeof base === "number" ? { "*": base } : { ...base };
  return { ...baseMap, ...override };
}
function sanitizeCollapsedToolResultMaxCharsConfig(value: unknown, path: string): CollapsedToolResultMaxCharsConfig {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || Number(value) < 0) {
      throw new InvalidRenderValueError(`${path} must be a non-negative integer.`);
    }
    return Number(value);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidRenderValueError(`${path} must be a non-negative integer or an object keyed by tool name.`);
  }
  const output: Record<string, number> = {};
  for (const [toolName, charCount] of Object.entries(value as Record<string, unknown>)) {
    if (toolName === "bash") throw new InvalidRenderValueError(`${path}.bash: the bash tool was renamed to shell; use ${path}.shell.`);
    if (!Number.isInteger(charCount) || Number(charCount) < 0) {
      throw new InvalidRenderValueError(`${path}.${toolName} must be a non-negative integer.`);
    }
    output[toolName] = Number(charCount);
  }
  return output;
}

function cloneCollapsedToolResultMaxCharsConfig(value: CollapsedToolResultMaxCharsConfig | undefined): CollapsedToolResultMaxCharsConfig | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? value : { ...value };
}

function mergeCollapsedToolResultMaxCharsConfig(
  base: CollapsedToolResultMaxCharsConfig | undefined,
  override: CollapsedToolResultMaxCharsConfig | undefined,
): CollapsedToolResultMaxCharsConfig | undefined {
  if (override === undefined) return cloneCollapsedToolResultMaxCharsConfig(base);
  if (base === undefined) return cloneCollapsedToolResultMaxCharsConfig(override);
  if (typeof override === "number") return override;
  const baseMap = typeof base === "number" ? { "*": base } : { ...base };
  return { ...baseMap, ...override };
}

function sanitizeRenderConfig(value: unknown): RenderConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("render must be an object.");
  }
  const input = value as Record<string, unknown>;
  assertNoUnknownKeys(input, "render", ["collapsedToolResultLines", "collapsedToolResultMaxChars"]);
  const output: RenderConfig = {};
  if (input.collapsedToolResultLines !== undefined) {
    output.collapsedToolResultLines = sanitizeCollapsedToolResultLinesConfig(input.collapsedToolResultLines, "render.collapsedToolResultLines");
  }
  if (input.collapsedToolResultMaxChars !== undefined) {
    output.collapsedToolResultMaxChars = sanitizeCollapsedToolResultMaxCharsConfig(input.collapsedToolResultMaxChars, "render.collapsedToolResultMaxChars");
  }
  return Object.keys(output).length > 0 ? output : undefined;
}
function sanitizeNotifyConfig(value: unknown): NotifyConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("notify must be an object.");
  }
  const input = value as Record<string, unknown>;
  assertNoUnknownKeys(input, "notify", ["permissionAsked", "agentEnd", "suppressCompletedAfterRejectionMs"]);
  const output: NotifyConfig = {};
  if (input.permissionAsked !== undefined) output.permissionAsked = sanitizeOptionalBoolean(input.permissionAsked, "notify.permissionAsked");
  if (input.agentEnd !== undefined) output.agentEnd = sanitizeOptionalBoolean(input.agentEnd, "notify.agentEnd");
  if (input.suppressCompletedAfterRejectionMs !== undefined) {
    output.suppressCompletedAfterRejectionMs = sanitizeNonNegativeInteger(
      input.suppressCompletedAfterRejectionMs,
      "notify.suppressCompletedAfterRejectionMs",
    );
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function sanitizeNonNegativeInteger(value: unknown, path: string): number {
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new Error(`${path} must be a non-negative integer.`);
  }
  return Number(value);
}

function sanitizePositiveInteger(value: unknown, path: string): number {
  if (!Number.isInteger(value) || Number(value) < 1) {
    throw new Error(`${path} must be a positive integer.`);
  }
  return Number(value);
}

function sanitizeNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new Error(`${path} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`${path} must be a non-empty string.`);
  return trimmed;
}

function sanitizeCompactionModel(value: unknown): CompactionModelConfig {
  const raw = sanitizeNonEmptyString(value, "compactionModel");
  const slashIndex = raw.indexOf("/");
  if (slashIndex <= 0 || slashIndex === raw.length - 1) {
    throw new Error('compactionModel must use "provider/model" format.');
  }
  const provider = raw.slice(0, slashIndex).trim();
  const modelId = raw.slice(slashIndex + 1).trim();
  if (!provider || !modelId) {
    throw new Error('compactionModel must use "provider/model" format.');
  }
  return { provider, modelId };
}

const compactionThinkingLevels: readonly CompactionThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function sanitizeCompactionThinkingLevel(value: unknown): CompactionThinkingLevel {
  const level = sanitizeNonEmptyString(value, "compactionThinkingLevel");
  if (!compactionThinkingLevels.includes(level as CompactionThinkingLevel)) {
    throw new Error("compactionThinkingLevel must be one of: off, minimal, low, medium, high, xhigh, max.");
  }
  return level as CompactionThinkingLevel;
}

function sanitizeSubagentConfig(value: unknown): SubagentConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("subagent must be a JSON object.");
  }
  const input = value as Record<string, unknown>;
  assertNoUnknownKeys(input, "subagent", ["maxDepth", "maxConcurrency", "maxTotalConcurrency", "idleTimeoutMs", "modelMaxRetries", "maxTurns"]);
  const output: SubagentConfig = {};
  if (input.maxDepth !== undefined) output.maxDepth = sanitizePositiveInteger(input.maxDepth, "subagent.maxDepth");
  if (input.maxConcurrency !== undefined) output.maxConcurrency = sanitizePositiveInteger(input.maxConcurrency, "subagent.maxConcurrency");
  if (input.maxTotalConcurrency !== undefined) output.maxTotalConcurrency = sanitizePositiveInteger(input.maxTotalConcurrency, "subagent.maxTotalConcurrency");
  if (input.idleTimeoutMs !== undefined) {
    const idleTimeoutMs = sanitizeNonNegativeInteger(input.idleTimeoutMs, "subagent.idleTimeoutMs");
    if (idleTimeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(`subagent.idleTimeoutMs must be <= ${MAX_TIMEOUT_MS}.`);
    }
    output.idleTimeoutMs = idleTimeoutMs;
  }
  if (input.modelMaxRetries !== undefined) output.modelMaxRetries = sanitizeNonNegativeInteger(input.modelMaxRetries, "subagent.modelMaxRetries");
  if (input.maxTurns !== undefined) output.maxTurns = sanitizePositiveInteger(input.maxTurns, "subagent.maxTurns");
  return output;
}

function sanitizeOptionalBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${path} must be a boolean.`);
  return value;
}

function sanitizeSystemPromptConfig(value: unknown): SystemPromptConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("systemPrompt must be an object.");
  }
  const input = value as Record<string, unknown>;
  assertNoUnknownKeys(input, "systemPrompt", ["includeModel"]);
  return input.includeModel === undefined ? undefined
    : { includeModel: sanitizeOptionalBoolean(input.includeModel, "systemPrompt.includeModel") };
}

function sanitizeContextCompressionToolsConfig(value: unknown): string[] {
  const tools = requireStringArray(value, "contextCompression.tools");
  const output: string[] = [];
  const seen = new Set<string>();
  for (const toolName of tools) {
    const normalizedToolName = toolName.trim();
    if (!normalizedToolName) throw new Error("contextCompression.tools contains an empty tool name.");
    if (normalizedToolName === "bash") throw new Error('contextCompression.tools: the bash tool was renamed to shell; replace "bash" with "shell".');
    if (seen.has(normalizedToolName)) continue;
    seen.add(normalizedToolName);
    output.push(normalizedToolName);
  }
  return output;
}

function sanitizeContextCompressionProviders(
  value: unknown,
  path: "contextCompression.enabledProviders" | "contextCompression.disabledProviders",
  options: { allowEmpty: boolean },
): string[] {
  const providers = requireStringArray(value, path);
  const normalized = providers.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (!options.allowEmpty && normalized.length === 0) throw new Error(`${path} must contain at least one provider id.`);
  return normalized;
}

function sanitizeContextCompressionConfig(value: unknown): ContextCompressionConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("contextCompression must be an object.");
  }
  const input = value as Record<string, unknown>;
  assertNoUnknownKeys(input, "contextCompression", [
    "anchorHygiene",
    "retainedUserMessageRounds",
    "retainedAssistantTurns",
    "tools",
    "enabledProviders",
    "disabledProviders",
  ]);
  const output: ContextCompressionConfig = {};
  if (input.anchorHygiene !== undefined) output.anchorHygiene = sanitizeOptionalBoolean(input.anchorHygiene, "contextCompression.anchorHygiene");
  if (input.retainedUserMessageRounds !== undefined) {
    output.retainedUserMessageRounds = sanitizePositiveInteger(input.retainedUserMessageRounds, "contextCompression.retainedUserMessageRounds");
  }
  if (input.retainedAssistantTurns !== undefined) {
    output.retainedAssistantTurns = sanitizePositiveInteger(input.retainedAssistantTurns, "contextCompression.retainedAssistantTurns");
  }
  if (input.tools !== undefined) output.tools = sanitizeContextCompressionToolsConfig(input.tools);
  if (input.enabledProviders !== undefined) {
    output.enabledProviders = sanitizeContextCompressionProviders(input.enabledProviders, "contextCompression.enabledProviders", { allowEmpty: true });
  }
  if (input.disabledProviders !== undefined) {
    output.disabledProviders = sanitizeContextCompressionProviders(input.disabledProviders, "contextCompression.disabledProviders", { allowEmpty: false });
  }
  return output;
}

function sanitizeToolModelsConfig(value: unknown): ToolModelsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("toolModels must be an object keyed by exact tool name.");
  }
  return Object.fromEntries(Object.entries(value).map(([toolName, patterns]) => {
    if (!/^[^\s*]+$/.test(toolName)) {
      throw new Error(`toolModels key ${JSON.stringify(toolName)} must be an exact, non-empty tool name.`);
    }
    if (toolName === "bash") throw new Error("toolModels.bash: the bash tool was renamed to shell; move these rules to toolModels.shell.");
    if (toolName === "jobs") throw new Error("toolModels.jobs: jobs follows shell and task automatically. Configure toolModels.shell or toolModels.task, or use permission.jobs to restrict calls.");
    const path = `toolModels.${toolName}`;
    const normalized = requireStringArray(patterns, path).map((entry, index) => {
      const pattern = entry.trim();
      if (!/^[^/\s]+\/\S+$/.test(pattern)) {
        throw new Error(`${path}[${index}] must use "provider/model" format ("*" is allowed).`);
      }
      return pattern;
    });
    return [toolName, [...new Set(normalized)]];
  }));
}

function sanitizeSettings(value: unknown, scope: "global" | "project", warnRender?: RenderWarningHandler): PiBaseSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("settings must be a JSON object.");
  const input = value as Record<string, unknown>;
  if (Object.hasOwn(input, "mcp")) {
    throw new Error('settings.mcp is no longer supported. Migrate to Pi\'s native mcp.json (global agent directory or project .pi/mcp.json), using "mcpServers" and exposure: "direct". Remove "mcp" from pi-base.json; legacy transports and tool aliases are not supported.');
  }
  assertNoUnknownKeys(
    input,
    "settings",
    [
      "lsp",
      "permission",
      "toolModels",
      "render",
      "notify",
      "yolo",
      "compactionModel",
      "compactionThinkingLevel",
      "contextCompression",
      "subagent",
      "systemPrompt",
      "defaultAgent",
      "globalAgentsFile",
    ],
    { permissions: "permission" },
  );
  if (scope === "project" && Object.hasOwn(input, "globalAgentsFile")) {
    throw new Error("globalAgentsFile may only be set in global settings.");
  }
  const lsp = input.lsp === undefined ? undefined : sanitizeLspDiscoveryConfig(input.lsp);
  const permission = input.permission === undefined ? undefined : sanitizePermissionConfig(input.permission);
  let render: RenderConfig | undefined;
  if (input.render !== undefined) {
    try {
      render = sanitizeRenderConfig(input.render);
    } catch (error) {
      if (!warnRender || !(error instanceof InvalidRenderValueError)) throw error;
      warnRender(error.message);
    }
  }
  return {
    lsp,
    permission,
    toolModels: input.toolModels === undefined ? undefined : sanitizeToolModelsConfig(input.toolModels),
    render,
    notify: input.notify === undefined ? undefined : sanitizeNotifyConfig(input.notify),
    yolo: input.yolo === undefined ? undefined : sanitizeYoloMode(input.yolo),
    compactionModel: input.compactionModel === undefined ? undefined : sanitizeCompactionModel(input.compactionModel),
    compactionThinkingLevel: input.compactionThinkingLevel === undefined
      ? undefined
      : sanitizeCompactionThinkingLevel(input.compactionThinkingLevel),
    contextCompression: input.contextCompression === undefined ? undefined : sanitizeContextCompressionConfig(input.contextCompression),
    subagent: input.subagent === undefined ? undefined : sanitizeSubagentConfig(input.subagent),
    systemPrompt: input.systemPrompt === undefined ? undefined : sanitizeSystemPromptConfig(input.systemPrompt),
    defaultAgent: input.defaultAgent === undefined ? undefined : sanitizeNonEmptyString(input.defaultAgent, "defaultAgent"),
    globalAgentsFile: input.globalAgentsFile == null
      ? input.globalAgentsFile
      : sanitizeNonEmptyString(input.globalAgentsFile, "globalAgentsFile"),
  };
}


function normalizeCommandExecutable(value: string, path: string): string {
  const expanded = expandHomePath(value);
  if (isHomeShortcutPath(value)) return expanded;
  if (value.includes("/") || value.includes("\\")) {
    if (!isAbsolute(expanded)) {
      throw new Error(`${path}.command[0] must be a command on PATH or an absolute executable path. ~/..., $HOME/..., and \${HOME}/... are supported.`);
    }
    return expanded;
  }
  return value;
}

function normalizeLspConfigPaths(config: LspDiscoveryConfig | undefined): LspDiscoveryConfig | undefined {
  if (!config?.servers) return config;
  return {
    servers: Object.fromEntries(Object.entries(config.servers).map(([id, entry]) => {
      const [command0, ...rest] = entry.command;
      const normalizedCommand = command0
        ? [normalizeCommandExecutable(command0, `lsp.servers.${id}`), ...rest]
        : entry.command;
      const workspaceData = entry.workspaceData?.baseDir
        ? { ...entry.workspaceData, baseDir: normalizeAbsolutePath(entry.workspaceData.baseDir, `lsp.servers.${id}.workspaceData.baseDir`) }
        : entry.workspaceData;
      return [id, { ...entry, command: normalizedCommand, ...(workspaceData ? { workspaceData } : {}) }];
    })),
  };
}

function normalizeAbsolutePath(value: string, path: string): string {
  const expanded = expandHomePath(value);
  if (!isAbsolute(expanded)) {
    throw new Error(`${path} must be an absolute path. ~/..., $HOME/..., and \${HOME}/... are supported.`);
  }
  return expanded;
}

function normalizeSettingsPaths(settings: PiBaseSettings): PiBaseSettings {
  return {
    ...(settings.lsp ? { lsp: normalizeLspConfigPaths(settings.lsp) } : {}),
    ...(settings.permission ? { permission: settings.permission } : {}),
    ...(settings.toolModels ? { toolModels: settings.toolModels } : {}),
    ...(settings.render ? { render: settings.render } : {}),
    ...(settings.notify ? { notify: settings.notify } : {}),
    ...(settings.yolo !== undefined ? { yolo: settings.yolo } : {}),
    ...(settings.compactionModel ? { compactionModel: settings.compactionModel } : {}),
    ...(settings.compactionThinkingLevel ? { compactionThinkingLevel: settings.compactionThinkingLevel } : {}),
    ...(settings.contextCompression ? { contextCompression: settings.contextCompression } : {}),
    ...(settings.subagent ? { subagent: settings.subagent } : {}),
    ...(settings.systemPrompt ? { systemPrompt: settings.systemPrompt } : {}),
    ...(settings.defaultAgent !== undefined ? { defaultAgent: settings.defaultAgent } : {}),
    ...(settings.globalAgentsFile !== undefined ? {
      globalAgentsFile: settings.globalAgentsFile === null ? null : normalizeAbsolutePath(settings.globalAgentsFile, "globalAgentsFile"),
    } : {}),
  };
}

function readSettingsFile(filePath: string, scope: "global" | "project", warnRender?: RenderWarningHandler): PiBaseSettings {
  if (!existsSync(filePath)) return {};
  try {
    const settings = sanitizeSettings(
      JSON.parse(readFileSync(filePath, "utf8")),
      scope,
      warnRender && ((message) => warnRender(`Ignoring render settings at ${filePath}: ${message}`)),
    );
    return normalizeSettingsPaths(settings);
  } catch (error) {
    throw new Error(`Invalid pi-base settings at ${filePath}: ${(error as Error).message}`);
  }
}

function mergeLsp(base: LspDiscoveryConfig | undefined, override: LspDiscoveryConfig | undefined): LspDiscoveryConfig | undefined {
  if (!base && !override) return undefined;
  const servers = override?.servers ?? base?.servers;
  if (!servers) return undefined;
  return { servers };
}

function mergePermission(base: PermissionConfig | undefined, override: PermissionConfig | undefined): PermissionConfig | undefined {
  if (!base && !override) return undefined;
  const output: PermissionConfig = {};
  for (const [toolName, rules] of Object.entries(base ?? {})) {
    output[toolName] = [...rules];
  }
  for (const [toolName, rules] of Object.entries(override ?? {})) {
    output[toolName] = [...(output[toolName] ?? []), ...rules];
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function mergeRender(base: RenderConfig | undefined, override: RenderConfig | undefined): RenderConfig | undefined {
  if (!base && !override) return undefined;
  const collapsedToolResultLines = mergeCollapsedToolResultLinesConfig(base?.collapsedToolResultLines, override?.collapsedToolResultLines);
  const collapsedToolResultMaxChars = mergeCollapsedToolResultMaxCharsConfig(base?.collapsedToolResultMaxChars, override?.collapsedToolResultMaxChars);
  if (collapsedToolResultLines === undefined && collapsedToolResultMaxChars === undefined) return undefined;
  return {
    ...(collapsedToolResultLines !== undefined ? { collapsedToolResultLines } : {}),
    ...(collapsedToolResultMaxChars !== undefined ? { collapsedToolResultMaxChars } : {}),
  };
}
function mergeNotify(base: NotifyConfig | undefined, override: NotifyConfig | undefined): NotifyConfig | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function mergeYolo(base: YoloMode | undefined, override: YoloMode | undefined): YoloMode | undefined {
  return override ?? base;
}
function mergeCompactionModel(
  base: CompactionModelConfig | undefined,
  override: CompactionModelConfig | undefined,
): CompactionModelConfig | undefined {
  const selected = override ?? base;
  return selected ? { ...selected } : undefined;
}
function mergeCompactionThinkingLevel(
  base: CompactionThinkingLevel | undefined,
  override: CompactionThinkingLevel | undefined,
): CompactionThinkingLevel | undefined {
  return override ?? base;
}
function mergeSubagent(base: SubagentConfig | undefined, override: SubagentConfig | undefined): SubagentConfig | undefined {
  if (!base && !override) return undefined;
  const output: SubagentConfig = {
    ...(base?.maxDepth !== undefined || override?.maxDepth !== undefined ? { maxDepth: override?.maxDepth ?? base?.maxDepth } : {}),
    ...(base?.maxConcurrency !== undefined || override?.maxConcurrency !== undefined ? { maxConcurrency: override?.maxConcurrency ?? base?.maxConcurrency } : {}),
    ...(base?.maxTotalConcurrency !== undefined || override?.maxTotalConcurrency !== undefined
      ? { maxTotalConcurrency: override?.maxTotalConcurrency ?? base?.maxTotalConcurrency }
      : {}),
    ...(base?.idleTimeoutMs !== undefined || override?.idleTimeoutMs !== undefined
      ? { idleTimeoutMs: override?.idleTimeoutMs ?? base?.idleTimeoutMs }
      : {}),
    ...(base?.modelMaxRetries !== undefined || override?.modelMaxRetries !== undefined
      ? { modelMaxRetries: override?.modelMaxRetries ?? base?.modelMaxRetries }
      : {}),
    ...(base?.maxTurns !== undefined || override?.maxTurns !== undefined ? { maxTurns: override?.maxTurns ?? base?.maxTurns } : {}),
  };
  return Object.keys(output).length > 0 ? output : undefined;
}

function mergeSystemPrompt(
  base: SystemPromptConfig | undefined,
  override: SystemPromptConfig | undefined,
): SystemPromptConfig | undefined {
  return base || override ? { ...base, ...override } : undefined;
}

function mergeDefaultAgent(base: string | undefined, override: string | undefined): string | undefined {
  return override ?? base;
}

function cloneContextCompressionTools(value: string[] | undefined): string[] | undefined {
  return value === undefined ? undefined : [...value];
}

function cloneContextCompressionProviders(value: string[] | undefined): string[] | undefined {
  return value === undefined ? undefined : [...value];
}

function mergeContextCompression(
  base: ContextCompressionConfig | undefined,
  override: ContextCompressionConfig | undefined,
): ContextCompressionConfig | undefined {
  if (!base && !override) return undefined;
  const tools = override?.tools !== undefined ? cloneContextCompressionTools(override.tools) : cloneContextCompressionTools(base?.tools);
  const enabledProviders = override?.enabledProviders !== undefined
    ? cloneContextCompressionProviders(override.enabledProviders)
    : cloneContextCompressionProviders(base?.enabledProviders);
  const disabledProviders = override?.disabledProviders !== undefined
    ? cloneContextCompressionProviders(override.disabledProviders)
    : cloneContextCompressionProviders(base?.disabledProviders);
  const output: ContextCompressionConfig = {
    ...(base?.anchorHygiene !== undefined || override?.anchorHygiene !== undefined ? { anchorHygiene: override?.anchorHygiene ?? base?.anchorHygiene } : {}),
    ...(base?.retainedUserMessageRounds !== undefined || override?.retainedUserMessageRounds !== undefined
      ? { retainedUserMessageRounds: override?.retainedUserMessageRounds ?? base?.retainedUserMessageRounds }
      : {}),
    ...(base?.retainedAssistantTurns !== undefined || override?.retainedAssistantTurns !== undefined
      ? { retainedAssistantTurns: override?.retainedAssistantTurns ?? base?.retainedAssistantTurns }
      : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(enabledProviders !== undefined ? { enabledProviders } : {}),
    ...(disabledProviders !== undefined ? { disabledProviders } : {}),
  };
  return Object.keys(output).length > 0 ? output : undefined;
}

/** Read the user-only instruction setting without touching project configuration. */
export function loadGlobalAgentsFileSetting(agentDir: string): PiBaseSettings["globalAgentsFile"] {
  // Session startup reports ignored render options; the instruction reader must not repeat them.
  return readSettingsFile(resolveGlobalSettingsPath(agentDir), "global", () => undefined).globalAgentsFile;
}

export function loadPiBaseSettings(cwd: string = process.cwd(), agentDir?: string): LoadedPiBaseSettings {
  return loadSettings(cwd, undefined, agentDir);
}

/** Runtime-only fallback for invalid values of known render options. */
export function loadPiBaseSettingsWithRenderFallback(
  cwd: string,
  warnRender: RenderWarningHandler,
  agentDir?: string,
): LoadedPiBaseSettings {
  return loadSettings(cwd, warnRender, agentDir);
}

function loadSettings(cwd: string, warnRender?: RenderWarningHandler, agentDir?: string): LoadedPiBaseSettings {
  const globalPath = resolveGlobalSettingsPath(agentDir);
  const projectPath = defaultProjectSettingsPath(cwd);
  const globalSettings = readSettingsFile(globalPath, "global", warnRender);
  const projectSettings = readSettingsFile(projectPath, "project", warnRender);
  const toolModels = { ...globalSettings.toolModels, ...projectSettings.toolModels };
  return {
    globalPath,
    projectPath,
    settings: {
      lsp: mergeLsp(globalSettings.lsp, projectSettings.lsp),
      permission: mergePermission(globalSettings.permission, projectSettings.permission),
      toolModels: Object.keys(toolModels).length > 0 ? toolModels : undefined,
      render: mergeRender(globalSettings.render, projectSettings.render),
      notify: mergeNotify(globalSettings.notify, projectSettings.notify),
      yolo: mergeYolo(globalSettings.yolo, projectSettings.yolo),
      compactionModel: mergeCompactionModel(globalSettings.compactionModel, projectSettings.compactionModel),
      compactionThinkingLevel: mergeCompactionThinkingLevel(
        globalSettings.compactionThinkingLevel,
        projectSettings.compactionThinkingLevel,
      ),
      contextCompression: mergeContextCompression(globalSettings.contextCompression, projectSettings.contextCompression),
      subagent: mergeSubagent(globalSettings.subagent, projectSettings.subagent),
      systemPrompt: mergeSystemPrompt(globalSettings.systemPrompt, projectSettings.systemPrompt),
      defaultAgent: mergeDefaultAgent(globalSettings.defaultAgent, projectSettings.defaultAgent),
      globalAgentsFile: globalSettings.globalAgentsFile,
    },
  };
}
