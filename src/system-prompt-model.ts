import { contentText } from "@earendil-works/pi-ai";
import type { BeforeAgentStartEvent, ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LoadedPiBaseSettings } from "./config.js";
import { isSessionDisposed, onSessionClose } from "./pi-session.js";

const GENERATED_PREFIX = "<model>\nYou are powered by the model ";
const GENERATED_SUFFIX = ").\n</model>";

function findMatchingOpenParen(text: string, closeIndex: number): number {
  let depth = 0;
  for (let i = closeIndex; i >= 0; i--) {
    const ch = text[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isPiModelDetails(details: string): boolean {
  if (details.startsWith("provider: ")) return details.length > "provider: ".length;
  if (details.startsWith("id: ")) {
    const providerIndex = details.lastIndexOf(", provider: ");
    return providerIndex > "id: ".length && providerIndex + ", provider: ".length < details.length;
  }
  return false;
}

function containsEarlierIdentitySentence(name: string): boolean {
  let searchFrom = 0;
  while (searchFrom < name.length) {
    const closeIndex = name.indexOf(").", searchFrom);
    if (closeIndex === -1) return false;
    const openIndex = findMatchingOpenParen(name, closeIndex);
    if (openIndex > 1 && name[openIndex - 1] === " " && isPiModelDetails(name.slice(openIndex + 1, closeIndex))) {
      return true;
    }
    searchFrom = closeIndex + 2;
  }
  return false;
}

// Pi records rendered sections, not their origin. Match only its identity template using balanced
// parentheses, never arbitrary <model> text in an extension's instructions, messages or tool results.
function generatedIdentity(section: string): boolean {
  if (!section.startsWith(GENERATED_PREFIX) || !section.endsWith(GENERATED_SUFFIX)) return false;
  const body = section.slice(GENERATED_PREFIX.length, -".\n</model>".length);
  if (body.includes("\n")) return false;
  const openIndex = findMatchingOpenParen(body, body.length - 1);
  if (openIndex <= 1 || body[openIndex - 1] !== " ") return false;
  const name = body.slice(0, openIndex - 1);
  if (!name || containsEarlierIdentitySentence(name)) return false;
  return isPiModelDetails(body.slice(openIndex + 1, -1));
}

type Messages = ContextWithSystemEvent["messages"];

export function stripModelSystemPromptSection(messages: Messages, explicit?: string): Messages {
  const output: Messages = [];
  let changed = false;
  let customActive = false;
  for (const message of messages) {
    if (message.role !== "system" || message.sections?.model === undefined) {
      output.push(message);
      continue;
    }
    const { model, ...sections } = message.sections;
    if (model !== null && (model === explicit || !generatedIdentity(model))) {
      customActive = true;
      output.push(message);
      continue;
    }
    // Providers replay section deltas. Switching back from a custom identity must remove
    // that override instead of leaving its previous value active or rewriting history.
    if (customActive) {
      output.push(model === null ? message : { ...message, sections: { ...sections, model: null } });
      changed ||= model !== null;
      customActive = false;
      continue;
    }
    changed = true;
    if (Object.keys(sections).length) {
      output.push({ ...message, sections });
    } else if (!output.length || contentText(message.content) || message.toolsAdded?.length || message.toolsRemoved?.length) {
      // Preserve the initial system slot, even when it no longer carries any text.
      const { sections: _removed, ...rest } = message;
      output.push(rest);
    }
  }
  return changed ? output : messages;
}

export function registerSystemPromptModelControl(
  pi: Pick<ExtensionAPI, "on">,
  loadSettings: (cwd: string, ctx?: ExtensionContext) => LoadedPiBaseSettings,
): void {
  // Later before_agent_start handlers can still change the shared prompt options.
  let prompt: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
  pi.on("before_agent_start", event => {
    if (isSessionDisposed(pi)) return;
    prompt = event.systemPromptOptions;
  });
  pi.on("agent_settled", () => { prompt = undefined; });
  onSessionClose(pi, () => { prompt = undefined; });
  pi.on("context_with_system", (event, ctx) => {
    if (isSessionDisposed(pi)) return;
    if (prompt?.forceSystemPrompt !== undefined || loadSettings(ctx.cwd, ctx).settings.systemPrompt?.includeModel !== false) return;
    const custom = prompt?.sections.model;
    const messages = stripModelSystemPromptSection(event.messages, custom ? `<model>\n${custom}\n</model>` : undefined);
    if (messages !== event.messages) return { messages };
  });
}
