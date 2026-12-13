import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, parseFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_AGENT_NAME = "default";
const AGENTS_DIR = "agents";
const SYSTEM_PROMPT_FILE = "SYSTEM.md";

const VALID_THINKING_LEVELS = new Set<ReturnType<ExtensionAPI["getThinkingLevel"]>>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const AGENT_FRONTMATTER_FIELDS = new Set([
  "name",
  "description",
  "model",
  "thinkingLevel",
  "tools",
  "skills",
  "subagents",
]);

export type AgentThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

interface AgentFrontmatter {
  name?: unknown;
  description?: unknown;
  model?: unknown;
  thinkingLevel?: unknown;
  tools?: unknown;
  skills?: unknown;
  subagents?: unknown;
  [key: string]: unknown;
}

export interface AgentModelRef {
  provider: string;
  modelId: string;
}

export interface AgentRuntimeConfig {
  model?: AgentModelRef;
  thinkingLevel?: AgentThinkingLevel;
}

export interface AgentDefinition {
  name: string;
  description?: string;
  filePath: string;
  prompt?: string;
  model?: AgentModelRef;
  thinkingLevel?: AgentThinkingLevel;
  tools?: string[];
  skills?: string[];
  /** Agent names this agent may delegate to via the `task` tool. Empty/absent => cannot delegate. */
  subagents?: string[];
}

export interface AgentCatalog {
  agentDir: string;
  agents: AgentDefinition[];
  byName: Map<string, AgentDefinition>;
  diagnostics: string[];
}

export function loadAgentCatalog(agentDir = getAgentDir()): AgentCatalog {
  const diagnostics: string[] = [];
  const byName = new Map<string, AgentDefinition>();
  const agents: AgentDefinition[] = [];

  const defaultAgent = createDefaultAgentDefinition(agentDir);
  byName.set(defaultAgent.name, defaultAgent);
  agents.push(defaultAgent);

  const agentsDir = join(agentDir, AGENTS_DIR);
  const filePaths = listMarkdownFiles(agentsDir);
  for (const filePath of filePaths) {
    try {
      const agent = loadAgentFile(filePath);
      if (byName.has(agent.name)) {
        diagnostics.push(`pi-base agent warning: duplicate agent name "${agent.name}" at ${filePath}; ignoring this file.`);
        continue;
      }
      if (agent.tools?.includes("bash")) {
        diagnostics.push(`pi-base agent warning: Agent "${agent.name}": tool "bash" was renamed to "shell"; update its tools list.`);
      }
      if (agent.tools?.includes("jobs")) {
        diagnostics.push(`pi-base agent warning: Agent "${agent.name}": tool "jobs" was split into "job_list", "job_cancel", and "job_wait" and follows shell/task automatically; remove "jobs" from its tools list.`);
      }
      byName.set(agent.name, agent);
      agents.push(agent);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnostics.push(`pi-base agent warning: ${message}`);
    }
  }

  filterUnknownSubagents(byName, diagnostics);

  agents.sort((left, right) => {
    if (left.name === DEFAULT_AGENT_NAME) return -1;
    if (right.name === DEFAULT_AGENT_NAME) return 1;
    return left.name.localeCompare(right.name);
  });

  return { agentDir, agents, byName, diagnostics };
}

function filterUnknownSubagents(byName: Map<string, AgentDefinition>, diagnostics: string[]): void {
  const availableAgents = Array.from(byName.keys());
  for (const agent of byName.values()) {
    if (!agent.subagents?.length) continue;
    const validSubagents: string[] = [];
    const invalidSubagents: string[] = [];
    for (const subagentName of agent.subagents) {
      if (byName.has(subagentName)) validSubagents.push(subagentName);
      else invalidSubagents.push(subagentName);
    }
    if (invalidSubagents.length > 0) {
      const available = availableAgents.filter((name) => name !== agent.name).join(" / ") || "(no available agents)";
      diagnostics.push(
        `pi-base agent warning: agent "${agent.name}" declares unknown subagents [${invalidSubagents.join(", ")}]; available agents: ${available}. Ignoring the unknown entries.`,
      );
    }
    agent.subagents = validSubagents.length > 0 ? validSubagents : undefined;
  }
}

function createDefaultAgentDefinition(agentDir: string): AgentDefinition {
  return {
    name: DEFAULT_AGENT_NAME,
    description: "Use the configured or built-in prompt and settings.json defaults.",
    filePath: join(agentDir, SYSTEM_PROMPT_FILE),
  };
}

function loadAgentFile(filePath: string): AgentDefinition {
  const content = readFileSync(filePath, "utf8");
  const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);
  assertKnownAgentFrontmatterFields(frontmatter, filePath);
  const name = normalizeName(frontmatter.name, filePath);
  const description = normalizeDescription(frontmatter.description, filePath);
  const model = normalizeModel(frontmatter.model, filePath);
  const thinkingLevel = normalizeThinkingLevel(frontmatter.thinkingLevel, filePath);
  const tools = normalizeStringListField(frontmatter.tools, "tools", filePath);
  const skills = normalizeStringListField(frontmatter.skills, "skills", filePath);
  const subagents = normalizeStringListField(frontmatter.subagents, "subagents", filePath);
  if (name === DEFAULT_AGENT_NAME) {
    throw new Error(`agent file ${filePath} uses reserved name "${DEFAULT_AGENT_NAME}"`);
  }

  return {
    name,
    ...(description ? { description } : {}),
    filePath,
    ...(body.trim() ? { prompt: body.trim() } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(tools ? { tools } : {}),
    ...(skills ? { skills } : {}),
    ...(subagents ? { subagents } : {}),
  };
}

function assertKnownAgentFrontmatterFields(frontmatter: AgentFrontmatter, filePath: string): void {
  const unknownFields = Object.keys(frontmatter)
    .filter((field) => !AGENT_FRONTMATTER_FIELDS.has(field))
    .sort();
  if (unknownFields.length === 0) return;
  const fieldLabel = unknownFields.length === 1 ? "field" : "fields";
  throw new Error(`agent file ${filePath} has unknown frontmatter ${fieldLabel}: ${unknownFields.join(", ")}`);
}

function normalizeName(value: unknown, filePath: string): string {
  if (value === undefined) {
    throw new Error(`agent file ${filePath} is missing required frontmatter field "name"`);
  }
  const name = asTrimmedString(value);
  if (!name) {
    throw new Error(`agent file ${filePath} has an empty name`);
  }
  return name;
}

function normalizeDescription(value: unknown, filePath: string): string | undefined {
  if (value === undefined) return undefined;
  const description = asTrimmedString(value);
  if (!description) {
    throw new Error(`agent file ${filePath} has an empty description`);
  }
  return description;
}

function normalizeModel(value: unknown, filePath: string): AgentModelRef | undefined {
  if (value === undefined) return undefined;
  const raw = asTrimmedString(value);
  if (!raw) {
    throw new Error(`agent file ${filePath} has an empty model`);
  }
  const slashIndex = raw.indexOf("/");
  if (slashIndex <= 0 || slashIndex === raw.length - 1) {
    throw new Error(`agent file ${filePath} must use "provider/model" format for model`);
  }
  return {
    provider: raw.slice(0, slashIndex),
    modelId: raw.slice(slashIndex + 1),
  };
}

function normalizeThinkingLevel(value: unknown, filePath: string): AgentThinkingLevel | undefined {
  if (value === undefined) return undefined;
  const level = asTrimmedString(value);
  if (!level || !VALID_THINKING_LEVELS.has(level as AgentThinkingLevel)) {
    throw new Error(`agent file ${filePath} has invalid thinkingLevel "${String(value)}"`);
  }
  return level as AgentThinkingLevel;
}

function normalizeStringListField(value: unknown, fieldName: "tools" | "skills" | "subagents", filePath: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`agent file ${filePath} field "${fieldName}" must be an array of strings`);
  }

  const output: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const next = asTrimmedString(item);
    if (!next) {
      throw new Error(`agent file ${filePath} field "${fieldName}" contains an empty entry`);
    }
    if (seen.has(next)) continue;
    seen.add(next);
    output.push(next);
  }

  return output;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function listMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const output: string[] = [];
  walkMarkdownFiles(dir, output, new Set());
  output.sort((left, right) => left.localeCompare(right));
  return output;
}

function walkMarkdownFiles(dir: string, output: string[], visited: Set<string>): void {
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return;
  }
  if (visited.has(realDir)) return;
  visited.add(realDir);
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(fullPath, output, visited);
      continue;
    }
    if (entry.isSymbolicLink()) {
      try {
        const stats = statSync(fullPath);
        if (stats.isDirectory()) {
          walkMarkdownFiles(fullPath, output, visited);
          continue;
        }
        if (stats.isFile() && fullPath.endsWith(".md")) {
          output.push(fullPath);
        }
      } catch {
        continue;
      }
      continue;
    }
    if (entry.isFile() && fullPath.endsWith(".md")) {
      output.push(fullPath);
    }
  }
}
