// Intent: native policy resolution applies to shell agents and the public shell tool name.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolExposure } from "@earendil-works/pi-coding-agent";
import piBaseExtension from "../index.js";
import { AGENT_STATE_ENTRY, beginSubagentSwitch, registerAgentSupport } from "../src/agent-support.js";
import { createTempWorkspace, createToolRegistry } from "./helpers.js";

describe("native agent tool policy", () => {
  let agentDir: string;
  let previousAgentDir: string | undefined;

  beforeEach(async () => {
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    agentDir = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await mkdir(join(agentDir, "agents"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  const writeAgent = async (name: string, fields: string) => {
    await writeFile(join(agentDir, "agents", `${name}.md`), `---\nname: ${name}\n${fields}\n---\n${name} prompt.\n`);
  };

  function harness(options: Omit<Parameters<typeof registerAgentSupport>[1], "baseToolGuide"> = {}) {
    const registry = createToolRegistry({ cwd: agentDir, model: { provider: "openai", id: "gpt-5" } });
    const handle = registerAgentSupport(registry.pi as never, { baseToolGuide: () => "", ...options });
    const register = (name: string, exposure: ToolExposure = "direct") => {
      registry.pi.registerTool({ name, exposure, execute: async () => ({ content: [] }) });
      // Pi auto-activates newly registered direct/model-only tools, not codemode/deferred/hidden.
      if (exposure === "direct" || exposure === "model-only") {
        registry.pi.setActiveTools([...new Set([...registry.getActiveTools(), name])]);
      }
    };
    const call = (toolName: string, nested = false) => registry.emit("tool_call", {
      type: "tool_call",
      toolName,
      toolCallId: nested ? "parent/1" : "call",
      ...(nested ? { parentToolCallId: "parent" } : {}),
      input: {},
    });
    const start = () => registry.emit("before_agent_start", {
      systemPrompt: "BASE",
      systemPromptOptions: { cwd: agentDir, selectedTools: registry.getActiveTools(), skills: [] },
    });
    return { registry, register, call, start, handle };
  }

  it.each([false, true])("enforces the actual tool_call handler (nested=%s), even after manual activation", async (nested) => {
    // Intent: explicit agent policy blocks tools outside the loadout even after manual activation.
    await writeAgent("reader", "tools: [read, codemode, hidden]");
    const { registry, register, call } = harness();
    register("read");
    register("shell");
    register("codemode", "codemode");
    register("hidden", "hidden");
    await registry.runCommand("agent", "reader");
    expect(registry.getActiveTools()).toEqual(["read"]);
    registry.pi.setActiveTools(["read", "shell", "hidden"]);
    expect(await call("read", nested)).toBeUndefined();
    expect(await call("codemode", nested)).toBeUndefined();
    for (const tool of ["shell", "hidden", "unknown"]) {
      expect(await call(tool, nested)).toEqual({
        block: true,
        reason: `Agent "reader" is not allowed to call tool "${tool}".`,
      });
    }
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])("derives job tools from shell=%s task=%s", async (shell, task) => {
    // Intent: spoofed active tools cannot grant job tools or suppress a legitimate source.
    await writeAgent("worker", "tools: []");
    await writeAgent("parent", "tools: [shell, job_list, job_cancel, job_wait]\nsubagents: [worker]");
    let depth = 1;
    const { registry, register, start, call, handle } = harness({
      runtimeOwnedToolNames: ["job_list", "job_cancel", "job_wait"],
      subagentControls: { taskToolName: "task", getMaxDepth: () => 2, getMaxTurns: () => 5, readDepth: () => depth },
      getToolModels: () => ({ shell: shell ? ["openai/*"] : [], task: task ? ["openai/*"] : [] }),
    });
    for (const name of ["shell", "task", "job_list", "job_cancel"]) register(name);
    register("job_wait", "model-only");
    await registry.runCommand("agent", "parent");
    const expected = [...(shell ? ["shell"] : []), ...(task ? ["task"] : []), ...(shell || task ? ["job_list", "job_cancel", "job_wait"] : [])];
    expect((await start()).systemPromptOptions.selectedTools).toEqual(expected);
    registry.pi.setActiveTools(shell || task ? [] : ["shell", "task", "job_list", "job_cancel", "job_wait"]);
    for (const jobTool of ["job_list", "job_cancel", "job_wait"]) {
      expect((await call(jobTool))?.block !== true).toBe(shell || task);
    }
    expect((await call("job_wait", true))?.block).toBe(true);
    registry.pi.on("probe", (_: unknown, ctx: Parameters<typeof handle.canDelegate>[0]) => {
      expect(handle.canDelegate(ctx)).toBe(task && depth === 1);
    });
    await registry.emit("probe", {});
    depth++;
    await registry.emit("probe", {});
  });

  it.each(["complete", "dismiss", "unknown", "failed"])("keeps the active policy until /agent succeeds (%s)", async (action) => {
    // Intent: previewing fresh definitions must not grant a tool to the running role.
    await writeAgent("reader", "tools: [read]");
    const { registry, register, call, handle } = harness();
    register("read");
    register("shell");
    await registry.runCommand("agent", "reader");
    await writeAgent("reader", "tools: [shell]");
    await writeAgent("writer", "tools: [shell]");
    if (action === "complete") {
      expect(registry.getCommand("agent").getArgumentCompletions("w")).toMatchObject([{ value: "writer" }]);
    } else if (action === "dismiss") {
      registry.setUI({ select: async () => undefined });
      await registry.runCommand("agent");
    } else if (action === "unknown") {
      await registry.runCommand("agent", "missing");
    } else {
      vi.spyOn(registry.pi, "setActiveTools").mockImplementationOnce(() => { throw new Error("host rejected tools"); });
      await registry.runCommand("agent", "writer");
    }
    expect(handle.getActiveAgentName()).toBe("reader");
    expect(await call("shell", true)).toMatchObject({ block: true });
    await registry.emit("turn_start", {});
    expect(registry.getActiveTools()).toEqual(["read"]);
    await registry.runCommand("agent", "reader");
    expect(await call("shell")).toBeUndefined();
    expect(registry.getActiveTools()).toEqual(["shell"]);
  });

  it("rejects delegation without dropping a missing parent's tool restrictions", async () => {
    // Intent: an invalidated parent definition must not silently switch the live guard to default.
    await writeAgent("worker", "tools: []");
    await writeAgent("parent", "tools: [read]\nsubagents: [worker]");
    const registry = createToolRegistry({ cwd: agentDir });
    piBaseExtension(registry.pi as never);
    await registry.emit("session_start", { reason: "startup" });
    await registry.runCommand("agent", "parent");
    await writeAgent("parent", "toools: [read]");
    registry.pi.on("probe", (_: unknown, ctx: unknown) => ctx);
    const ctx = await registry.emit("probe", {});
    const result = await registry.getTool("task").execute("delegate", { subagent_type: "worker", prompt: "inspect" }, undefined, undefined, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Agent "parent" is no longer available');
    const next = await registry.getTool("write").execute("next", { path: "report.txt", content: "report" }, undefined, undefined, ctx);
    expect(next.content[0].text).toContain('Agent "parent" is not allowed to call tool "write"');
  });

  it("reports invalid definitions and a missing branch role on /tree", async () => {
    // Intent: a navigation that falls back to the default policy must not do so silently.
    await writeAgent("reader", "tools: [read]");
    const { registry, register, handle } = harness();
    register("read");
    await registry.runCommand("agent", "reader");
    await writeAgent("reader", "toools: [read]");
    await registry.emit("session_tree", {});
    expect(handle.getActiveAgentName()).toBe("default");
    const warnings = registry.getNotifications().filter(({ variant }) => variant === "warning").map(({ message }) => message);
    expect(warnings).toContainEqual(expect.stringContaining("unknown frontmatter field: toools"));
    expect(warnings).toContainEqual(expect.stringContaining('Agent "reader" (from session entry) not found'));
  });

  it("respects inactive implicit tools and diagnoses excluded job tools", async () => {
    // Intent: switching roles must not expand a manual native loadout or invent excluded tools.
    await writeAgent("reader", "tools: [read]");
    const { registry, register, call } = harness({ runtimeOwnedToolNames: ["job_list", "job_cancel", "job_wait"] });
    for (const name of ["shell", "read", "inactive"]) register(name);
    registry.pi.setActiveTools(["shell"]);
    await registry.emit("session_start", { reason: "startup" });
    await registry.runCommand("agent", "reader");
    await registry.runCommand("agent", "default");
    expect(registry.getActiveTools()).toEqual(["shell"]);
    expect(await call("job_list")).toMatchObject({ block: true });
    expect(await call("job_cancel")).toMatchObject({ block: true });
    expect(await call("job_wait")).toMatchObject({ block: true });
    expect(registry.getNotifications()).toContainEqual(expect.objectContaining({ message: expect.stringMatching(/job_list.*job_cancel.*job_wait/i) }));
  });

  it.each(["withdraw", "missing", "auth", "thinking", "tools", "persist"])("switch rollback: %s", async (failure) => {
    // Intent: restore actual settings, not defaults re-read from a changed role file.
    await writeAgent("worker", "tools: [read]");
    await writeAgent("other", "model: test/new\nthinkingLevel: high\ntools: [shell]");
    const { registry, register, handle } = harness();
    register("read");
    register("shell");
    const model = { provider: "test", id: "new" };
    if (failure !== "missing") registry.registerModel(model);
    registry.pi.appendEntry(AGENT_STATE_ENTRY, { name: "worker" });
    await registry.emit("session_start", { reason: "startup" });
    registry.setThinkingLevel("low");
    await writeAgent("worker", "tools: [shell]");
    if (failure === "auth") vi.spyOn(registry.pi, "setModel").mockResolvedValueOnce(false);
    if (failure === "thinking") vi.spyOn(registry.pi, "setThinkingLevel").mockImplementationOnce(() => {});
    if (failure === "tools") vi.spyOn(registry.pi, "setActiveTools").mockImplementationOnce(() => {});
    if (failure === "persist") vi.spyOn(registry.pi, "appendEntry").mockImplementationOnce(() => { throw new Error("disk full"); });
    const change = await beginSubagentSwitch("test-session", "other");
    if (failure === "withdraw") {
      expect(change.ok).toBe(true);
      expect(registry.getCurrentModel()).toEqual(model);
      expect(registry.pi.getThinkingLevel()).toBe("high");
      expect(registry.getActiveTools()).toEqual(["shell"]);
      expect(handle.getActiveAgentName()).toBe("other");
      if (change.ok) await change.rollback();
    } else {
      expect(change).toMatchObject({ ok: false, rollback: "confirmed" });
    }
    await registry.emit("turn_start", {});
    expect(registry.getCurrentModel()).toEqual({ provider: "openai", id: "gpt-5" });
    expect(registry.pi.getThinkingLevel()).toBe("low");
    expect(registry.getActiveTools()).toEqual(["read"]);
    expect(handle.getActiveAgentName()).toBe("worker");
    expect(registry.getEntries().at(-1)).toMatchObject({ customType: AGENT_STATE_ENTRY, data: { name: "worker" } });
  });

  it("blocks real file mutation before execution even with YOLO permissions enabled", async () => {
    // Exercise the integrated execution pipeline, not only an independently queried policy helper.
    await writeAgent("reader", "tools: [read]");
    await mkdir(join(agentDir, ".pi"));
    await writeFile(join(agentDir, ".pi", "pi-base.json"), JSON.stringify({ yolo: true }));
    const path = join(agentDir, "protected.txt");
    await writeFile(path, "unchanged");
    const registry = createToolRegistry({ cwd: agentDir });
    piBaseExtension(registry.pi as never);
    await registry.emit("session_start", { reason: "startup" });
    await registry.runCommand("agent", "reader");
    expect(registry.getStatuses().get("01-pi-base-permission")).toBe("YOLO");
    const denied = await registry.getTool("write").execute(
      "write-call", { path, content: "mutated" }, undefined, undefined, { cwd: agentDir },
    );
    expect(denied).toMatchObject({
      isError: true,
      content: [{ type: "text", text: 'Error: Agent "reader" is not allowed to call tool "write".' }],
    });
    expect(await readFile(path, "utf8")).toBe("unchanged");
    const allowed = await registry.getTool("read").execute(
      "read-call", { path }, undefined, undefined, { cwd: agentDir },
    );
    expect(allowed.isError).not.toBe(true);
    expect(allowed.content).toEqual(expect.arrayContaining([expect.objectContaining({
      type: "text", text: expect.stringContaining("unchanged"),
    })]));
  });

  it("synchronizes late native discovery without exposing codemode/deferred or warning at startup", async () => {
    // Discovery completes asynchronously after session_start, just like native MCP's startup.
    await writeAgent("mcp-reader", "tools: [read, server_read, server_late, server_code, server_deferred, server_hidden]");
    const { registry, register, start, call } = harness();
    register("read");
    registry.pi.appendEntry(AGENT_STATE_ENTRY, { name: "mcp-reader" });
    await registry.emit("session_start", { reason: "startup" });
    expect(registry.getNotifications()).toEqual([]);
    expect(registry.getActiveTools()).toEqual(["read"]);
    await Promise.resolve().then(() => {
      register("server_read");
      register("server_denied");
      register("server_code", "codemode");
      register("server_deferred", "deferred");
      register("server_hidden", "hidden");
    });
    // The registry, rather than the pre-discovery prompt snapshot, determines the direct loadout.
    await registry.emit("before_agent_start", {
      systemPrompt: "BASE",
      systemPromptOptions: { cwd: agentDir, selectedTools: ["read"], skills: [] },
    });
    expect(registry.getActiveTools()).toEqual(["read", "server_read"]);
    expect(await call("server_read")).toBeUndefined();
    expect(await call("server_code", true)).toBeUndefined();
    expect(await call("server_deferred", true)).toBeUndefined();
    expect(await call("server_denied", true)).toMatchObject({ block: true });
    expect(await call("server_hidden", true)).toMatchObject({ block: true });
    expect(registry.getNotifications()).toEqual([]);

    // Discovery after the first prompt's native startup timeout is picked up next turn too.
    register("server_late");
    register("server_denied_again");
    registry.pi.registerTool({ name: "server_read", exposure: "hidden" });
    await registry.emit("turn_start", {});
    expect(registry.getActiveTools()).toEqual(["read", "server_late"]);
    expect(await call("server_late")).toBeUndefined();
    expect(await call("server_read", true)).toMatchObject({ block: true });
    await start();
    expect(registry.getActiveTools()).toEqual(["read", "server_late"]);
  });

  it("does not resynchronize an unchanged tool set when Pi preserves a different order", async () => {
    // Intent: Pi 1.5 preserves the order of already active tools. Comparing array order would
    // repeatedly reset the loadout before every run/turn; a real membership change must still sync.
    await writeAgent("reader", "tools: [read, grep]");
    const { registry, register, start } = harness();
    register("read");
    register("grep");
    await registry.runCommand("agent", "reader");
    registry.pi.setActiveTools(["grep", "read"]);
    const setActiveTools = vi.spyOn(registry.pi, "setActiveTools");

    await start();
    await registry.emit("turn_start", {});

    expect(setActiveTools).not.toHaveBeenCalled();
    expect(registry.getActiveTools()).toEqual(["grep", "read"]);
    // Real narrowing during a run must be preserved rather than re-expanding removed tools.
    registry.pi.setActiveTools(["grep"]);
    setActiveTools.mockClear();
    await registry.emit("turn_start", {});
    expect(setActiveTools).not.toHaveBeenCalled();
    expect(registry.getActiveTools()).toEqual(["grep"]);

    // Unauthorized additions are still stripped while keeping previously narrowed tools out.
    register("write");
    registry.pi.setActiveTools(["grep", "write"]);
    setActiveTools.mockClear();
    await registry.emit("turn_start", {});
    expect(setActiveTools).toHaveBeenCalledExactlyOnceWith(["grep"]);
    expect(registry.getActiveTools()).toEqual(["grep"]);

    // Newly registered tools inside the agent's allowlist are admitted without re-adding narrowed tools.
    await writeAgent("reader", "tools: [read, grep, find]");
    await registry.runCommand("agent", "reader");
    registry.pi.setActiveTools(["grep"]);
    setActiveTools.mockClear();
    register("find");
    await registry.emit("turn_start", {});
    expect(setActiveTools).toHaveBeenCalledExactlyOnceWith(["grep", "find"]);
    expect(registry.getActiveTools()).toEqual(["grep", "find"]);
  });

  it.each(["codemode", "deferred"] as const)("retains allowed %s tools loaded by native tool_search, but removes denied/hidden tools", async (exposure) => {
    // Native tool_search activates discovered tools; the next turn must keep that allowed load,
    // without promoting registered-but-unloaded tools or trusting a denied tool's active status.
    await writeAgent("searcher", "tools: [tool_search, server_loaded, server_unloaded]");
    const { registry, register, call, start } = harness();
    register("tool_search");
    register("server_loaded", exposure);
    register("server_unloaded", exposure);
    register("server_denied", exposure);
    await registry.runCommand("agent", "searcher");
    expect(registry.getActiveTools()).toEqual(["tool_search"]);
    expect(await call("tool_search")).toBeUndefined();

    // Simulate tool_search loading both an allowed and a denied result into the native loadout.
    registry.pi.setActiveTools([...registry.getActiveTools(), "server_loaded", "server_denied"]);
    expect(await call("server_loaded")).toBeUndefined();
    expect(await call("server_denied")).toMatchObject({ block: true });
    expect(await call("server_denied", true)).toMatchObject({ block: true });
    await registry.emit("turn_start", {});
    expect(registry.getActiveTools()).toEqual(["tool_search", "server_loaded"]);
    expect(await call("server_loaded")).toBeUndefined();
    expect(await call("server_loaded", true)).toBeUndefined();
    await start();
    await registry.emit("model_select", { model: { provider: "other", id: "other-model" } });
    expect(registry.getActiveTools()).toEqual(["tool_search", "server_loaded"]);

    // A later native withdrawal re-registers the definition as hidden, even if it was active.
    registry.pi.registerTool({ name: "server_loaded", exposure: "hidden" });
    expect(await call("server_loaded")).toMatchObject({ block: true });
    expect(await call("server_loaded", true)).toMatchObject({ block: true });
    await registry.emit("turn_start", {});
    expect(registry.getActiveTools()).toEqual(["tool_search"]);
  });

  it("switches policy immediately and preserves an implicit agent's manual direct loadout", async () => {
    // Intent: the policy switch recognizes the renamed shell tool and preserves manual implicit loadouts.
    await writeAgent("reader", "tools: [read]");
    await writeAgent("writer", "tools: [shell]");
    const { registry, register, call, start } = harness();
    register("read");
    register("shell");
    for (const name of ["edit", "write"]) register(name);
    register("server_code", "codemode");
    await registry.runCommand("agent", "reader");
    expect(await call("shell", true)).toMatchObject({ block: true });
    await registry.runCommand("agent", "writer");
    expect(await call("read", true)).toMatchObject({ block: true });
    expect(await call("shell", true)).toBeUndefined();
    await registry.runCommand("agent", "default");
    registry.pi.setActiveTools(["read"]);
    await start();
    await registry.emit("turn_start", {});
    expect(registry.getActiveTools()).toEqual(["read"]);
    expect(await call("shell", true)).toBeUndefined();
    expect(await call("server_code", true)).toBeUndefined();
    expect(await call("edit", true)).toBeUndefined();
    expect(await call("unknown", true)).toMatchObject({ block: true });
  });

  it.each([false, true])("enforces task subagents/maxDepth (nested=%s)", async (nested) => {
    // Intent: delegation depth is recomputed at execution rather than cached in active tools.
    await writeAgent("parent", "tools: [read]\nsubagents: [child]");
    await writeAgent("child", "tools: [read, task]");
    let depth = 0;
    const { registry, register, call, start } = harness({
      subagentControls: {
        taskToolName: "task", getMaxDepth: () => 1, getMaxTurns: () => 10, readDepth: () => depth,
      },
    });
    for (const name of ["read", "task"]) register(name);
    await registry.runCommand("agent", "parent");
    expect(registry.getActiveTools()).toEqual(["read", "task"]);
    expect(await call("task", nested)).toBeUndefined();
    depth = 1;
    expect(await call("task", nested)).toMatchObject({ block: true });
    await start();
    expect(registry.getActiveTools()).toEqual(["read"]);
    depth = 0;
    await registry.runCommand("agent", "child");
    expect(await call("task", nested)).toMatchObject({ block: true });
    await registry.runCommand("agent", "default");
    expect(await call("task", nested)).toMatchObject({ block: true });
  });

  it("keeps explicit file tools across model changes and blocks nested model-only tools", async () => {
    // Intent: an explicit allowlist preserves its file tools across model changes and
    // the execution guard continues to block undeclared tools.
    await writeAgent("editor", "tools: [edit, write, model_only]");
    const { registry, register, call } = harness();
    for (const name of ["edit", "write"]) register(name);
    register("model_only", "model-only");
    await registry.runCommand("agent", "editor");
    expect(registry.getActiveTools()).toEqual(["edit", "write", "model_only"]);
    expect(await call("edit", true)).toBeUndefined();
    expect(await call("write", true)).toBeUndefined();
    expect(await call("model_only")).toBeUndefined();
    expect(await call("model_only", true)).toMatchObject({ block: true });
    await registry.emit("model_select", { model: { provider: "other", id: "other-model" } });
    expect(registry.getActiveTools()).toEqual(["edit", "write", "model_only"]);
    expect(await call("edit", true)).toBeUndefined();
  });
});
