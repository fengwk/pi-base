// Intent: lifecycle replacement exposes shell while continuing to hide Pi's native bash builtin.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import piBaseExtension, { type PiBaseNotifyPayload } from "../index.js";
import { lspManager } from "../src/lsp/client.js";
import { reportRuntimeWarning } from "../src/runtime-diagnostics.js";
import { DEPTH_ENTRY, ROOT_SESSION_ENTRY, rootSessionEntryData } from "../src/subagent/depth.js";
import { createTempWorkspace, createToolRegistry, getText, writeWorkspaceFile } from "./helpers.js";

function render(component: any): string {
  return component.render(200).join("\n");
}

describe("index lifecycle behavior", () => {
  it("retains Pi 1.2 host peers and pins Pi 1.9.1 development packages", async () => {
    // Intent: package installation must not supply a second runtime copy of host APIs
    // or keep the removed custom MCP SDK/server dependency in the root manifest.
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
    for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
      expect(manifest.peerDependencies[name]).toBe("^1.2.0");
    }
    for (const name of ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
      expect(manifest.devDependencies[name]).toBe("1.9.1");
      expect(manifest.dependencies).not.toHaveProperty(name);
      expect(lock.packages[`node_modules/${name}`].version).toBe("1.9.1");
    }
    expect(manifest.peerDependencies.typebox).toBe("*");
    expect(manifest.devDependencies.typebox).toBeDefined();
    expect(manifest.dependencies).not.toHaveProperty("typebox");
    for (const name of ["@modelcontextprotocol/sdk", "@earendil-works/pi-server"]) {
      expect(manifest.dependencies).not.toHaveProperty(name);
      expect(manifest.devDependencies).not.toHaveProperty(name);
      expect(manifest.peerDependencies).not.toHaveProperty(name);
    }
    expect(lock.packages[""].dependencies).toEqual(manifest.dependencies);
    expect(lock.packages[""].devDependencies).toEqual(manifest.devDependencies);
    expect(lock.packages[""].peerDependencies).toEqual(manifest.peerDependencies);
  });

  it("removes only basic host tools while preserving native builtin extensions on startup and reload", async () => {
    // Intent: source=builtin also covers native extension tools, not just basic tools.
    const root = await createTempWorkspace();
    const registry = createToolRegistry({ cwd: root });
    piBaseExtension(registry.pi as any);
    const basicTools = ["read", "shell", "edit", "write", "grep", "find", "ls", "powershell"];
    const nativeTools = ["mcp__demo__echo", "codemode", "tool_search", "list_mcp_resources", "future_builtin"];
    for (const name of [...basicTools, ...nativeTools]) {
      registry.pi.registerTool({
        name,
        sourceInfo: { source: "builtin" },
        execute: async () => ({ content: [] }),
      });
    }
    registry.pi.registerTool({ name: "bash", sourceInfo: { source: "builtin" }, execute: async () => ({ content: [] }) });
    registry.pi.registerTool({
      name: "local_tool",
      sourceInfo: { source: "local" },
      execute: async () => ({ content: [] }),
    });
    const preserved = [...nativeTools, "local_tool"];
    for (const reason of ["startup", "reload"]) {
      registry.pi.setActiveTools([...basicTools, ...preserved, "bash", "task"]);
      await registry.emit("session_start", { reason }, { cwd: root });
      expect(registry.getActiveTools()).toEqual(preserved);
    }
    expect(() => registry.getCommand("mcp-status")).toThrow("Command not registered");
    expect(registry.getMessageRenderer("pi-base-mcp-status")).toBeUndefined();
    expect(registry.getStatuses().has("02-pi-base-mcp")).toBe(false);
    await registry.emit("session_shutdown", { reason: "quit" }, { cwd: root });
  });

  it.each(["implicit", "explicit"])("allows native builtin tools in %s agent policies without reactivating retired host tools", async (policy) => {
    // Intent: agent policy uses the same finite builtin filter as session startup.
    const root = await createTempWorkspace();
    const agentDir = await createTempWorkspace();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await mkdir(join(agentDir, "agents"), { recursive: true });
      const toolPolicy = policy === "explicit"
        ? "tools: [read, shell, ls, powershell, mcp__demo__echo, codemode, tool_search, future_builtin]\n"
        : "";
      await writeFile(join(agentDir, "agents", "native.md"), `---\nname: native\n${toolPolicy}---\nNative tools.\n`, "utf8");
      const registry = createToolRegistry({ cwd: root });
      for (const name of ["ls", "powershell", "mcp__demo__echo", "codemode", "tool_search", "future_builtin"]) {
        registry.pi.registerTool({
          name,
          sourceInfo: { source: "builtin" },
          execute: async () => ({ content: [] }),
        });
      }
      piBaseExtension(registry.pi as any);
      await registry.runCommand("agent", "native", { cwd: root });
      expect(registry.getActiveTools()).toEqual(expect.arrayContaining([
        "read", "shell", "mcp__demo__echo", "codemode", "tool_search", "future_builtin",
      ]));
      expect(registry.getActiveTools()).not.toContain("ls");
      expect(registry.getActiveTools()).not.toContain("powershell");
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("does not warn about late native MCP tools at session startup", async () => {
    // Intent: official MCP discovery is asynchronous; session_start cannot prove
    // a configured direct tool is unavailable. Warning lifecycle belongs to agent support.
    const root = await createTempWorkspace();
    const agentDir = await createTempWorkspace();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await mkdir(join(agentDir, "agents"), { recursive: true });
      await writeFile(join(agentDir, "agents", "native.md"), "---\nname: native\ntools:\n  - mcp__demo__late\n---\nNative tools.\n", "utf8");
      await mkdir(join(root, ".pi"), { recursive: true });
      await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ defaultAgent: "native" }), "utf8");
      const registry = createToolRegistry({ cwd: root });
      piBaseExtension(registry.pi as any);
      await registry.emit("session_start", { reason: "startup" }, { cwd: root });
      expect(registry.getEntries()).toContainEqual(expect.objectContaining({ data: { name: "native" } }));
      expect(registry.getNotifications().filter(({ message }) => message.includes("mcp__demo__late"))).toEqual([]);
      registry.pi.registerTool({
        name: "mcp__demo__late",
        sourceInfo: { source: "builtin" },
        execute: async () => ({ content: [] }),
      });
      await registry.runCommand("agent", "native", { cwd: root });
      expect(registry.getActiveTools()).toContain("mcp__demo__late");
      await registry.emit("session_shutdown", { reason: "quit" }, { cwd: root });
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("settles goal state before deciding whether to send completion notifications", async () => {
    // Intent: an active goal is about to auto-continue and must stay silent, while the same
    // lifecycle sends the ordinary completion notification once that goal is paused.
    const root = await createTempWorkspace();
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(
      join(root, ".pi", "pi-base.json"),
      JSON.stringify({ notify: { agentEnd: true } }),
      "utf8",
    );
    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    const sessionCtx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "goal-notify-session",
        getSessionName: () => "Goal Notify Session",
        getEntries: () => [],
      },
    };
    await registry.emit("session_start", { type: "session_start", reason: "startup" }, sessionCtx);
    await registry.runCommand("goal", "Continue until paused", sessionCtx);

    await registry.emit("agent_start", { type: "agent_start" }, sessionCtx);
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, sessionCtx);
    await registry.emit("agent_settled", { type: "agent_settled" }, sessionCtx);
    expect(payloads).toEqual([]);

    await registry.runCommand("goal", "pause", sessionCtx);
    await registry.emit("agent_start", { type: "agent_start" }, sessionCtx);
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, sessionCtx);
    expect(payloads).toEqual([]);
    await registry.emit("agent_settled", { type: "agent_settled" }, sessionCtx);

    expect(payloads).toEqual([expect.objectContaining({
      kind: "session.completed",
      sessionID: "goal-notify-session",
    })]);
  });

  it("shuts down root LSP clients on session shutdown and reload", async () => {
    const registry = createToolRegistry();
    piBaseExtension(registry.pi as any);
    let shutdownCalls = 0;
    const original = lspManager.shutdownAll.bind(lspManager);
    lspManager.shutdownAll = async () => {
      shutdownCalls += 1;
    };

    try {
      await registry.emit("session_start", { reason: "startup" }, { cwd: process.cwd() });
      await registry.emit("session_shutdown", { reason: "quit" }, { cwd: process.cwd() });
      expect(shutdownCalls).toBe(1);

      await registry.emit("session_start", { reason: "reload" }, { cwd: process.cwd() });
      expect(shutdownCalls).toBe(2);
    } finally {
      lspManager.shutdownAll = original;
    }
  });

  it("keeps root-owned LSP clients alive when a subagent session shuts down", async () => {
    const registry = createToolRegistry();
    registry.pi.appendEntry(DEPTH_ENTRY, { depth: 2 });
    piBaseExtension(registry.pi as any);
    let shutdownCalls = 0;
    const original = lspManager.shutdownAll.bind(lspManager);
    lspManager.shutdownAll = async () => {
      shutdownCalls += 1;
    };

    try {
      await registry.emit("session_shutdown", { reason: "quit" }, { cwd: process.cwd() });
      expect(shutdownCalls).toBe(0);
    } finally {
      lspManager.shutdownAll = original;
    }
  });

  it("relays child diagnostics through the root UI until that root shuts down", async () => {
    // Intent: child sessions share process streams, so their diagnostics must use the live root host.
    const root = await createTempWorkspace();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const childNotify = vi.fn();
    const registry = createToolRegistry({ cwd: root });
    piBaseExtension(registry.pi as any);
    let rootStarted = false;
    const childCtx = {
      hasUI: false,
      sessionManager: {
        getSessionId: () => "diagnostic-child",
        getEntries: () => [
          { type: "custom", customType: DEPTH_ENTRY, data: { depth: 2 } },
          { type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData("test-session") },
        ],
      },
      ui: { notify: childNotify },
    } as never;

    try {
      await registry.emit("session_start", { reason: "startup" }, { cwd: root });
      rootStarted = true;
      const initialNotificationCount = registry.getNotifications().length;

      reportRuntimeWarning(childCtx, "relayed warning", "raw child warning");

      expect(registry.getNotifications().slice(initialNotificationCount)).toContainEqual({
        message: "relayed warning",
        variant: "warning",
      });
      expect(childNotify).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();

      await registry.emit("session_shutdown", { reason: "quit" }, { cwd: root });
      rootStarted = false;
      const notificationCountAfterShutdown = registry.getNotifications().length;
      reportRuntimeWarning(childCtx, "stale warning", "stale raw warning");
      expect(registry.getNotifications()).toHaveLength(notificationCountAfterShutdown);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      if (rootStarted) {
        await registry.emit("session_shutdown", { reason: "quit" }, { cwd: root });
      }
      warn.mockRestore();
    }
  });

  it("renders the custom find call format and rejects missing paths", async () => {
    const registry = createToolRegistry();
    piBaseExtension(registry.pi as any);
    const call = render(registry.getTool("find").renderCall(
      { pattern: "*.ts", path: "src", workdir: "packages/web", limit: 5, timeout_seconds: 10 },
      {} as any,
      { lastComponent: undefined },
    ));
    expect(call).toContain("find *.ts in src from packages/web [limit=5, timeout_seconds=10]");

    const result = await registry.getTool("find").execute("1", { pattern: "*.ts", workdir: "." }, undefined, undefined, { cwd: process.cwd() });
    expect(result.isError).toBe(true);
    expect(getText(result)).toContain("find requires an explicit `path` argument");
  });

  it("uses the cached resolver factory for repeated reads in the same project", async () => {
    const root = await createTempWorkspace();
    const binDir = join(root, "bin");
    await mkdir(binDir, { recursive: true });
    const fakeLsp = join(binDir, "fake-lsp");
    await writeFile(fakeLsp, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(
      join(root, ".pi", "pi-base.json"),
      JSON.stringify({ lsp: { servers: { ts: { command: [fakeLsp], extensions: [".ts"] } } } }),
      "utf8",
    );
    await writeWorkspaceFile(root, "src/example.ts", "export const value = 1;\n");

    const registry = createToolRegistry();
    piBaseExtension(registry.pi as any);

    const first = await registry.getTool("read").execute("1", { workdir: ".", path: "src/example.ts" }, undefined, undefined, { cwd: root });
    const second = await registry.getTool("read").execute("2", { workdir: ".", path: "src/example.ts" }, undefined, undefined, { cwd: root });

    expect(getText(first)).toContain("lsp: supported (ts)");
    expect(getText(second)).toContain("lsp: supported (ts)");
  });

  it("wires project compaction settings into the session compaction hook", async () => {
    // Exercising the extension entry point catches config-to-handler wiring regressions without making an LLM request.
    const root = await createTempWorkspace();
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(
      join(root, ".pi", "pi-base.json"),
      JSON.stringify({ compactionModel: "missing-provider/missing-model" }),
      "utf8",
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const registry = createToolRegistry({
      cwd: root,
      model: { provider: "openai", id: "gpt-5" },
      modelRegistry: { find: vi.fn().mockReturnValue(undefined) },
    });
    piBaseExtension(registry.pi as any);

    try {
      const result = await registry.emit("session_before_compact", {
        type: "session_before_compact",
        preparation: {
          firstKeptEntryId: "keep-entry",
          messagesToSummarize: [],
          turnPrefixMessages: [],
          isSplitTurn: false,
          tokensBefore: 1_000,
          settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
          fileOps: { readFiles: [], modifiedFiles: [] },
        },
        branchEntries: [],
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      }, { cwd: root });

      expect(result).toBeUndefined();
      expect(registry.getNotifications().at(-1)).toMatchObject({
        message: expect.stringContaining("is unavailable"),
        variant: "warning",
      });
    } finally {
      warn.mockRestore();
    }
  });
});
