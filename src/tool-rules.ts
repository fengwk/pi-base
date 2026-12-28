import { readFileSync } from "node:fs";
import { JOB_TOOL_NAMES } from "./schemas/jobs.js";
import { LSP_TOOL_NAMES } from "./schemas/lsp.js";
import { TASK_TOOL_NAME } from "./subagent/constants.js";

const FILE_TOOL_NAMES = ["read", "grep", "find", "edit", "write"] as const;

const CANONICAL_TOOL_ORDER = [
  ...FILE_TOOL_NAMES,
  "shell",
  ...LSP_TOOL_NAMES,
  TASK_TOOL_NAME,
  ...JOB_TOOL_NAMES,
] as const;

const CANONICAL_TOOL_RANK = new Map<string, number>(
  CANONICAL_TOOL_ORDER.map((name, index) => [name, index]),
);

export const SHELL_BACKGROUND_GUIDANCE = readFileSync(
  new URL("../prompts/shell-background.md", import.meta.url),
  "utf8",
).trim();

function formatOxfordList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function compareAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Deduplicate and sort declared tool names into a deterministic order so
 * `<rules>` stays byte-identical across runs for the same tool set.
 */
export function sortToolNamesDeterministically(names: readonly string[]): string[] {
  return [...new Set(names)].sort((left, right) => {
    const leftRank = CANONICAL_TOOL_RANK.get(left);
    const rightRank = CANONICAL_TOOL_RANK.get(right);
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
    if (leftRank !== undefined) return -1;
    if (rightRank !== undefined) return 1;
    return compareAscii(left, right);
  });
}

/**
 * Render the file-tools-over-shell rule from the declared tool set in fixed
 * canonical order, mentioning only tools that are currently available.
 */
export function renderFileToolsOverShellRule(declaredTools: ReadonlySet<string>): string | undefined {
  if (!declaredTools.has("shell")) return undefined;
  const present = FILE_TOOL_NAMES.filter((name) => declaredTools.has(name));
  if (present.length === 0) return undefined;

  const hasRead = declaredTools.has("read");
  const hasGrep = declaredTools.has("grep");
  const hasFind = declaredTools.has("find");
  const hasEdit = declaredTools.has("edit");
  const hasWrite = declaredTools.has("write");
  const hasInspect = hasRead || hasGrep || hasFind;
  const hasMutate = hasEdit || hasWrite;

  const actions: string[] = [];
  if (hasRead) actions.push("reading");
  if (hasGrep) actions.push("searching");
  else if (hasFind) actions.push("finding");
  if (hasEdit && hasWrite) actions.push("creating", "editing");
  else if (hasEdit) actions.push("editing");
  else if (hasWrite) actions.push(hasInspect ? "writing" : "creating or overwriting");

  const toolList = formatOxfordList(present.map((name) => `\`${name}\``));
  const shellAlternative = hasMutate ? "`shell` commands, scripts, or redirection" : "`shell` commands";
  const target = hasInspect ? "files" : "text files";
  const bulkException = hasMutate ? ", except for bulk changes across many files" : "";
  return `Use ${toolList} instead of ${shellAlternative} for ${formatOxfordList(actions)} ${target}${bulkException}.`;
}

/**
 * Render pi-base's built-in tool guidance rules in a fixed canonical order
 * derived purely from tool membership (independent of input array ordering).
 */
export function renderBuiltInToolRules(names: readonly string[]): string[] {
  const declared = new Set(names);
  const rules: string[] = [];
  const fileToolsRule = renderFileToolsOverShellRule(declared);
  if (fileToolsRule) rules.push(fileToolsRule);
  if (declared.has("shell")) rules.push(SHELL_BACKGROUND_GUIDANCE);
  return rules;
}
