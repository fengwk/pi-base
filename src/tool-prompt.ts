import { readFileSync } from "node:fs";
import { getCurrentSystemMessage, type SystemMessage } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";

const cache = new Map<string, string>();

export function loadToolDescription(name: string, replacements?: Record<string, string>): string {
  const key = JSON.stringify([name, replacements ?? {}]);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let text = readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), "utf8").trim();
  for (const [placeholder, value] of Object.entries(replacements ?? {})) {
    text = text.replaceAll(`\${${placeholder}}`, value);
  }
  cache.set(key, text);
  return text;
}

export function loadToolPromptSnippet(name: string, replacements?: Record<string, string>): string {
  const description = loadToolDescription(name, replacements);
  return description.split("\n").find((line) => line.trim().length > 0)?.trim() ?? name;
}

function normalizePromptGuidelines(guidelines: readonly string[] = []): string[] {
  return [...new Set(guidelines.map((guideline) => guideline.trim()).filter(Boolean))];
}

export function renderPromptGuidelines(guidelines: readonly string[]): string {
  return normalizePromptGuidelines(guidelines).map((guideline) => `- ${guideline}`).join("\n");
}

/** Update only the sections we own, leaving Pi's tool declarations and transcript untouched. */
export function projectToolPromptSections(
  messages: ContextWithSystemEvent["messages"],
  getChanges: (toolNames: readonly string[], current: SystemMessage["sections"]) => Record<string, string | null>,
): ContextWithSystemEvent["messages"] {
  const systemMessages = messages.filter((message): message is SystemMessage => message.role === "system");
  const lastSystem = systemMessages.at(-1);
  if (!lastSystem) return messages;
  const system = getCurrentSystemMessage(systemMessages);
  const changes = getChanges(system?.toolsAdded?.map((tool) => tool.name) ?? [], system?.sections);
  if (!Object.keys(changes).length) return messages;
  // Attach the update to the current system boundary so repeated requests don't add extra messages.
  const next = messages.slice();
  next[messages.lastIndexOf(lastSystem)] = { ...lastSystem, sections: { ...lastSystem.sections, ...changes } };
  return next;
}

/** In base.md each section's heading names the tool for that rule. */
export function renderBaseToolGuide(toolNames: readonly string[]): string {
  const available = new Set(toolNames);
  const [heading = "", ...sections] = loadToolDescription("base").split(/\r?\n## /);
  const rules = sections.flatMap((section) => {
    const [tool = "", ...lines] = section.split(/\r?\n/);
    return available.has(tool.trim()) ? [lines.join("\n").trim()] : [];
  });
  return rules.length > 0 ? `${heading.trim()}\n\n${rules.join("\n")}` : "";
}
