import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { DEPTH_ENTRY, ROOT_SESSION_ENTRY, rootSessionEntryData } from "../src/subagent/depth.js";
import { PI_BASE_MODULE_INSTANCE_MARKER, PI_BASE_MODULE_INSTANCE_TOKEN } from "../src/subagent/runner.js";

const CURRENT_PI_BASE_EXTENSION_ENTRY = resolve(fileURLToPath(new URL("../index.ts", import.meta.url)));

const mocked = vi.hoisted(() => ({
  readdirSync: vi.fn(),
  createAgentSession: vi.fn(),
  getAgentDir: vi.fn(() => "/agent-home"),
  sessionManagerCreate: vi.fn(),
  sessionManagerOpen: vi.fn(),
  settingsManagerCreate: vi.fn(),
  settingsManagerSetProjectTrusted: vi.fn(),
  loaderReload: vi.fn(async () => undefined),
  loaderOptions: vi.fn(),
  mcpFactory: vi.fn(),
  codemodeFactory: vi.fn(),
  toolSearchFactory: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readdirSync: mocked.readdirSync,
  };
});

vi.mock("@earendil-works/pi-coding-agent", () => ({
  createAgentSession: mocked.createAgentSession,
  createMcpExtension: () => mocked.mcpFactory,
  createCodemodeExtension: () => mocked.codemodeFactory,
  createToolSearchExtension: () => mocked.toolSearchFactory,
  DefaultResourceLoader: class {
    constructor(options: unknown) { mocked.loaderOptions(options); }
    reload = mocked.loaderReload;
  },
  getAgentDir: mocked.getAgentDir,
  SessionManager: {
    create: mocked.sessionManagerCreate,
    open: mocked.sessionManagerOpen,
  },
  SettingsManager: {
    create: mocked.settingsManagerCreate,
  },
}));

function fakeManager(sessionId = "child-session") {
  return {
    appendCustomEntry: vi.fn(),
    appendModelChange: vi.fn(),
    appendThinkingLevelChange: vi.fn(),
    buildSessionContext: vi.fn(() => ({ messages: [{}] })),
    getSessionId: () => sessionId,
    getBranch: () => [],
  };
}

function loadedExtensions(
  resolvedPath = CURRENT_PI_BASE_EXTENSION_ENTRY,
  moduleToken: object = PI_BASE_MODULE_INSTANCE_TOKEN,
) {
  return {
    extensions: [{
      resolvedPath,
      tools: new Map([["task", { definition: { [PI_BASE_MODULE_INSTANCE_MARKER]: moduleToken } }]]),
    }],
  };
}

function fakeSession(
  messages: Array<{
    role?: string;
    provider?: string;
    model?: string;
    content?: Array<{ type?: string; text?: string }>;
  }> = [
    { role: "assistant", content: [{ type: "toolCall" }, { type: "text", text: "final answer" }] },
  ],
  model: { provider: string; id: string } = { provider: "provider", id: "model" },
) {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  return {
    sessionManager: { getSessionId: () => mocked.sessionManagerCreate.mock.results.at(-1)?.value?.getSessionId() ?? mocked.sessionManagerOpen.mock.results.at(-1)?.value?.getSessionId(),
      getBranch: () => messages.map((message, id) => ({ id, type: "message", message })) },
    agent: { finishTurn: vi.fn(async () => undefined) },
    bindExtensions: vi.fn(async () => undefined),
    prompt: vi.fn(async () => undefined),
    steer: vi.fn(async () => "queued" as const),
    messages,
    model,
    thinkingLevel: "high",
    subscribe: vi.fn((listener: (event: AgentSessionEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    emit: (event: AgentSessionEvent) => {
      for (const listener of listeners) listener(event);
    },
    abort: vi.fn(),
    extensionRunner: { emit: vi.fn(async () => undefined) },
    dispose: vi.fn(),
  };
}

function fakeCtx(
  cwd = "/work/repo",
  sessionId = "parent-session",
  entries: Array<{ type: string; customType?: string; data?: unknown }> = [],
) {
  return {
    cwd,
    isProjectTrusted: () => false,
    model: { provider: "provider", id: "model" },
    modelRegistry: {
      find: vi.fn(),
      hasConfiguredAuth: vi.fn(() => false),
      isUsingOAuth: vi.fn(() => false),
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => entries,
    },
  } as any;
}

beforeEach(() => {
  mocked.readdirSync.mockReset();
  mocked.createAgentSession.mockReset();
  mocked.getAgentDir.mockClear();
  mocked.sessionManagerCreate.mockReset();
  mocked.sessionManagerOpen.mockReset();
  mocked.settingsManagerCreate.mockReset();
  mocked.settingsManagerSetProjectTrusted.mockReset();
  mocked.loaderOptions.mockClear();
  mocked.loaderReload.mockClear();
  mocked.settingsManagerCreate.mockReturnValue({
    setProjectTrusted: mocked.settingsManagerSetProjectTrusted,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("createRealSubagentFactory", () => {
  it("persists agent/depth/root metadata before binding an isolated child session", async () => {
    // Intent: after extension identity is verified, children must carry enough persisted metadata
    // for prompt rebuilding, depth limits, and root-owned permission relay before session_start.
    // Prompt-entry notification is unrelated to this metadata check, so the child gets a no-op callback.
    const { createRealSubagentFactory, subagentSessionDir } = await import("../src/subagent/runner.js");
    const session = fakeSession();
    const manager = fakeManager("child-1");
    mocked.createAgentSession.mockResolvedValue({ session, extensionsResult: loadedExtensions() });
    mocked.sessionManagerCreate.mockReturnValue(manager);

    const ctx = fakeCtx("/work/repo", "parent-session", [
      { type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData("root-7") },
    ]);
    const factory = createRealSubagentFactory();
    const child = await factory.spawn({ ctx, agentType: "worker", childDepth: 3 });

    expect(mocked.sessionManagerCreate).toHaveBeenCalledWith("/work/repo", subagentSessionDir("/work/repo"));
    expect(manager.appendCustomEntry).toHaveBeenNthCalledWith(1, "pi-base-agent-state", { name: "worker" });
    expect(manager.appendCustomEntry).toHaveBeenNthCalledWith(2, DEPTH_ENTRY, { depth: 3 });
    expect(manager.appendCustomEntry).toHaveBeenNthCalledWith(3, ROOT_SESSION_ENTRY, { rootSessionId: "root-7" });
    expect(manager.appendCustomEntry.mock.invocationCallOrder[0]).toBeLessThan(session.bindExtensions.mock.invocationCallOrder[0]);
    expect(session.bindExtensions).toHaveBeenCalledWith({});
    expect(session.prompt).not.toHaveBeenCalled();
    // Intent: a handled prompt with no persisted user entry cannot start a job.
    await expect(child.prompt("go", () => {})).rejects.toThrow("The subagent session did not receive the prompt.");
    expect(mocked.loaderOptions).toHaveBeenCalledWith({
      cwd: "/work/repo",
      agentDir: "/agent-home",
      settingsManager: mocked.settingsManagerCreate.mock.results[0].value,
      extensionFactories: [
        { name: "codemode", factory: mocked.codemodeFactory, builtin: true, replaceable: true },
        { name: "tool-search", factory: mocked.toolSearchFactory, builtin: true, replaceable: true },
        { name: "mcp", factory: mocked.mcpFactory, builtin: true, replaceable: true },
      ],
    });
    expect(mocked.loaderReload.mock.invocationCallOrder[0]).toBeLessThan(mocked.createAgentSession.mock.invocationCallOrder[0]);
    expect(mocked.settingsManagerSetProjectTrusted).toHaveBeenCalledWith(false);
    expect(session.prompt).toHaveBeenCalledWith("go", { expandPromptTemplates: false });
    expect(session.steer).not.toHaveBeenCalled();
    expect(child.collect()).toEqual({ report: undefined, toolCount: 0 });
    expect(child.view?.getThinkingLevel?.()).toBe("high");
    child.abort();
    expect(session.abort).toHaveBeenCalledTimes(1);
    await child.dispose();
    expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
    expect(session.dispose).toHaveBeenCalledTimes(1);
    await child.dispose();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("disables native context discovery when the parent opts out", async () => {
    // Intent: a child must not re-add project rules skipped by the parent.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    mocked.createAgentSession.mockResolvedValue({ session: fakeSession(), extensionsResult: loadedExtensions() });
    mocked.sessionManagerCreate.mockReturnValue(fakeManager());
    const child = await createRealSubagentFactory({
      getContextFilePolicy: () => ({ agentDir: "/sdk-agent-home", noContextFiles: true }),
    }).spawn({
      ctx: fakeCtx(), agentType: "worker", childDepth: 2,
    });
    expect(mocked.loaderOptions).toHaveBeenCalledWith(expect.objectContaining({
      agentDir: "/sdk-agent-home", noContextFiles: true,
    }));
    await child.dispose();
  });

  it("retains parallel tool results until source-ordered messages become visible", async () => {
    // Intent: a transcript panel opened between parallel tool completions needs the final result
    // even though Pi delays all source-ordered toolResult messages until every sibling finishes.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    const session = fakeSession([]);
    mocked.createAgentSession.mockResolvedValue({ session, extensionsResult: loadedExtensions() });
    mocked.sessionManagerCreate.mockReturnValue(fakeManager("parallel-child"));

    const child = await createRealSubagentFactory().spawn({
      ctx: fakeCtx(),
      agentType: "worker",
      childDepth: 2,
    });
    session.emit({
      type: "tool_execution_start",
      toolCallId: "call-a",
      toolName: "task",
      args: { prompt: "A" },
    });
    session.emit({
      type: "tool_execution_start",
      toolCallId: "call-b",
      toolName: "task",
      args: { prompt: "B" },
    });
    session.emit({
      type: "tool_execution_end",
      toolCallId: "call-a",
      toolName: "task",
      result: { content: [{ type: "text", text: "A complete" }], details: undefined },
      isError: false,
    });

    expect(child.view?.getActiveTools().map((tool) => tool.toolCallId)).toEqual(["call-b"]);
    expect(child.view?.getCompletedTools()).toEqual([{
      toolCallId: "call-a",
      result: { content: [{ type: "text", text: "A complete" }], details: undefined },
      isError: false,
    }]);
    expect(child.view?.getMessages()).toEqual([]);

    session.emit({
      type: "tool_execution_end",
      toolCallId: "call-b",
      toolName: "task",
      result: { content: [{ type: "text", text: "B failed" }], details: undefined },
      isError: true,
    });
    expect(child.view?.getActiveTools()).toEqual([]);
    expect(child.view?.getCompletedTools().map((tool) => [tool.toolCallId, tool.isError])).toEqual([
      ["call-a", false],
      ["call-b", true],
    ]);
    expect(child.view?.getMessages()).toEqual([]);

    const messageA = {
      role: "toolResult",
      toolCallId: "call-a",
      toolName: "task",
      content: [{ type: "text", text: "A complete" }],
      details: undefined,
      isError: false,
      timestamp: 1,
    } satisfies Extract<AgentSessionEvent, { type: "message_end" }>["message"];
    session.messages.push(messageA);
    session.emit({ type: "message_end", message: messageA });
    expect(child.view?.getCompletedTools().map((tool) => tool.toolCallId)).toEqual(["call-b"]);
    expect(child.view?.getMessages()).toEqual([messageA]);

    const messageB = {
      role: "toolResult",
      toolCallId: "call-b",
      toolName: "task",
      content: [{ type: "text", text: "B failed" }],
      details: undefined,
      isError: true,
      timestamp: 2,
    } satisfies Extract<AgentSessionEvent, { type: "message_end" }>["message"];
    session.messages.push(messageB);
    session.emit({ type: "message_end", message: messageB });
    expect(child.view?.getCompletedTools()).toEqual([]);
    expect(child.view?.getMessages()).toEqual([messageA, messageB]);
    await child.dispose();
  });

  it("rejects a symlinked path that would load a second pi-base module instance", async () => {
    // Intent: Pi/Jiti keys its module cache by load-path string. Even when a symlink reaches this
    // checkout, accepting it would split process-local registries and permission hosts.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    const root = await mkdtemp(join(tmpdir(), "pi-base-extension-identity-"));
    const checkoutLink = join(root, "pi-base-link");
    await symlink(dirname(CURRENT_PI_BASE_EXTENSION_ENTRY), checkoutLink, process.platform === "win32" ? "junction" : "dir");
    const session = fakeSession();
    const manager = fakeManager("symlinked-child");
    mocked.createAgentSession.mockResolvedValue({
      session,
      extensionsResult: loadedExtensions(join(checkoutLink, "index.ts"), {}),
    });
    mocked.sessionManagerCreate.mockReturnValue(manager);

    await expect(createRealSubagentFactory().spawn({
      ctx: fakeCtx(),
      agentType: "worker",
      childDepth: 2,
    })).rejects.toThrow(/did not reuse this pi-base module instance/);

    expect(manager.appendCustomEntry).not.toHaveBeenCalled();
    expect(session.bindExtensions).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no pi-base extension", loadedExtensions().extensions.slice(0, 0)],
    ["the same path from a reloaded module instance", loadedExtensions(CURRENT_PI_BASE_EXTENSION_ENTRY, {}).extensions],
    ["the current marker at a different load path", loadedExtensions("/old/pi-base/index.ts").extensions],
  ])("fails fast and disposes when the child loader contains %s", async (_caseName, extensions) => {
    // Intent: source-only or stale package discovery must never run a child without this exact
    // pi-base module instance, and startup failure must release the partially-created session.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    const session = fakeSession();
    const manager = fakeManager("unbound-child");
    mocked.createAgentSession.mockResolvedValue({ session, extensionsResult: { extensions } });
    mocked.sessionManagerCreate.mockReturnValue(manager);

    const factory = createRealSubagentFactory();
    await expect(factory.spawn({ ctx: fakeCtx(), agentType: "worker", childDepth: 2 })).rejects.toThrow(
      /did not reuse this pi-base module instance.*source-only `pi -e`/,
    );
    expect(manager.appendCustomEntry).not.toHaveBeenCalled();
    expect(session.bindExtensions).not.toHaveBeenCalled();
    expect(session.extensionRunner.emit).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("does not mutate a persisted session when resume fails the extension identity check", async () => {
    // Intent: fail-fast must leave resumable agent/depth/model metadata unchanged when the child
    // cannot load this pi-base checkout.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    const session = fakeSession();
    const manager = fakeManager("guarded-resume");
    mocked.readdirSync.mockReturnValue(["agent_guarded-resume.jsonl"]);
    mocked.sessionManagerOpen.mockReturnValue(manager);
    mocked.createAgentSession.mockResolvedValue({ session, extensionsResult: { extensions: [] } });

    await expect(createRealSubagentFactory().resume({
      ctx: fakeCtx(),
      sessionId: "guarded-resume",
      agentType: "reviewer",
      childDepth: 4,
    })).rejects.toThrow(/did not reuse this pi-base module instance/);

    expect(manager.appendCustomEntry).not.toHaveBeenCalled();
    expect(manager.appendModelChange).not.toHaveBeenCalled();
    expect(manager.appendThinkingLevelChange).not.toHaveBeenCalled();
    expect(session.bindExtensions).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("creates a new child with the target agent model and thinking level before binding", async () => {
    // Intent: a new subagent must not be initialized with the parent model and switched later.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    const session = fakeSession();
    const targetModel = { provider: "target-provider", id: "target-model" };
    const ctx = fakeCtx();
    ctx.modelRegistry.find.mockReturnValue(targetModel);
    ctx.modelRegistry.hasConfiguredAuth.mockReturnValue(true);
    mocked.createAgentSession.mockResolvedValue({ session, extensionsResult: loadedExtensions() });
    mocked.sessionManagerCreate.mockReturnValue(fakeManager("configured-child"));

    const factory = createRealSubagentFactory({
      resolveAgentRuntimeConfig: () => ({
        model: { provider: "target-provider", modelId: "target-model" },
        thinkingLevel: "high",
      }),
    });
    await factory.spawn({ ctx, agentType: "worker", childDepth: 2 });

    expect(mocked.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      model: targetModel,
      thinkingLevel: "high",
    }));
    expect(session.bindExtensions).toHaveBeenCalledWith({});
    expect(session.prompt).not.toHaveBeenCalled();
  });

  it.each([2, 0, undefined])("uses the effective child retry setting after loader reload (%s)", async (maxRetries) => {
    // Intent: reload must not erase the child override or change provider, project, or main-session settings.
    const { DefaultResourceLoader, SettingsManager } = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>("@earendil-works/pi-coding-agent");
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    const root = await mkdtemp(join(tmpdir(), "pi-base-child-retries-"));
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      await mkdir(agentDir);
      await mkdir(join(cwd, ".pi"), { recursive: true });
      await writeFile(join(agentDir, "settings.json"), JSON.stringify({ retry: { maxRetries: 10, provider: { maxRetries: 8 } } }));
      await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 12345 }));
      const main = SettingsManager.create(cwd, agentDir);
      main.setProjectTrusted(true);
      mocked.settingsManagerCreate.mockImplementation((cwd: string, dir: string) => SettingsManager.create(cwd, dir));
      mocked.loaderReload.mockImplementationOnce(async () => {
        await new DefaultResourceLoader({ ...mocked.loaderOptions.mock.lastCall![0], extensionFactories: [] }).reload();
      });
      mocked.createAgentSession.mockResolvedValue({ session: fakeSession(), extensionsResult: loadedExtensions() });
      mocked.sessionManagerCreate.mockReturnValue(fakeManager("retry-child"));

      const child = await createRealSubagentFactory({
        getContextFilePolicy: () => ({ agentDir, noContextFiles: true }),
        ...(maxRetries === undefined ? {} : { resolveModelMaxRetries: () => maxRetries }),
      }).spawn({ ctx: { ...fakeCtx(cwd), isProjectTrusted: () => true }, agentType: "worker", childDepth: 2 });
      await child.dispose();

      expect(mocked.settingsManagerCreate).toHaveBeenCalledWith(cwd, agentDir);
      const settings: ReturnType<typeof SettingsManager.create> = mocked.createAgentSession.mock.calls[0]?.[0].settingsManager;
      expect(settings).toBe(mocked.loaderOptions.mock.lastCall?.[0].settingsManager);
      expect(settings).not.toBe(main);
      expect(settings.getRetrySettings().maxRetries).toBe(maxRetries ?? 10);
      expect(settings.getProviderRetrySettings().maxRetries).toBe(8);
      expect(settings.getHttpIdleTimeoutMs()).toBe(12345);
      expect(main.getRetrySettings().maxRetries).toBe(10);
      expect(main.getProviderRetrySettings().maxRetries).toBe(8);
      await main.reload();
      expect(main.getRetrySettings().maxRetries).toBe(10);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("disposes a child session when extension binding fails", async () => {
    // Intent: a child that fails before the task handle is returned must still run extension shutdown
    // and release its AgentSession resources.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    const session = fakeSession();
    session.bindExtensions.mockRejectedValueOnce(new Error("binding failed"));
    mocked.createAgentSession.mockResolvedValue({ session, extensionsResult: loadedExtensions() });
    mocked.sessionManagerCreate.mockReturnValue(fakeManager("child-failed"));

    const factory = createRealSubagentFactory();
    await expect(factory.spawn({ ctx: fakeCtx(), agentType: "worker", childDepth: 2 })).rejects.toThrow("binding failed");
    expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("reopens matching legacy session files and commits the requested agent metadata at first real request", async () => {
    // Intent: resume must support pre-hash storage layouts, expose provisional role/depth/root during binding
    // without mutating persisted history prematurely, show the selected resume model in the live panel,
    // and append the resumed metadata only once the first real request commits.
    const { createRealSubagentFactory, subagentSessionDir } = await import("../src/subagent/runner.js");
    const cwd = "/work/repo";
    const hashedDir = subagentSessionDir(cwd);
    const legacyDir = join("/agent-home", "subagent-sessions", "--work-repo--");
    mocked.readdirSync.mockImplementation((dir: string) => {
      if (dir === hashedDir) return ["other.jsonl"];
      if (dir === legacyDir) return ["agent_resumed-1.jsonl"];
      throw new Error(`ENOENT ${dir}`);
    });

    const targetModel = { provider: "target-provider", id: "target-model" };
    const session = fakeSession([{
      role: "assistant",
      provider: "old-provider",
      model: "old-model",
      content: [{ type: "text", text: "resumed report" }],
    }], targetModel);
    (session.agent as any).prepareRequest = vi.fn(async () => ({}));
    (session.agent as any).prompt = vi.fn(async () => {
      session.messages.push({ role: "user", content: [{ type: "text", text: "continue" }] });
      await (session.agent as any).prepareRequest({}, undefined);
    });
    session.prompt.mockImplementation((async (text: string) => {
      await (session.agent as any).prompt([{ role: "user", content: [{ type: "text", text }] }]);
    }) as any);
    const manager = fakeManager("resumed-1");
    let branchDuringBind: unknown[] = [];
    session.bindExtensions.mockImplementation(async () => {
      branchDuringBind = manager.getBranch();
    });
    const ctx = fakeCtx(cwd, "parent-2");
    ctx.modelRegistry.find.mockReturnValue(targetModel);
    ctx.modelRegistry.hasConfiguredAuth.mockReturnValue(true);
    mocked.createAgentSession.mockResolvedValue({ session, extensionsResult: loadedExtensions() });
    mocked.sessionManagerOpen.mockReturnValue(manager);

    const factory = createRealSubagentFactory({
      resolveAgentRuntimeConfig: () => ({
        model: { provider: "target-provider", modelId: "target-model" },
        thinkingLevel: "high",
      }),
    });
    const child = await factory.resume({ ctx, sessionId: "resumed-1", agentType: "reviewer", childDepth: 4 });

    // Pi 1.8 uses the main session directory for forks unless the actual (possibly legacy) child directory is explicit.
    expect(mocked.sessionManagerOpen).toHaveBeenCalledWith(join(legacyDir, "agent_resumed-1.jsonl"), legacyDir);
    expect(branchDuringBind).toEqual([
      expect.objectContaining({ type: "custom", customType: "pi-base-agent-state", data: { name: "reviewer" } }),
      expect.objectContaining({ type: "custom", customType: DEPTH_ENTRY, data: { depth: 4 } }),
      expect.objectContaining({ type: "custom", customType: ROOT_SESSION_ENTRY, data: { rootSessionId: "parent-2" } }),
    ]);
    // No disk writes before the first real request commits.
    expect(manager.appendCustomEntry).not.toHaveBeenCalled();
    expect(manager.appendModelChange).not.toHaveBeenCalled();
    expect(manager.appendThinkingLevelChange).not.toHaveBeenCalled();
    expect(mocked.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      model: targetModel,
      thinkingLevel: "high",
    }));
    expect(child.view?.getModel?.()).toEqual({ provider: "target-provider", modelId: "target-model" });
    expect(session.prompt).not.toHaveBeenCalled();
    expect(child.collect()).toEqual({ report: "resumed report", toolCount: 0 });

    // Drive prompt entry + first prepareRequest to verify deferred metadata commit.
    const entered = vi.fn();
    await child.prompt("continue", entered);
    expect(entered).toHaveBeenCalledTimes(1);
    expect(manager.appendCustomEntry).toHaveBeenNthCalledWith(1, "pi-base-agent-state", { name: "reviewer" });
    expect(manager.appendCustomEntry).toHaveBeenNthCalledWith(2, DEPTH_ENTRY, { depth: 4 });
    expect(manager.appendModelChange).toHaveBeenCalledWith("target-provider", "target-model");
    expect(manager.appendThinkingLevelChange).toHaveBeenCalledWith("high");
    expect(manager.appendCustomEntry).toHaveBeenNthCalledWith(3, ROOT_SESSION_ENTRY, { rootSessionId: "parent-2" });
    await child.dispose();
  });

  it("requires exact ids and restores only the last valid persisted role", async () => {
    // Intent: partial, path-like or mismatched references must never reach binding or rewrite history.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    const factory = createRealSubagentFactory();
    const validateAgent = vi.fn();
    const resume = (sessionId: string) => factory.resume({ ctx: fakeCtx(), sessionId, childDepth: 2, validateAgent });
    mocked.readdirSync.mockReturnValue(["agent_full-id.jsonl"]);
    await expect(resume("full")).rejects.toThrow(/not found/);
    await expect(resume("../full-id")).rejects.toThrow(/not found/);
    expect(mocked.sessionManagerOpen).not.toHaveBeenCalled();
    mocked.sessionManagerOpen.mockReturnValue(fakeManager("different"));
    await expect(resume("full-id")).rejects.toThrow(/mismatch/);
    mocked.sessionManagerOpen.mockReturnValue(fakeManager("full-id"));
    await expect(resume("full-id")).rejects.toThrow(/no recorded agent/);
    expect(mocked.createAgentSession).not.toHaveBeenCalled();
    mocked.sessionManagerOpen.mockReturnValue({ ...fakeManager("full-id"), getBranch: () => ["worker", "other", " "].map(name =>
      ({ type: "custom", customType: "pi-base-agent-state", data: { name } })) });
    mocked.createAgentSession.mockResolvedValue({ session: fakeSession(), extensionsResult: loadedExtensions() });
    const child = await resume("full-id");
    expect(child.agentType).toBe("other");
    expect(validateAgent).toHaveBeenCalledWith("other");
    await child.dispose();
  });

  it("throws a clear error when no persisted session file matches the requested id", async () => {
    // Intent: missing resume targets should fail fast with a deterministic
    // message instead of opening an arbitrary session file.
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");
    mocked.readdirSync.mockReturnValue([]);

    const factory = createRealSubagentFactory();
    await expect(factory.resume({ ctx: fakeCtx(), sessionId: "missing", agentType: "worker", childDepth: 2 })).rejects.toThrow(
      'subagent session "missing" not found',
    );
  });

  it("rewinds uncommitted resume branches with branch()/resetLeaf(), corrects depth/root, and propagates rollback errors after dispose", async () => {
    // Intent: P0-5 — uncommitted resume exits must rewind via branch(priorLeafId) or resetLeaf() when priorLeafId is null,
    // append depth/root corrections when file entries drifted, and always propagate rollback write errors after session.dispose().
    const { createRealSubagentFactory } = await import("../src/subagent/runner.js");

    // Case 1: priorLeafId !== null, depth & root drifted on disk, rollback appends branch rewind + corrections.
    let leafId: string | null = "e-prior";
    const fileEntries: Array<Record<string, unknown>> = [
      { id: "e-prior", type: "custom", customType: "pi-base-agent-state", data: { name: "worker" } },
      { id: "e-depth", type: "custom", customType: DEPTH_ENTRY, data: { depth: 2 } },
      { id: "e-root", type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData("root-1") },
    ];
    const branchSpy = vi.fn((id: string) => { leafId = id; });
    const resetLeafSpy = vi.fn(() => { leafId = null; });
    const appendCustomEntry = vi.fn((customType: string, data: unknown) => {
      const id = `e-${fileEntries.length + 1}`;
      fileEntries.push({ id, type: "custom", customType, data, parentId: leafId });
      leafId = id;
      return id;
    });
    const manager1 = {
      ...fakeManager("rewind-1"),
      getLeafId: () => leafId,
      getEntries: () => [...fileEntries],
      getBranch: () => [...fileEntries],
      branch: branchSpy,
      resetLeaf: resetLeafSpy,
      appendCustomEntry,
    };
    const session1 = fakeSession();
    mocked.readdirSync.mockReturnValue(["agent_rewind-1.jsonl"]);
    mocked.sessionManagerOpen.mockReturnValue(manager1);
    mocked.createAgentSession.mockResolvedValue({ session: session1, extensionsResult: loadedExtensions() });

    const child1 = await createRealSubagentFactory().resume({
      ctx: fakeCtx("/work/repo", "root-2"), sessionId: "rewind-1", agentType: "reviewer", childDepth: 4,
    });
    // Simulate uncommitted entries written before withdrawal (role, depth, root advanced leafId).
    appendCustomEntry("pi-base-agent-state", { name: "reviewer" });
    appendCustomEntry(DEPTH_ENTRY, { depth: 4 });
    appendCustomEntry(ROOT_SESSION_ENTRY, rootSessionEntryData("root-2"));
    appendCustomEntry.mockClear();

    await child1.dispose();
    expect(branchSpy).toHaveBeenCalledExactlyOnceWith("e-prior");
    expect(resetLeafSpy).not.toHaveBeenCalled();
    expect(appendCustomEntry).toHaveBeenNthCalledWith(1, "pi-base-subagent-resume-rollback", {
      reason: "uncommitted_resume",
      fromLeafId: "e-6",
    });
    expect(appendCustomEntry).toHaveBeenNthCalledWith(2, "pi-base-agent-state", { name: "worker" });
    expect(appendCustomEntry).toHaveBeenNthCalledWith(3, DEPTH_ENTRY, { depth: 2 });
    expect(appendCustomEntry).toHaveBeenNthCalledWith(4, ROOT_SESSION_ENTRY, rootSessionEntryData("root-1"));
    expect(session1.dispose).toHaveBeenCalledTimes(1);

    // Case 2: priorLeafId === null uses resetLeaf(), and rollback write failure throws AFTER session.dispose().
    let leaf2: string | null = null;
    const entries2: Array<Record<string, unknown>> = [];
    const resetLeaf2 = vi.fn(() => { leaf2 = null; });
    const append2 = vi.fn(() => { throw new Error("disk full during rollback"); });
    const manager2 = {
      ...fakeManager("rewind-null"),
      getLeafId: () => leaf2,
      getEntries: () => [...entries2],
      getBranch: () => [...entries2],
      branch: vi.fn(),
      resetLeaf: resetLeaf2,
      appendCustomEntry: append2,
    };
    const session2 = fakeSession();
    session2.extensionRunner.emit.mockRejectedValueOnce(new Error("shutdown hook failed"));
    mocked.readdirSync.mockReturnValue(["agent_rewind-null.jsonl"]);
    mocked.sessionManagerOpen.mockReturnValue(manager2);
    mocked.createAgentSession.mockResolvedValue({ session: session2, extensionsResult: loadedExtensions() });

    const child2 = await createRealSubagentFactory().resume({
      ctx: fakeCtx("/work/repo", "root-2"), sessionId: "rewind-null", agentType: "reviewer", childDepth: 3,
    });
    entries2.push({ id: "e-uncommitted", type: "message", message: { role: "user", content: "abandoned" } });
    leaf2 = "e-uncommitted";

    await expect(child2.dispose()).rejects.toThrow(/shutdown hook failed; disk full during rollback/);
    expect(resetLeaf2).toHaveBeenCalledTimes(1);
    expect(session2.dispose).toHaveBeenCalledTimes(1);
  });
});
