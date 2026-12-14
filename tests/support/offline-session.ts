import { afterEach, expect } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, VERSION,
  type AgentSession, type CustomMessageEntryDraft, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream, type AssistantMessage, type ToolCall, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import manifest from "../../package.json";

export type StepToolCall = {
  name: string;
  args?: ToolCall["arguments"];
  getArgs?: () => ToolCall["arguments"];
};

export type Step =
  | { text: string; stopReason?: "length"; wait?: Promise<void> }
  | { toolCall: string; args?: ToolCall["arguments"]; getArgs?: () => ToolCall["arguments"]; text?: string; wait?: Promise<void> }
  /** Never answers until the request is aborted. */
  | { block: true };

export type MultiToolStep = Step | { toolCalls: StepToolCall[]; text?: string; wait?: Promise<void> };

export interface Harness {
  session: AgentSession;
  pi: ExtensionAPI;
  requests: TranscriptContext[];
}

const roots = new Set<string>();
const active = new Set<AgentSession>();

export interface OfflineSessionOptions {
  /** Exercise SDK callers that prompt before binding extensions. */
  skipBind?: boolean;
  /** Override selected methods on Pi's default stub UI context and pass it through bindExtensions. */
  uiContext?: (defaultContext: ExtensionUIContext) => ExtensionUIContext;
  /** Use a real session file instead of SessionManager.inMemory(). */
  persistedSession?: boolean;
  /** Capture extension errors locally instead of failing the global afterEach assertion. */
  onExtensionError?: (error: unknown) => void;
}
export const cleanups: Array<() => void | Promise<void>> = [];

const afterEachErrors: unknown[] = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    for (const session of active) {
      try {
        await session.abort();
      } finally {
        session.dispose();
      }
    }
  } finally {
    active.clear();
    await Promise.all([...roots].map((path) => rm(path, { recursive: true, force: true })));
    roots.clear();
  }
});

afterEach(() => {
  // Extension handler failures surface through onError instead of failing the run.
  expect(afterEachErrors.splice(0)).toEqual([]);
});

const USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export async function setup(
  steps: MultiToolStep[], probe: (pi: ExtensionAPI) => void = () => undefined, mode?: ExtensionContext["mode"],
  options: OfflineSessionOptions = {},
): Promise<Harness> {
  expect(VERSION).toBe(manifest.devDependencies["@earendil-works/pi-coding-agent"]);
  const root = await mkdtemp(join(tmpdir(), "pi-boundary-contract-"));
  roots.add(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd);
  await mkdir(agentDir);

  const requests: TranscriptContext[] = [];
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true, allowModelNetwork: false,
  });
  runtime.registerProvider("contract", {
    api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
    models: [{
      id: "fake", name: "Fake", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000, maxTokens: 1000,
    }],
    streamSimple(model, context, options) {
      requests.push(structuredClone(context));
      // Running past the script is a test bug: end with an error instead of looping.
      const step: MultiToolStep = steps[requests.length - 1] ?? { text: "SCRIPT EXHAUSTED" };
      const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE };
      const stream = createAssistantMessageEventStream();
      if ("block" in step) {
        const partial: AssistantMessage = { ...base, content: [], stopReason: "stop", timestamp: Date.now() };
        stream.push({ type: "start", partial });
        const abort = () => {
          const error: AssistantMessage = { ...partial, stopReason: "aborted", errorMessage: "aborted" };
          stream.push({ type: "error", reason: "aborted", error });
        };
        if (options?.signal?.aborted) abort();
        else options?.signal?.addEventListener("abort", abort, { once: true });
        return stream;
      }
      const resolveArgs = (call: { args?: ToolCall["arguments"]; getArgs?: () => ToolCall["arguments"] }): ToolCall["arguments"] =>
        call.getArgs ? call.getArgs() : (call.args ?? {});
      const message = ("toolCalls" in step
        ? {
          ...base, stopReason: "toolUse", timestamp: Date.now(),
          content: [
            ...(step.text ? [{ type: "text" as const, text: step.text }] : []),
            ...step.toolCalls.map((call, idx) => ({
              type: "toolCall" as const,
              id: `call-${requests.length}-${idx + 1}`,
              name: call.name,
              arguments: resolveArgs(call),
            })),
          ],
        }
        : "toolCall" in step
          ? {
            ...base, stopReason: "toolUse", timestamp: Date.now(),
            content: [
              ...(step.text ? [{ type: "text" as const, text: step.text }] : []),
              { type: "toolCall", id: `call-${requests.length}`, name: step.toolCall, arguments: resolveArgs(step) },
            ],
          }
          : { ...base, stopReason: step.stopReason ?? "stop", timestamp: Date.now(), content: [{ type: "text", text: step.text }] }) satisfies AssistantMessage;
      stream.push({ type: "start", partial: message });
      const finish = () => stream.push({ type: "done", reason: message.stopReason, message });
      if ("wait" in step && step.wait) void step.wait.then(finish);
      else finish();
      return stream;
    },
  });

  let api: ExtensionAPI | undefined;
  const settingsManager = SettingsManager.create(cwd, agentDir);
  settingsManager.setProjectTrusted(false);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    extensionFactories: [{
      name: "probe",
      factory: (pi) => {
        api = pi;
        pi.registerTool({
          name: "noop", label: "noop", description: "Does nothing.", parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: "text", text: "noop ok" }], details: {} }),
        });
        probe(pi);
      },
    }],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);

  const sessionManager = options.persistedSession
    ? SessionManager.create(cwd, join(root, "sessions"))
    : SessionManager.inMemory(cwd);
  const created = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    model: runtime.getModel("contract", "fake")!, sessionManager,
  });
  active.add(created.session);
  // Applied after loading: a settings reload rebuilds the merged settings and drops earlier overrides.
  // keepRecentTokens 1 lets manual compaction summarize even this tiny transcript.
  settingsManager.applyOverrides({
    retry: { enabled: false },
    compaction: { enabled: false, keepRecentTokens: 1 },
  });
  created.session.extensionRunner.onError((error) => {
    if (options.onExtensionError) options.onExtensionError(error);
    else afterEachErrors.push(error);
  });
  const uiContext = options.uiContext?.(created.session.extensionRunner.getUIContext());
  if (!options.skipBind) await created.session.bindExtensions({ mode, ...(uiContext ? { uiContext } : {}) });
  return { session: created.session, pi: api!, requests };
}

export function draft(customType: string, text: string, details?: unknown): CustomMessageEntryDraft {
  return { type: "custom_message", customType, content: text, display: true, details };
}

export function lastMessages(request: TranscriptContext, count: number): Array<{ role: string; text: string }> {
  return request.messages.slice(-count).map((message) => ({ role: message.role, text: JSON.stringify(message) }));
}

export function customEntries(session: AgentSession, customType: string): Array<{ content?: unknown; details?: unknown }> {
  return session.sessionManager.getBranch()
    .filter((entry) => entry.type === "custom_message" && entry.customType === customType)
    .map((entry) => entry as { content?: unknown; details?: unknown });
}

export function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}
