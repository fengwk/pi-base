import { getCurrentTools, type Api, type Model, type SystemMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { DEFAULT_AGENT_NAME, type AgentCatalog, type AgentDefinition } from "./agent-catalog.js";
import type { ToolModelsConfig } from "./config.js";
import { JOB_TOOL_NAMES } from "./schemas/jobs.js";

export type RegisteredToolInfo = ReturnType<ExtensionAPI["getAllTools"]>[number];

export interface ToolPolicyOptions {
  /**
   * - "apply" (default): apply the full role policy (explicit allowlist or implicit origin,
   *   plus toolModels-managed tools and `task` when delegating). Used on role switch/start/tree.
   * - "constrain": treat the role policy as an authorization ceiling over `origin`, keeping only
   *   authorized tools already in `origin` plus explicitly sourced tools in `admit`.
   */
  mode?: "apply" | "constrain";
  /**
   * Explicitly sourced tools eligible for admission in "constrain" mode (still subject to agent
   * authorization, delegation capability, model eligibility, and declarability), such as newly
   * registered ceiling tools or tools previously hidden by pi-base's own `toolModels` veto.
   */
  admit?: ReadonlySet<string>;
  /**
   * Controls when runtime-owned job tools (`job_list`, `job_cancel`) may be derived
   * if absent from `origin`:
   * - `"always"` (default in `"apply"` mode): derive whenever `shell` or `task` is declared.
   * - `"on-admit"` (default in `"constrain"` mode): derive only when a job starter (`shell` or `task`)
   *   is newly admitted into `declared` (absent from `origin`), preserving explicit removals
   *   when existing starters stay unchanged or admitted candidates remain model-blocked.
   * - `"never"`: never add job tools when absent from `origin`.
   */
  deriveJobs?: "always" | "on-admit" | "never";
  /** Job management tools explicitly removed by a host/hook narrowing that must not be re-derived. */
  excludeJobTools?: ReadonlySet<string>;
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
  /** Declarable candidates authorized by the role/origin but hidden solely by `toolModels` on `model`. */
  modelBlocked: string[];
  callable: (name: string, nested?: boolean) => boolean;
  rules: ToolModelsConfig | undefined;
  missingJobTools: string[];
}

export interface BranchToolHistory {
  hasSystemMessage: boolean;
  lastSystemVerifiedImplicit: boolean;
  verifiedImplicitTools: readonly string[] | undefined;
  canMigrateLegacyBash: boolean;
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
  const mode = policyOptions.mode ?? "apply";
  const deriveJobs = policyOptions.deriveJobs ?? (mode === "apply" ? "always" : "on-admit");

  let authorized: Set<string> | undefined;
  if (agent.tools !== undefined) {
    authorized = new Set(agent.tools.filter((name) => !runtimeOwned.has(name)));
    for (const name of registered.keys()) {
      if (managed(name) && !runtimeOwned.has(name)) authorized.add(name);
    }
    if (canDelegateNow && taskToolName) authorized.add(taskToolName);
  }
  const canAuthorize = (name: string): boolean => {
    if (name === taskToolName) return Boolean(canDelegateNow && taskToolName);
    if (runtimeOwned.has(name)) return false;
    return !authorized || authorized.has(name);
  };

  const candidates = new Set<string>();
  if (mode === "apply") {
    for (const name of agent.tools ?? origin) {
      if (canAuthorize(name)) candidates.add(name);
    }
    for (const name of registered.keys()) {
      if (managed(name) && canAuthorize(name)) candidates.add(name);
    }
    if (canDelegateNow && taskToolName) candidates.add(taskToolName);
  } else {
    for (const name of origin) {
      if (canAuthorize(name)) candidates.add(name);
    }
    if (policyOptions.admit?.size) {
      for (const name of policyOptions.admit) {
        if (canAuthorize(name)) candidates.add(name);
      }
    }
  }
  // Native search can load deferred/codemode tools, but registration alone never declares them.
  const declarable = (name: string) => {
    const exposure = registered.get(name)?.exposure;
    return !exposure || exposure === "direct" || exposure === "model-only" || origin.includes(name);
  };
  const declared: string[] = [];
  const modelBlocked: string[] = [];
  for (const name of candidates) {
    if (!registered.has(name) || !declarable(name)) continue;
    if (isToolAllowedForModel(rules, name, model)) declared.push(name);
    else modelBlocked.push(name);
  }
  const starterNames = taskToolName ? ["shell", taskToolName] : ["shell", "task"];
  const hasDeclaredStarter = starterNames.some((name) => declared.includes(name));
  const hasNewlyAdmittedStarter = starterNames.some((name) => declared.includes(name) && !origin.includes(name));
  const canDeriveJobs = deriveJobs === "always"
    || (deriveJobs === "on-admit" && hasNewlyAdmittedStarter);
  const missingJobTools: string[] = [];
  for (const jobToolName of JOB_TOOL_NAMES) {
    const needsJobTool = runtimeOwned.has(jobToolName)
      && hasDeclaredStarter
      && !policyOptions.excludeJobTools?.has(jobToolName)
      && (origin.includes(jobToolName) || canDeriveJobs);
    if (!needsJobTool) continue;
    if (eligible(jobToolName) && declarable(jobToolName)) {
      // Keep the startup fallback's stable order; role changes append job tools after the chosen tools.
      let position = -1;
      if (!agent.tools && origin === defaultToolNames) {
        const defaultIndex = origin.indexOf(jobToolName);
        if (defaultIndex >= 0) {
          position = origin.slice(0, defaultIndex).filter((name) => declared.includes(name)).length;
        }
      }
      declared.splice(position < 0 ? declared.length : position, 0, jobToolName);
    } else {
      missingJobTools.push(jobToolName);
    }
  }
  const callable = (name: string, nested = false) => {
    if (!eligible(name) || (nested && registered.get(name)?.exposure === "model-only")) return false;
    if (runtimeOwned.has(name)) return declared.includes(name);
    // Implicit agents and native search may call allowed tools outside the direct declaration.
    return !authorized || authorized.has(name);
  };
  return { declared, modelBlocked, callable, rules, missingJobTools };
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
    // Once the branch records `shell`, its own history takes precedence over legacy `bash`.
    canMigrateLegacyBash: lastSystemVerifiedImplicit
      && verifiedImplicitTools?.includes("bash") === true
      && !systemMessages.some(({ toolsAdded, toolsRemoved }) =>
        toolsAdded?.some(({ name }) => name === "shell") || toolsRemoved?.some(({ name }) => name === "shell")),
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
