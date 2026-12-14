import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  getCurrentSystemMessage,
  getCurrentTools,
  type AssistantMessage,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import piBaseExtension, { type PiBaseNotifyPayload } from "../index.js";
import { PI_BASE_AGENT_STATUS_KEY, PI_BASE_PERMISSION_STATUS_KEY } from "../src/yolo-footer.js";
import {
  loadRuntimePiBaseSettings,
  reloadRuntimePiBaseSettings,
  reportRuntimeSettingsWarnings,
  toggleRuntimeYolo,
} from "../src/runtime-settings.js";
import { createTempWorkspace } from "./helpers.js";

async function withIsolatedGlobalSettings<T>(run: () => Promise<T> | T): Promise<T> {
  const previous = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  const root = await createTempWorkspace();
  process.env.PI_BASE_GLOBAL_SETTINGS_PATH = join(root, "global-pi-base.json");
  await writeFile(process.env.PI_BASE_GLOBAL_SETTINGS_PATH, JSON.stringify({}), "utf8");
  try {
    return await run();
  } finally {
    reloadRuntimePiBaseSettings();
    if (previous === undefined) {
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    } else {
      process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previous;
    }
  }
}

async function writeProjectSettings(root: string, settings: unknown): Promise<void> {
  await mkdir(join(root, ".pi"), { recursive: true });
  await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify(settings), "utf8");
}

describe("runtime settings", () => {
  it.each([
    ["malformed JSON", "{", /Invalid pi-base settings/],
    ["invalid render shape", '{"render":[]}', /render must be an object/],
    ["unknown setting", '{"render":{"collapsedToolResultLines":-1},"extra":true}', /settings\.extra/],
    ["unknown render option", '{"render":{"collapsedToolResultLines":-1,"extra":true}}', /render\.extra/],
  ])("does not recover from %s", async (_name, contents, message) => {
    // Only invalid values of recognized display options can use the fallback.
    const root = await createTempWorkspace();
    try {
      await mkdir(join(root, ".pi"));
      await writeFile(join(root, ".pi", "pi-base.json"), contents, "utf8");
      expect(() => loadRuntimePiBaseSettings(root)).toThrow(message);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps /yolo runtime-only until a scoped reload rereads project settings", async () => {
    // Intent: /yolo mutates the in-memory runtime snapshot; /reload for the
    // project must discard that override and return to file-backed settings.
    await withIsolatedGlobalSettings(async () => {
      const root = await createTempWorkspace();
      await writeProjectSettings(root, { yolo: false });

      expect(loadRuntimePiBaseSettings(root).settings.yolo).toBe(false);
      expect(toggleRuntimeYolo(root)).toBe(true);
      expect(loadRuntimePiBaseSettings(root).settings.yolo).toBe(true);

      reloadRuntimePiBaseSettings(root);

      expect(loadRuntimePiBaseSettings(root).settings.yolo).toBe(false);
    });
  });

  it("clears every cached scope on global reload", async () => {
    // Intent: extension reload calls the global form, so all project snapshots
    // must be refreshed rather than only the current cwd.
    await withIsolatedGlobalSettings(async () => {
      const first = await createTempWorkspace();
      const second = await createTempWorkspace();
      await writeProjectSettings(first, { yolo: false });
      await writeProjectSettings(second, { yolo: false });

      expect(toggleRuntimeYolo(first)).toBe(true);
      expect(toggleRuntimeYolo(second)).toBe(true);

      reloadRuntimePiBaseSettings();

      expect(loadRuntimePiBaseSettings(first).settings.yolo).toBe(false);
      expect(loadRuntimePiBaseSettings(second).settings.yolo).toBe(false);
    });
  });

  it("shares YOLO within the same (agentDir, cwd) scope while isolating across cwd and scoped reload", async () => {
    // Intent: YOLO remains process-local per (agentDir, cwd); different spellings of one cwd share
    // the snapshot, whereas another cwd keeps its own snapshot and survives scoped reload of the first.
    await withIsolatedGlobalSettings(async () => {
      const cwdA = await createTempWorkspace();
      const cwdB = await createTempWorkspace();
      await writeProjectSettings(cwdA, { yolo: false });
      await writeProjectSettings(cwdB, { yolo: false });

      expect(toggleRuntimeYolo(cwdA)).toBe(true);
      expect(loadRuntimePiBaseSettings(join(cwdA, ".")).settings.yolo).toBe(true);
      expect(loadRuntimePiBaseSettings(cwdB).settings.yolo).toBe(false);

      expect(toggleRuntimeYolo(cwdB)).toBe(true);
      reloadRuntimePiBaseSettings(cwdA);
      expect(loadRuntimePiBaseSettings(cwdA).settings.yolo).toBe(false);
      expect(loadRuntimePiBaseSettings(cwdB).settings.yolo).toBe(true);
    });
  });

  it("keys cache, env override, and warning deduplication by (agentDir, cwd)", async () => {
    // Intent: SDK custom agentDirs and PI_BASE_GLOBAL_SETTINGS_PATH overrides must never cross-contaminate
    // cached settings or suppress warnings in a distinct (agentDir, cwd) scope.
    const previousGlobal = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    const root = await createTempWorkspace();
    const agentA = join(root, "agent-a");
    const agentB = join(root, "agent-b");
    const overrideGlobal = join(root, "override-global.json");
    const cwd = join(root, "project");
    await Promise.all([mkdir(agentA, { recursive: true }), mkdir(agentB, { recursive: true }), mkdir(cwd, { recursive: true })]);
    await writeFile(join(agentA, "pi-base.json"), JSON.stringify({ defaultAgent: "alpha", render: { collapsedToolResultLines: -1 } }), "utf8");
    await writeFile(join(agentB, "pi-base.json"), JSON.stringify({ defaultAgent: "beta", render: { collapsedToolResultLines: -1 } }), "utf8");
    await writeFile(overrideGlobal, JSON.stringify({ defaultAgent: "from-env" }), "utf8");
    await writeProjectSettings(cwd, { yolo: false, render: { collapsedToolResultMaxChars: -2 } });

    try {
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      reloadRuntimePiBaseSettings();

      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.defaultAgent).toBe("alpha");
      expect(loadRuntimePiBaseSettings(cwd, agentB).settings.defaultAgent).toBe("beta");

      // YOLO is scoped per (agentDir, cwd).
      expect(toggleRuntimeYolo(cwd, agentA)).toBe(true);
      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.yolo).toBe(true);
      expect(loadRuntimePiBaseSettings(cwd, agentB).settings.yolo).toBe(false);

      // Warning deduplication follows the same (agentDir, cwd) scope.
      const warningsA: string[] = [];
      const warningsB: string[] = [];
      reportRuntimeSettingsWarnings(cwd, (msg) => warningsA.push(msg), agentA);
      reportRuntimeSettingsWarnings(cwd, (msg) => warningsA.push(msg), agentA);
      expect(warningsA.filter((w) => w.includes("collapsedToolResultMaxChars"))).toHaveLength(1);

      reportRuntimeSettingsWarnings(cwd, (msg) => warningsB.push(msg), agentB);
      expect(warningsB.filter((w) => w.includes("collapsedToolResultMaxChars"))).toHaveLength(1);

      // Scoped reload resets cache and warning dedup only for (agentA, cwd).
      reloadRuntimePiBaseSettings(cwd, agentA);
      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.yolo).toBe(false);
      reportRuntimeSettingsWarnings(cwd, (msg) => warningsA.push(msg), agentA);
      expect(warningsA.filter((w) => w.includes("collapsedToolResultMaxChars"))).toHaveLength(2);
      reportRuntimeSettingsWarnings(cwd, (msg) => warningsB.push(msg), agentB);
      expect(warningsB.filter((w) => w.includes("collapsedToolResultMaxChars"))).toHaveLength(1);

      // Explicit env override takes precedence without leaking stale cache.
      process.env.PI_BASE_GLOBAL_SETTINGS_PATH = overrideGlobal;
      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.defaultAgent).toBe("from-env");
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.defaultAgent).toBe("alpha");
    } finally {
      reloadRuntimePiBaseSettings();
      if (previousGlobal === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobal;
    }
  });

  it("applies custom SDK agentDir/pi-base.json across the full production extension pipeline", async () => {
    // Intent: when an SDK host passes a custom agentDir to DefaultResourceLoader, pi-base must read
    // <agentDir>/pi-base.json (not PI_CODING_AGENT_DIR) for permission, YOLO, toolModels, defaultAgent,
    // systemPrompt, compactionModel, contextCompression, notify, subagent, LSP, render, and startup warnings.
    const previousGlobal = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const root = await createTempWorkspace();
    const defaultAgentDir = join(root, "default-agent");
    const customAgentDir = join(root, "custom-agent");
    const cwd = join(root, "project");
    const binDir = join(root, "bin");
    const fakeLsp = join(binDir, "fake-ts-lsp");
    await Promise.all([
      mkdir(join(defaultAgentDir, "agents"), { recursive: true }),
      mkdir(join(customAgentDir, "agents"), { recursive: true }),
      mkdir(join(cwd, "src"), { recursive: true }),
      mkdir(binDir, { recursive: true }),
    ]);
    await writeFile(fakeLsp, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
    await writeFile(
      join(cwd, "src", "demo.ts"),
      [
        "export const line1 = 'alpha';",
        "export const line2 = 'beta';",
        "export const line3 = 'gamma';",
        "export const line4 = 'delta';",
        "export const line5 = 'epsilon';",
        "export const line6 = 'zeta';",
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      join(customAgentDir, "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Custom agentDir reviewer\nsubagents: [reviewer]\n---\nReview carefully.\n",
      "utf8",
    );
    await writeFile(
      join(defaultAgentDir, "agents", "wrong.md"),
      "---\nname: wrong\ndescription: Wrong default agentDir agent\n---\nWrong.\n",
      "utf8",
    );
    // Conflicting settings in PI_CODING_AGENT_DIR prove the custom agentDir wins end-to-end.
    await writeFile(
      join(defaultAgentDir, "pi-base.json"),
      JSON.stringify({
        defaultAgent: "wrong",
        yolo: true,
        permission: { read: "allow", write: "allow" },
        systemPrompt: { includeModel: true },
        notify: { permissionAsked: false, agentEnd: false },
      }),
      "utf8",
    );
    await writeFile(
      join(customAgentDir, "pi-base.json"),
      JSON.stringify({
        defaultAgent: "reviewer",
        yolo: false,
        permission: { read: "deny", write: "ask" },
        toolModels: { grep: ["other-provider/*"] },
        systemPrompt: { includeModel: false },
        compactionModel: "sdk-agentdir/compact",
        compactionThinkingLevel: "low",
        contextCompression: { anchorHygiene: true },
        notify: { permissionAsked: true, agentEnd: true },
        subagent: { maxDepth: 2, maxTurns: 17 },
        lsp: { servers: { ts: { command: [fakeLsp], extensions: [".ts"] } } },
        render: { collapsedToolResultLines: { read: 2 }, collapsedToolResultMaxChars: { read: 60 } },
      }),
      "utf8",
    );

    const USAGE = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    type ScriptStep = { text: string } | { toolCall: string; args: ToolCall["arguments"] };
    const primarySteps: ScriptStep[] = [
      { toolCall: "read", args: { path: "src/demo.ts" } },
      { toolCall: "write", args: { path: "src/out.txt", content: "hello\n" } },
      { text: "prompt1 done" },
      { toolCall: "read", args: { path: "src/demo.ts" } },
      {
        toolCall: "edit",
        args: { path: "src/demo.ts", edits: [{ old_string: "alpha", new_string: "ALPHA" }] },
      },
      { text: "prompt2 done" },
    ];
    let primaryIndex = 0;
    const primaryRequests: TranscriptContext[] = [];
    const compactRequests: Array<{ modelId: string; reasoning?: unknown }> = [];
    const notifications: PiBaseNotifyPayload[] = [];
    const uiWarnings: string[] = [];
    const uiStatuses = new Map<string, string | undefined>();
    let selectCalls = 0;
    const registeredTools = new Map<string, any>();
    const registeredCommands = new Map<string, any>();

    try {
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      process.env.PI_CODING_AGENT_DIR = defaultAgentDir;
      reloadRuntimePiBaseSettings();

      const runtime = await ModelRuntime.create({
        authPath: join(customAgentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: join(customAgentDir, "models-store.json"),
        refreshOnCreate: true,
        allowModelNetwork: false,
      });
      runtime.registerProvider("sdk-agentdir", {
        api: "openai-completions",
        apiKey: "local-test-only",
        baseUrl: "http://invalid.local",
        models: [
          {
            id: "primary", name: "Primary", reasoning: true, input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100_000, maxTokens: 1_000,
          },
          {
            id: "compact", name: "Compact", reasoning: true, input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100_000, maxTokens: 1_000,
          },
        ],
        streamSimple(model, context, options) {
          const stream = createAssistantMessageEventStream();
          const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE };
          if (model.id === "compact") {
            compactRequests.push({ modelId: model.id, reasoning: options?.reasoning });
            const msg: AssistantMessage = {
              ...base, stopReason: "stop", timestamp: Date.now(),
              content: [{ type: "text", text: "Compacted via custom agentDir model." }],
            };
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: "stop", message: msg });
            return stream;
          }
          primaryRequests.push(structuredClone(context));
          const step = primarySteps[primaryIndex++] ?? { text: "exhausted" };
          const msg: AssistantMessage = "toolCall" in step
            ? {
              ...base, stopReason: "toolUse", timestamp: Date.now(),
              content: [{ type: "toolCall", id: `call-${primaryIndex}`, name: step.toolCall, arguments: step.args }],
            }
            : { ...base, stopReason: "stop", timestamp: Date.now(), content: [{ type: "text", text: step.text }] };
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
          return stream;
        },
      });

      const settingsManager = SettingsManager.create(cwd, customAgentDir);
      settingsManager.setProjectTrusted(false);
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir: customAgentDir,
        settingsManager,
        noContextFiles: true,
        noSkills: true,
        noPromptTemplates: true,
        extensionFactories: [{
          name: "pi-base",
          factory: (pi: ExtensionAPI) => {
            const origRegisterTool = pi.registerTool.bind(pi);
            const origRegisterCommand = pi.registerCommand.bind(pi);
            const wrappedPi = new Proxy(pi, {
              get(target, prop, receiver) {
                if (prop === "registerTool") {
                  return (tool: any) => {
                    registeredTools.set(tool.name, tool);
                    return origRegisterTool(tool);
                  };
                }
                if (prop === "registerCommand") {
                  return (name: string, cmd: any) => {
                    registeredCommands.set(name, cmd);
                    return origRegisterCommand(name, cmd);
                  };
                }
                const value = Reflect.get(target, prop, receiver);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
            piBaseExtension(wrappedPi, {
              notify: {
                sendNotification: async (payload) => {
                  notifications.push(payload);
                },
              },
            });
          },
        }],
      });
      await resourceLoader.reload();
      expect(resourceLoader.getExtensions().errors).toEqual([]);

      const { session } = await createAgentSession({
        cwd,
        agentDir: customAgentDir,
        settingsManager,
        resourceLoader,
        modelRuntime: runtime,
        model: runtime.getModel("sdk-agentdir", "primary")!,
        sessionManager: SessionManager.inMemory(cwd),
      });
      settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } });

      const extensionErrors: unknown[] = [];
      try {
        await session.bindExtensions({
          mode: "tui",
          uiContext: {
            ...session.extensionRunner.getUIContext(),
            select: async () => {
              selectCalls += 1;
              return "Yes";
            },
            notify(message, type) {
              if (type === "warning") uiWarnings.push(message);
            },
            setStatus(key, value) {
              uiStatuses.set(key, value);
            },
          },
          onError: (err) => extensionErrors.push(err),
        });

        // 1. defaultAgent + toolModels + subagent maxDepth + initial yolo=false
        expect(uiStatuses.get(PI_BASE_AGENT_STATUS_KEY)).toContain("agent:reviewer");
        expect(uiStatuses.get(PI_BASE_PERMISSION_STATUS_KEY)).toBeUndefined();
        expect(session.getActiveToolNames()).not.toContain("grep");
        expect(session.getActiveToolNames()).toContain("task");

        // 2. Prompt 1: permission.read=deny, permission.write=ask, systemPrompt.includeModel=false,
        //    subagent.maxTurns=17, notify.permissionAsked & notify.agentEnd.
        await session.prompt("run first turn");
        const firstSystem = getCurrentSystemMessage(primaryRequests[0]!.messages);
        expect(firstSystem?.sections?.model).toBeUndefined();
        const task = getCurrentTools(primaryRequests[0]!.messages).find(({ name }) => name === "task");
        expect(task?.description).toContain("Default `max_turns` on dispatch or resume: 17.");
        expect(firstSystem?.sections?.subagents).not.toContain("max_turns");

        const firstToolResults = primaryRequests[2]!.messages.filter((m) => m.role === "toolResult");
        const readDenied = firstToolResults.find((m) => m.toolName === "read");
        expect(readDenied?.isError).toBe(true);
        expect(JSON.stringify(readDenied?.content)).toContain("Permission denied for read");
        expect(JSON.stringify(readDenied?.content)).toContain(join(customAgentDir, "pi-base.json"));

        expect(selectCalls).toBe(1);
        expect(notifications.map((n) => n.kind)).toEqual(["permission.requested", "session.completed"]);

        // 3. Toggle /yolo -> updates scoped custom agentDir snapshot shared by write renderCall and permission guard.
        const writeTool = registeredTools.get("write");
        const longWriteArgs = { path: "src/big.txt", content: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") };
        const fullWritePreview = writeTool.renderCall(
          longWriteArgs,
          {},
          { cwd, argsComplete: true, isPartial: true, expanded: false },
        ).render(120).join("\n");
        expect(fullWritePreview).toContain("line 19");

        const yoloCmd = registeredCommands.get("yolo");
        await yoloCmd.handler("", session.extensionRunner.createContext());
        expect(uiStatuses.get(PI_BASE_PERMISSION_STATUS_KEY)).toContain("YOLO");

        const collapsedWritePreview = writeTool.renderCall(
          longWriteArgs,
          {},
          { cwd, argsComplete: true, isPartial: true, expanded: false },
        ).render(120).join("\n");
        expect(collapsedWritePreview).toContain("more lines, 20 total");

        // 4. Prompt 2 under YOLO: read succeeds with LSP support from custom agentDir,
        //    then edit dirties src/demo.ts so contextCompression (anchorHygiene) masks the prior read.
        await session.prompt("run second turn");
        const afterReadToolResult = primaryRequests[4]!.messages
          .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "read")
          .at(-1);
        const readText = JSON.stringify(afterReadToolResult?.content);
        expect(afterReadToolResult?.isError).not.toBe(true);
        expect(readText).toContain("lsp: supported (ts)");

        const afterEditReadResult = primaryRequests[5]!.messages
          .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "read")
          .at(-1);
        expect(JSON.stringify(afterEditReadResult?.content)).toContain("[context compression: older tool output omitted.]");

        // 5. render collapse config from custom agentDir/pi-base.json applies to read.renderResult.
        const readTool = registeredTools.get("read");
        const renderedCollapsed = readTool.renderResult(
          { content: [{ type: "text", text: "1|alpha\n2|beta\n3|gamma\n4|delta\n5|epsilon\n6|zeta" }] },
          { expanded: false },
          {},
          { cwd },
        ).render(120).join("\n");
        expect(renderedCollapsed).toContain("more lines");

        // 6. compactionModel + compactionThinkingLevel from custom agentDir/pi-base.json.
        const compacted = await session.compact();
        expect(compacted.summary).toContain("Compacted via custom agentDir model.");
        expect(compactRequests.length).toBeGreaterThan(0);
        expect(compactRequests.every((req) => req.modelId === "compact" && req.reasoning === "low")).toBe(true);

        // 7. session_start warning reporting on reload for invalid render setting in custom agentDir/pi-base.json.
        await writeFile(
          join(customAgentDir, "pi-base.json"),
          JSON.stringify({ render: { collapsedToolResultLines: -1 } }),
          "utf8",
        );
        await session.reload();
        expect(uiWarnings.some((w) => w.includes("Ignoring render settings at") && w.includes(customAgentDir))).toBe(true);
        expect(extensionErrors).toEqual([]);
      } finally {
        try {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        } finally {
          session.dispose();
        }
      }
    } finally {
      reloadRuntimePiBaseSettings();
      if (previousGlobal === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobal;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("preserves explicit PI_BASE_GLOBAL_SETTINGS_PATH precedence over custom SDK agentDir/pi-base.json", async () => {
    // Intent: even when DefaultResourceLoader provides a custom agentDir, an explicit
    // PI_BASE_GLOBAL_SETTINGS_PATH environment override must continue to take precedence.
    const previousGlobal = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    const root = await createTempWorkspace();
    const customAgentDir = join(root, "custom-agent");
    const envGlobalPath = join(root, "env-override-pi-base.json");
    const cwd = join(root, "project");
    await Promise.all([mkdir(customAgentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
    await writeFile(join(cwd, "note.txt"), "hello world\n", "utf8");
    await writeFile(
      join(customAgentDir, "pi-base.json"),
      JSON.stringify({ permission: { read: "deny" }, systemPrompt: { includeModel: false } }),
      "utf8",
    );
    await writeFile(
      envGlobalPath,
      JSON.stringify({ permission: { read: "allow" }, systemPrompt: { includeModel: true } }),
      "utf8",
    );

    const USAGE = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const requests: TranscriptContext[] = [];
    let stepIndex = 0;

    try {
      process.env.PI_BASE_GLOBAL_SETTINGS_PATH = envGlobalPath;
      reloadRuntimePiBaseSettings();

      const runtime = await ModelRuntime.create({
        authPath: join(customAgentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: join(customAgentDir, "models-store.json"),
        refreshOnCreate: true,
        allowModelNetwork: false,
      });
      runtime.registerProvider("env-precedence", {
        api: "openai-completions",
        apiKey: "local-test-only",
        baseUrl: "http://invalid.local",
        models: [{
          id: "fake", name: "Fake", reasoning: false, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000, maxTokens: 1_000,
        }],
        streamSimple(model, context) {
          requests.push(structuredClone(context));
          const stream = createAssistantMessageEventStream();
          const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE };
          const msg: AssistantMessage = stepIndex++ === 0
            ? {
              ...base, stopReason: "toolUse", timestamp: Date.now(),
              content: [{ type: "toolCall", id: "call-read", name: "read", arguments: { path: "note.txt" } }],
            }
            : { ...base, stopReason: "stop", timestamp: Date.now(), content: [{ type: "text", text: "ok" }] };
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
          return stream;
        },
      });

      const settingsManager = SettingsManager.create(cwd, customAgentDir);
      settingsManager.setProjectTrusted(false);
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir: customAgentDir,
        settingsManager,
        noContextFiles: true,
        noSkills: true,
        noPromptTemplates: true,
        extensionFactories: [{ name: "pi-base", factory: piBaseExtension }],
      });
      await resourceLoader.reload();
      expect(resourceLoader.getExtensions().errors).toEqual([]);

      const { session } = await createAgentSession({
        cwd,
        agentDir: customAgentDir,
        settingsManager,
        resourceLoader,
        modelRuntime: runtime,
        model: runtime.getModel("env-precedence", "fake")!,
        sessionManager: SessionManager.inMemory(cwd),
      });
      settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });

      try {
        await session.bindExtensions({ mode: "print" });
        await session.prompt("read note");
        expect(getCurrentSystemMessage(requests[0]!.messages)?.sections?.model).toContain("Fake");
        const readResult = requests[1]!.messages.find(
          (m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "read",
        );
        expect(readResult?.isError).not.toBe(true);
        expect(JSON.stringify(readResult?.content)).toContain("hello world");
      } finally {
        try {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        } finally {
          session.dispose();
        }
      }
    } finally {
      reloadRuntimePiBaseSettings();
      if (previousGlobal === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobal;
    }
  });

  it("enforces custom SDK agentDir settings even in an unbound headless session without bindExtensions", async () => {
    // Intent: observePiSessions binds at _bindExtensionCore, so even SDK hosts that call session.prompt()
    // without bindExtensions() must honor <agentDir>/pi-base.json for permission, toolModels, and systemPrompt.
    const previousGlobal = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    const root = await createTempWorkspace();
    const customAgentDir = join(root, "unbound-agent");
    const cwd = join(root, "project");
    await Promise.all([mkdir(customAgentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
    await writeFile(join(cwd, "secret.txt"), "top secret\n", "utf8");
    await writeFile(
      join(customAgentDir, "pi-base.json"),
      JSON.stringify({
        permission: { read: "deny" },
        toolModels: { grep: ["other-provider/*"] },
        systemPrompt: { includeModel: false },
      }),
      "utf8",
    );

    const USAGE = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const requests: TranscriptContext[] = [];
    let stepIndex = 0;

    try {
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      reloadRuntimePiBaseSettings();

      const runtime = await ModelRuntime.create({
        authPath: join(customAgentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: join(customAgentDir, "models-store.json"),
        refreshOnCreate: true,
        allowModelNetwork: false,
      });
      runtime.registerProvider("unbound-sdk", {
        api: "openai-completions",
        apiKey: "local-test-only",
        baseUrl: "http://invalid.local",
        models: [{
          id: "fake", name: "Fake", reasoning: false, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000, maxTokens: 1_000,
        }],
        streamSimple(model, context) {
          requests.push(structuredClone(context));
          const stream = createAssistantMessageEventStream();
          const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE };
          const steps = [
            { toolCall: "read", args: { path: "secret.txt" } },
            { text: "done" },
          ] as const;
          const step = steps[stepIndex++] ?? { text: "exhausted" };
          const msg: AssistantMessage = "toolCall" in step
            ? {
              ...base, stopReason: "toolUse", timestamp: Date.now(),
              content: [{ type: "toolCall", id: `call-${stepIndex}`, name: step.toolCall, arguments: step.args }],
            }
            : { ...base, stopReason: "stop", timestamp: Date.now(), content: [{ type: "text", text: step.text }] };
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
          return stream;
        },
      });

      const settingsManager = SettingsManager.create(cwd, customAgentDir);
      settingsManager.setProjectTrusted(false);
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir: customAgentDir,
        settingsManager,
        noContextFiles: true,
        noSkills: true,
        noPromptTemplates: true,
        extensionFactories: [{ name: "pi-base", factory: piBaseExtension }],
      });
      await resourceLoader.reload();

      const { session } = await createAgentSession({
        cwd,
        agentDir: customAgentDir,
        settingsManager,
        resourceLoader,
        modelRuntime: runtime,
        model: runtime.getModel("unbound-sdk", "fake")!,
        sessionManager: SessionManager.inMemory(cwd),
      });
      settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });

      try {
        // Deliberately skip bindExtensions() to test the unbound SDK path.
        await session.prompt("inspect files");
        expect(getCurrentSystemMessage(requests[0]!.messages)?.sections?.model).toBeUndefined();
        expect(session.getActiveToolNames()).not.toContain("grep");
        const readResult = requests[1]!.messages.find(
          (m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "read",
        );
        expect(readResult?.isError).toBe(true);
        expect(JSON.stringify(readResult?.content)).toContain("Permission denied for read");
        expect(JSON.stringify(readResult?.content)).toContain(join(customAgentDir, "pi-base.json"));
      } finally {
        session.dispose();
      }
    } finally {
      reloadRuntimePiBaseSettings();
      if (previousGlobal === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobal;
    }
  });

  it.each(["default", "wrapped-without-policy", "wrapped-with-policy"] as const)(
    "enforces documented SDK ResourceLoader agentDir boundary (%s)",
    async (loaderKind) => {
      // Intent: P0-2 Round 3 — DefaultResourceLoader exposes agentDir automatically; a custom
      // delegating ResourceLoader does not expose agentDir on its public interface and falls back
      // to process agentDir unless the host supplies options.contextFilePolicy.
      const previousGlobal = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      const root = await createTempWorkspace();
      const processAgentDir = join(root, "process-agent");
      const customAgentDir = join(root, "custom-agent");
      const cwd = join(root, "project");
      await Promise.all([
        mkdir(processAgentDir, { recursive: true }),
        mkdir(customAgentDir, { recursive: true }),
        mkdir(cwd, { recursive: true }),
      ]);
      await writeFile(join(cwd, "sample.txt"), "boundary-sample\n", "utf8");
      await writeFile(join(processAgentDir, "pi-base.json"), JSON.stringify({ permission: { read: "allow" } }), "utf8");
      await writeFile(join(customAgentDir, "pi-base.json"), JSON.stringify({ permission: { read: "deny" } }), "utf8");

      const USAGE = {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      const requests: TranscriptContext[] = [];
      let stepIndex = 0;

      try {
        delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
        process.env.PI_CODING_AGENT_DIR = processAgentDir;
        reloadRuntimePiBaseSettings();

        const runtime = await ModelRuntime.create({
          authPath: join(customAgentDir, "auth.json"),
          modelsPath: null,
          modelsStorePath: join(customAgentDir, "models-store.json"),
          refreshOnCreate: true,
          allowModelNetwork: false,
        });
        runtime.registerProvider("loader-boundary", {
          api: "openai-completions",
          apiKey: "local-test-only",
          baseUrl: "http://invalid.local",
          models: [{
            id: "fake", name: "Fake", reasoning: false, input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100_000, maxTokens: 1_000,
          }],
          streamSimple(model, context) {
            requests.push(structuredClone(context));
            const stream = createAssistantMessageEventStream();
            const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE };
            const steps = [
              { toolCall: "read", args: { path: "sample.txt" } },
              { text: "done" },
            ] as const;
            const step = steps[stepIndex++] ?? { text: "exhausted" };
            const msg: AssistantMessage = "toolCall" in step
              ? {
                ...base, stopReason: "toolUse", timestamp: Date.now(),
                content: [{ type: "toolCall", id: `call-${stepIndex}`, name: step.toolCall, arguments: step.args }],
              }
              : { ...base, stopReason: "stop", timestamp: Date.now(), content: [{ type: "text", text: step.text }] };
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
            return stream;
          },
        });

        const settingsManager = SettingsManager.create(cwd, customAgentDir);
        settingsManager.setProjectTrusted(false);
        const realLoader = new DefaultResourceLoader({
          cwd,
          agentDir: customAgentDir,
          settingsManager,
          noContextFiles: true,
          noSkills: true,
          noPromptTemplates: true,
          extensionFactories: [{
            name: "pi-base",
            factory: (api) => piBaseExtension(
              api,
              loaderKind === "wrapped-with-policy"
                ? { contextFilePolicy: { agentDir: customAgentDir, noContextFiles: true } }
                : {},
            ),
          }],
        });
        await realLoader.reload();
        expect(realLoader.getExtensions().errors).toEqual([]);
        const resourceLoader = loaderKind === "default"
          ? realLoader
          : (Object.fromEntries(
            Object.getOwnPropertyNames(DefaultResourceLoader.prototype)
              .filter((k) => k !== "constructor" && typeof (realLoader as unknown as Record<string, unknown>)[k] === "function")
              .map((k) => [k, ((realLoader as unknown as Record<string, (...a: unknown[]) => unknown>)[k]!).bind(realLoader)]),
          ) as unknown as DefaultResourceLoader);

        const { session } = await createAgentSession({
          cwd,
          agentDir: customAgentDir,
          settingsManager,
          resourceLoader,
          modelRuntime: runtime,
          model: runtime.getModel("loader-boundary", "fake")!,
          sessionManager: SessionManager.inMemory(cwd),
        });
        settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });

        try {
          await session.bindExtensions({ mode: "print" });
          await session.prompt("read sample");
          const readResult = requests[1]!.messages.find(
            (m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "read",
          );
          if (loaderKind === "wrapped-without-policy") {
            expect(readResult?.isError).not.toBe(true);
            expect(JSON.stringify(readResult?.content)).toContain("boundary-sample");
          } else {
            expect(readResult?.isError).toBe(true);
            expect(JSON.stringify(readResult?.content)).toContain("Permission denied for read");
            expect(JSON.stringify(readResult?.content)).toContain(join(customAgentDir, "pi-base.json"));
          }
        } finally {
          try {
            await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          } finally {
            session.dispose();
          }
        }
      } finally {
        reloadRuntimePiBaseSettings();
        if (previousGlobal === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
        else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobal;
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      }
    },
  );
});
