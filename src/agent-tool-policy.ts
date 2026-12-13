import { getCurrentTools, type Api, type Model, type SystemMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { DEFAULT_AGENT_NAME, type AgentCatalog, type AgentDefinition } from "./agent-catalog.js";
import type { ToolModelsConfig } from "./config.js";

export type RegisteredToolInfo = ReturnType<ExtensionAPI["getAllTools"]>[number];

export interface ToolPolicyOptions {
  /** Include toolModels-managed tools absent from origin (transitions/model changes). */
  includeManaged?: boolean;
  /** Inject `task` automatically for delegating agents even if absent from origin. */
  injectTask?: boolean;
  /**
   * Treat an explicit `agent.tools` allowlist as an authorization ceiling over `origin`
   * rather than expanding `origin` back to the full allowlist.
   */
  respectOrigin?: boolean;
  /**
   * Tools that may still be admitted from an explicit agent's ceiling even when `respectOrigin`
   * is enabled and the tool is absent from `origin` (e.g. late-registered tools).
   */
  admitFromCeiling?: ReadonlySet<string>;
  /**
   * Tools already registered at Run start that were filtered out before the Run began;
   * never re-expand them when absent from `origin`, while still keeping them if `origin` includes them.
   */
  excludeFromExpansion?: ReadonlySet<string>;
}

export interface ToolPolicyInput {
  agent: Pick<AgentDefinition, "tools" | "subagents">;
  availableTools: readonly RegisteredToolInfo[];
  model: Model<Api> | undefined;
  origin: readonly string[];
  rules: ToolModelsConfig | undefined;
  runtimeOwned: ReadonlySet<string>;
  taskToolName?: string;
  canDelegateNow: boolean;
  defaultToolNames?: readonly string[];
  policyOptions?: ToolPolicyOptions;
}

export interface ToolPolicyResult {
  declared: string[];
  callable: (name: string, nested?: boolean) => boolean;
  rules: ToolModelsConfig | undefined;
  missingJobs: boolean;
}

export interface BranchToolHistory {
  hasSystemMessage: boolean;
  lastSystemVerifiedImplicit: boolean;
  verifiedImplicitTools: readonly string[] | undefined;
}

export interface BranchHistoryEntry {
  type?: string;
  customType?: string;
  data?: { name?: unknown };
  message?: { role?: string };
}

export function getAvailableTools(
  allTools: readonly RegisteredToolInfo[],
  isToolActivatable?: (tool: RegisteredToolInfo) => boolean,
): RegisteredToolInfo[] {
  return allTools.filter((tool) => tool.exposure !== "hidden" && (isToolActivatable?.(tool) ?? true));
}

export function getDeclarableToolNames(availableTools: readonly RegisteredToolInfo[]): string[] {
  return availableTools
    .filter(({ exposure }) => !exposure || exposure === "direct" || exposure === "model-only")
    .map(({ name }) => name);
}

export function evaluateAgentToolPolicy({
  agent,
  availableTools,
  model,
  origin,
  rules,
  runtimeOwned,
  taskToolName,
  canDelegateNow,
  defaultToolNames,
  policyOptions = {},
}: ToolPolicyInput): ToolPolicyResult {
  const registered = new Map(availableTools.map((tool) => [tool.name, tool]));
  const eligible = (name: string) => registered.has(name) && isToolAllowedForModel(rules, name, model);
  const managed = (name: string) => Boolean(rules && Object.hasOwn(rules, name));
  const respectOrigin = policyOptions.respectOrigin === true;
  const excluded = policyOptions.excludeFromExpansion;
  const isExcluded = (name: string) => Boolean(excluded?.has(name));
  const includeManaged = (agent.tools !== undefined && !respectOrigin) || policyOptions.includeManaged !== false;
  const injectTask = (agent.tools !== undefined && !respectOrigin) || policyOptions.injectTask !== false;

  let authorized: Set<string> | undefined;
  if (agent.tools !== undefined) {
    authorized = new Set(agent.tools.filter((name) => !runtimeOwned.has(name)));
    for (const name of registered.keys()) {
      if (managed(name) && !runtimeOwned.has(name)) authorized.add(name);
    }
    if (canDelegateNow && taskToolName) authorized.add(taskToolName);
  }

  const candidates = new Set<string>();
  if (agent.tools !== undefined && !respectOrigin) {
    for (const name of agent.tools) {
      if (runtimeOwned.has(name)) continue;
      if (isExcluded(name) && !origin.includes(name)) continue;
      candidates.add(name);
    }
  } else {
    for (const name of origin) {
      if (runtimeOwned.has(name)) continue;
      if (authorized && !authorized.has(name)) continue;
      candidates.add(name);
    }
  }
  if (includeManaged) {
    for (const name of registered.keys()) {
      if (!managed(name) || runtimeOwned.has(name)) continue;
      if (isExcluded(name) && !origin.includes(name)) continue;
      candidates.add(name);
    }
  }
  if (canDelegateNow && taskToolName
    && (origin.includes(taskToolName) || (injectTask && !isExcluded(taskToolName)))) {
    candidates.add(taskToolName);
  }
  if (authorized && policyOptions.admitFromCeiling?.size) {
    for (const name of authorized) {
      if (runtimeOwned.has(name)) continue;
      if (policyOptions.admitFromCeiling.has(name)) candidates.add(name);
    }
  }
  // Native search can load deferred/codemode tools, but registration alone never declares them.
  const declarable = (name: string) => {
    const exposure = registered.get(name)?.exposure;
    return !exposure || exposure === "direct" || exposure === "model-only" || origin.includes(name);
  };
  const declared = [...candidates].filter((name) => eligible(name) && declarable(name));
  const needsJobs = runtimeOwned.has("jobs")
    && (!isExcluded("jobs") || origin.includes("jobs"))
    && (declared.includes("shell") || declared.includes("task"));
  if (needsJobs && eligible("jobs") && declarable("jobs")) {
    // Keep the startup fallback's stable order; role changes append jobs after the chosen tools.
    const position = !agent.tools && origin === defaultToolNames ? origin.indexOf("jobs") : -1;
    declared.splice(position < 0 ? declared.length : position, 0, "jobs");
  }
  const callable = (name: string, nested = false) => {
    if (!eligible(name) || (nested && registered.get(name)?.exposure === "model-only")) return false;
    if (runtimeOwned.has(name)) return declared.includes(name);
    // Implicit agents and native search may call allowed tools outside the direct declaration.
    return !authorized || authorized.has(name);
  };
  return { declared, callable, rules, missingJobs: needsJobs && !declared.includes("jobs") };
}

export function sameTools(active: readonly string[], expected: readonly string[]): boolean {
  const names = new Set(active);
  return active.length === expected.length && expected.every((name) => names.has(name));
}

export function sameOrderedTools(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

export function inspectBranchToolHistory(
  entries: readonly BranchHistoryEntry[],
  catalog: Pick<AgentCatalog, "byName">,
  agentStateEntry: string,
): BranchToolHistory {
  let branchAgentName = DEFAULT_AGENT_NAME;
  const systemMessages: SystemMessage[] = [];
  let lastSystemVerifiedImplicit = false;
  let verifiedImplicitTools: string[] | undefined;

  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === agentStateEntry) {
      const requestedName = typeof entry.data?.name === "string" ? entry.data.name.trim() : "";
      branchAgentName = requestedName || DEFAULT_AGENT_NAME;
      continue;
    }
    if (entry.type === "message" && entry.message?.role === "system") {
      systemMessages.push(entry.message as SystemMessage);
      const agent = catalog.byName.get(branchAgentName);
      const verifiedImplicit = agent !== undefined && agent.tools === undefined;
      lastSystemVerifiedImplicit = verifiedImplicit;
      if (verifiedImplicit) {
        verifiedImplicitTools = getCurrentTools(systemMessages).map((tool) => tool.name);
      }
    }
  }
  return {
    hasSystemMessage: systemMessages.length > 0,
    lastSystemVerifiedImplicit,
    verifiedImplicitTools,
  };
}

export function isToolAllowedForModel(
  rules: ToolModelsConfig | undefined,
  name: string,
  model: Model<Api> | undefined,
): boolean {
  if (!rules || !Object.hasOwn(rules, name)) return true;
  if (!model) return false;
  const modelName = `${model.provider}/${model.id}`;
  return rules[name].some((pattern) => matchesNamePattern(pattern, modelName));
}

export function filterVisibleSkills(skills: Skill[], allowedSkillNames: readonly string[] | undefined): Skill[] {
  if (allowedSkillNames === undefined) return skills;
  return skills.filter((skill) => allowedSkillNames.some((pattern) => matchesNamePattern(pattern, skill.name)));
}

/** `*` matches zero or more characters; all other pattern characters are literal. */
export function matchesNamePattern(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name;
  const regex = pattern.replace(/[|\\{}()[\]^$+?.]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${regex}$`).test(name);
}

export function findUnknownAllowlistEntries(
  configuredNames: readonly string[] | undefined,
  field: "tools" | "skills",
  knownNames: readonly string[],
): string[] {
  if (configuredNames === undefined) return [];
  const known = new Set(knownNames);
  return configuredNames.filter((name) => (field === "skills"
    ? !knownNames.some((knownName) => matchesNamePattern(name, knownName))
    : !known.has(name)));
}

/** Matches Pi `formatSkillsForPrompt`: skills marked disable-model-invocation stay CLI-only. */
export function skillsRenderableInPrompt(skills: Skill[]): Skill[] {
  return skills.filter((skill) => !skill.disableModelInvocation);
}
