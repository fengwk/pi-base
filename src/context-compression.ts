import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";
import { normalizeSlashes, resolveToCwd, resolveToolPath } from "./path-utils.js";
import type { ContextCompressionConfig } from "./config.js";
import { readJobStart } from "./jobs/records.js";

type AnchorHygieneToolName = "read" | "edit";

type CompressionReason = "file_changed_later" | "older_tool_output";

interface ToolCallInfo {
  toolName: string;
  input: unknown;
}

interface ToolResultMessageLike {
  role?: unknown;
  toolName?: unknown;
  toolCallId?: unknown;
  content?: unknown;
  details?: unknown;
  isError?: unknown;
}

interface ToolCompressionOptions {
  retainedUserMessageRounds: number;
  retainedAssistantTurns: number;
}

interface ResolvedToolCompressionOptions extends ToolCompressionOptions {
  toolNames: ReadonlySet<string>;
}

interface ContextCompressionProjectionOptions {
  systemPrompt?: string;
}
interface UserWindow {
  startMessageIndex: number;
  assistantTurns: number;
}

export const DEFAULT_CONTEXT_COMPRESSION_TOOL_OPTIONS: ToolCompressionOptions = {
  retainedUserMessageRounds: 2,
  retainedAssistantTurns: 4,
};

const GENERIC_TOOL_OUTPUT_PLACEHOLDER = "[context compression: older tool output omitted.]";
const WRITE_EDIT_OUTPUT_PLACEHOLDER = "[context compression: older file mutation output omitted.]";
const BASH_OUTPUT_PLACEHOLDER = "[context compression: older shell output omitted.]";
const CONTEXT_COMPRESSION_PLACEHOLDERS = new Set([GENERIC_TOOL_OUTPUT_PLACEHOLDER, WRITE_EDIT_OUTPUT_PLACEHOLDER, BASH_OUTPUT_PLACEHOLDER]);
export function isContextCompressionPlaceholderText(text: string): boolean {
  return CONTEXT_COMPRESSION_PLACEHOLDERS.has(text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isAnchorHygieneToolName(value: unknown): value is AnchorHygieneToolName {
  return value === "read" || value === "edit";
}


function canonicalizePath(path: string): string {
  const normalized = normalizeSlashes(path);
  if (!existsSync(normalized)) return normalized;
  try {
    return normalizeSlashes(realpathSync(normalized));
  } catch {
    return normalized;
  }
}

function resolveInputBaseCwd(workdir: unknown, cwd: string): string {
  // Mirror resolveToolWorkdir so a tool call's path resolves to the same absolute
  // location the tool itself used; tolerate invalid workdir instead of throwing here.
  if (typeof workdir !== "string") return cwd;
  const { rawPath, absolutePath } = resolveToolPath(workdir, cwd);
  return rawPath.trim().length === 0 ? cwd : absolutePath;
}

function resolveInputPaths(input: unknown, cwd: string): string[] {
  if (!isRecord(input)) return [];
  if (typeof input.path === "string" && input.path.trim().length > 0) {
    const baseCwd = resolveInputBaseCwd(input.workdir, cwd);
    return [canonicalizePath(resolveToCwd(input.path, baseCwd))];
  }
  return [];
}

function resolvePromptPath(path: string, cwd: string): string {
  return canonicalizePath(resolveToCwd(path.trim(), cwd));
}

function buildToolCallIndex(messages: readonly ToolResultMessageLike[]): Map<string, ToolCallInfo> {
  const index = new Map<string, ToolCallInfo>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isRecord(block)) continue;
      if (block.type !== "toolCall" || typeof block.id !== "string" || typeof block.name !== "string") continue;
      index.set(block.id, { toolName: block.name, input: block.arguments });
    }
  }
  return index;
}

function resolveToolCall(message: ToolResultMessageLike, toolCalls: Map<string, ToolCallInfo>): ToolCallInfo | undefined {
  const fromAssistant = typeof message.toolCallId === "string" ? toolCalls.get(message.toolCallId) : undefined;
  if (fromAssistant) return fromAssistant;
  if (typeof message.toolName !== "string") return undefined;
  return { toolName: message.toolName, input: undefined };
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripDocumentationSections(systemPrompt: string): string {
  return systemPrompt.replace(
    /(?:^|\r?\n)<(project_context|docs)>[\s\S]*?<\/\1>(?=\r?\n|$)/g,
    "",
  );
}

function stripMarkdownCode(text: string): string {
  return text
    .replace(/(?:^|\r?\n)```[^\n]*\r?\n[\s\S]*?\r?\n```(?=\r?\n|$)/g, "")
    .replace(/`[^`\n]+`/g, "");
}

function extractLocationsFromAvailableSkillsBlock(block: string): string[] {
  const locations: string[] = [];
  for (const skillMatch of block.matchAll(/<skill>([\s\S]*?)<\/skill>/g)) {
    const skillBody = skillMatch[1] ?? "";
    const locationMatch = skillBody.match(/<location>([\s\S]*?)<\/location>/);
    const location = decodeXmlEntities(locationMatch?.[1] ?? "").trim();
    if (location) locations.push(location);
  }
  return locations;
}

function extractLastAvailableSkillsBlock(text: string): string | undefined {
  let lastBlock: string | undefined;
  for (const match of text.matchAll(/<available_skills>([\s\S]*?)<\/available_skills>/g)) {
    lastBlock = match[1];
  }
  return lastBlock;
}

function extractAvailableSkillLocations(systemPrompt: string | undefined): string[] {
  if (!systemPrompt) return [];
  const visiblePrompt = stripDocumentationSections(systemPrompt);
  const skillsSections = [...visiblePrompt.matchAll(/(?:^|\r?\n)<skills>\r?\n([\s\S]*?)\r?\n<\/skills>(?=\r?\n|$)/g)];
  if (skillsSections.length > 0) {
    const lastSkillsSection = skillsSections.at(-1)?.[1] ?? "";
    const block = extractLastAvailableSkillsBlock(lastSkillsSection);
    return block ? extractLocationsFromAvailableSkillsBlock(block) : [];
  }
  const block = extractLastAvailableSkillsBlock(stripMarkdownCode(visiblePrompt));
  return block ? extractLocationsFromAvailableSkillsBlock(block) : [];
}

function buildSkillRoots(cwd: string, options: ContextCompressionProjectionOptions | undefined): Set<string> {
  const roots = new Set<string>();
  const locations = extractAvailableSkillLocations(options?.systemPrompt);
  for (const location of locations) {
    const skillFile = resolvePromptPath(location, cwd);
    roots.add(skillFile);
    roots.add(canonicalizePath(dirname(skillFile)));
  }
  return roots;
}

function isUnderDirectory(path: string, directory: string): boolean {
  if (path === directory) return true;
  const rel = relative(directory, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isSkillReadPath(path: string | undefined, skillRoots: ReadonlySet<string>): boolean {
  if (!path || skillRoots.size === 0) return false;
  for (const root of skillRoots) {
    if (path === root || isUnderDirectory(path, root)) return true;
  }
  return false;
}

function isAnchorHygieneEnabled(config: ContextCompressionConfig | undefined): boolean {
  return config?.anchorHygiene === true;
}

function resolveToolCompressionOptions(
  config: ContextCompressionConfig | undefined,
): ResolvedToolCompressionOptions | undefined {
  if (!config?.tools || config.tools.length === 0) return undefined;
  return {
    toolNames: new Set(config.tools),
    retainedUserMessageRounds: config.retainedUserMessageRounds ?? DEFAULT_CONTEXT_COMPRESSION_TOOL_OPTIONS.retainedUserMessageRounds,
    retainedAssistantTurns: config.retainedAssistantTurns ?? DEFAULT_CONTEXT_COMPRESSION_TOOL_OPTIONS.retainedAssistantTurns,
  };
}


function buildUserWindows(messages: readonly ToolResultMessageLike[]): UserWindow[] {
  const windows: UserWindow[] = [];
  let currentStartMessageIndex = -1;
  let currentAssistantTurns = 0;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message?.role === "user") {
      if (currentStartMessageIndex !== -1) {
        windows.push({ startMessageIndex: currentStartMessageIndex, assistantTurns: currentAssistantTurns });
      }
      currentStartMessageIndex = index;
      currentAssistantTurns = 0;
      continue;
    }
    if (message?.role === "assistant" && currentStartMessageIndex !== -1) currentAssistantTurns++;
  }

  if (currentStartMessageIndex !== -1) {
    windows.push({ startMessageIndex: currentStartMessageIndex, assistantTurns: currentAssistantTurns });
  }
  return windows;
}

function buildRetainedRoundsFromWindow(
  windows: readonly UserWindow[],
  retainedAssistantTurns: number,
): number[] {
  const nextRoundStartWindow = new Array<number>(windows.length).fill(-1);
  let endWindow = 0;
  let accumulatedAssistantTurns = 0;

  for (let startWindow = 0; startWindow < windows.length; startWindow++) {
    while (endWindow < windows.length && accumulatedAssistantTurns < retainedAssistantTurns) {
      accumulatedAssistantTurns += windows[endWindow]?.assistantTurns ?? 0;
      endWindow++;
    }
    if (accumulatedAssistantTurns >= retainedAssistantTurns) nextRoundStartWindow[startWindow] = endWindow;
    accumulatedAssistantTurns -= windows[startWindow]?.assistantTurns ?? 0;
  }

  const retainedRoundsFromWindow = new Array<number>(windows.length).fill(0);
  for (let startWindow = windows.length - 1; startWindow >= 0; startWindow--) {
    const nextWindow = nextRoundStartWindow[startWindow];
    retainedRoundsFromWindow[startWindow] = nextWindow === -1
      ? 0
      : 1 + (nextWindow < windows.length ? retainedRoundsFromWindow[nextWindow] ?? 0 : 0);
  }
  return retainedRoundsFromWindow;
}

function buildAgeCompressionEligibility(
  messages: readonly ToolResultMessageLike[],
  options: ToolCompressionOptions,
): boolean[] {
  const eligibility = new Array<boolean>(messages.length).fill(false);
  const windows = buildUserWindows(messages);
  if (windows.length === 0) return eligibility;

  const retainedRoundsFromWindow = buildRetainedRoundsFromWindow(windows, options.retainedAssistantTurns);
  const windowIndexByStartMessage = new Array<number>(messages.length).fill(-1);
  for (let windowIndex = 0; windowIndex < windows.length; windowIndex++) {
    windowIndexByStartMessage[windows[windowIndex]!.startMessageIndex] = windowIndex;
  }

  let nextUserWindow = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (nextUserWindow !== -1 && retainedRoundsFromWindow[nextUserWindow]! >= options.retainedUserMessageRounds) {
      eligibility[index] = true;
    }
    if (messages[index]?.role === "user") nextUserWindow = windowIndexByStartMessage[index] ?? nextUserWindow;
  }

  return eligibility;
}

function isFileContextResult(toolName: string, message: ToolResultMessageLike): boolean {
  // read/edit expose file-version context that becomes stale after a later
  // mutation. write acknowledgements remain timeline anchors and are never masked here.
  if (toolName === "read" || toolName === "edit") return message.isError !== true;
  return false;
}

function shouldMarkMutationPathsDirty(toolName: string): boolean {
  return toolName === "write" || toolName === "edit";
}

function placeholderForToolName(toolName: string): string {
  if (toolName === "write" || toolName === "edit") return WRITE_EDIT_OUTPUT_PLACEHOLDER;
  if (toolName === "shell") return BASH_OUTPUT_PLACEHOLDER;
  return GENERIC_TOOL_OUTPUT_PLACEHOLDER;
}

function maskMessage<T extends ToolResultMessageLike>(message: T, toolName: string): T {
  return {
    ...message,
    content: [{ type: "text" as const, text: placeholderForToolName(toolName) }],
  };
}

function isContextCompressionConfigured(config: ContextCompressionConfig | undefined): config is ContextCompressionConfig {
  if (!config) return false;
  const hasAgeTools = Array.isArray(config.tools) && config.tools.length > 0;
  const hasAnchorHygiene = config.anchorHygiene === true;
  return hasAgeTools || hasAnchorHygiene;
}

export function shouldApplyContextCompression(
  config: ContextCompressionConfig | undefined,
  providerId: string | undefined,
): boolean {
  if (!isContextCompressionConfigured(config)) return false;
  const enabled = config.enabledProviders;
  const normalized = providerId?.trim().toLowerCase() ?? "";
  if (!normalized) {
    return enabled === undefined;
  }
  if (enabled !== undefined) {
    const matchedEnabled = enabled.some((entry) => entry.trim().toLowerCase() === normalized);
    if (!matchedEnabled) return false;
  }
  const disabled = config.disabledProviders;
  if (disabled !== undefined && disabled.length > 0) {
    const matchedDisabled = disabled.some((entry) => entry.trim().toLowerCase() === normalized);
    if (matchedDisabled) return false;
  }
  return true;
}

export function applyContextCompressionToMessages<T extends ToolResultMessageLike>(
  messages: readonly T[],
  cwd: string,
  config?: ContextCompressionConfig,
  options?: ContextCompressionProjectionOptions,
): T[] {
  if (!isContextCompressionConfigured(config)) return messages as T[];
  const toolCalls = buildToolCallIndex(messages);
  const toolCompressionOptions = resolveToolCompressionOptions(config);
  const ageCompressionEligibility = toolCompressionOptions ? buildAgeCompressionEligibility(messages, toolCompressionOptions) : undefined;
  const skillRoots = buildSkillRoots(cwd, options);
  const dirtyFiles = new Set<string>();
  const anchorHygieneEnabled = isAnchorHygieneEnabled(config);
  let changed = false;
  const next = [...messages] as T[];

  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "toolResult") continue;

    const call = resolveToolCall(message, toolCalls);
    if (!call) continue;
    // Errors stay visible, and a failed edit/write does not invalidate older file context.
    if (message.isError === true) continue;
    // Apply shell compression rules to calls recorded before the rename, too.
    const toolName = call.toolName === "bash" ? "shell" : call.toolName;
    const paths = resolveInputPaths(call.input, cwd);
    const skillRead = toolName === "read" && paths.some((candidate) => isSkillReadPath(candidate, skillRoots));

    let reason: CompressionReason | undefined;
    if (anchorHygieneEnabled && paths.length > 0 && isAnchorHygieneToolName(toolName) && isFileContextResult(toolName, message) && paths.some((candidate) => dirtyFiles.has(candidate))) {
      reason = "file_changed_later";
    } else if (!skillRead && toolCompressionOptions?.toolNames.has(toolName) && ageCompressionEligibility?.[index]) {
      reason = "older_tool_output";
    }

    if (reason && !readJobStart(message.details)) {
      next[index] = maskMessage(message, toolName);
      changed = true;
    }

    if (shouldMarkMutationPathsDirty(toolName)) {
      for (const candidate of paths) dirtyFiles.add(candidate);
    }
  }

  return changed ? next : (messages as T[]);
}
