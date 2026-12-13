// Intent: renderer registration and output behavior follow the public shell tool name.
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBashRendererTool } from "../src/bash-renderer.js";
import { createToolRegistry } from "./helpers.js";

function render(component: any): string {
  return component.render(200).join("\n");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("shell renderer behavior", () => {
  it("renders concise calls without default workdir noise and with timeout", () => {
    // Intent: the renamed shell tool keeps its concise call summary and timeout display.
    const registry = createToolRegistry();
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
    });

    const tool = registry.getTool("shell");
    const rendered = render(tool.renderCall({ timeout_seconds: 9 }, {} as any, { lastComponent: undefined }));
    expect(rendered).toContain("$ <missing-command>");
    expect(rendered).toContain("timeout 9s");
    expect(rendered).not.toContain("(default)");
  });

  it("falls back to the pi-base renderer when an injected builtin renderer throws", () => {
    // Intent: shell rendering retains the fallback when Pi's supplied renderer fails.
    const registry = createToolRegistry();
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
      createBuiltInBashToolDefinition: () => ({
        renderResult: () => {
          throw new Error("broken builtin renderer");
        },
      }),
    });

    const tool = registry.getTool("shell");
    const rendered = render(tool.renderResult(
      { content: [{ type: "text", text: "line-1\nline-2" }] },
      { expanded: false, isPartial: false },
      {} as any,
      { lastComponent: undefined, args: { workdir: "." }, cwd: process.cwd(), state: { startedAt: Date.now(), endedAt: Date.now() } },
    ));

    expect(rendered).toContain("line-1");
    expect(rendered).toContain("Took");
  });

  it("shows elapsed timing in partial renders and final timing in completed renders", () => {
    // Intent: shell result rendering continues to show elapsed and final execution timing.
    const registry = createToolRegistry();
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
    });

    const tool = registry.getTool("shell");
    const state: any = { startedAt: Date.now() - 1200 };
    const partial = render(tool.renderResult(
      { content: [{ type: "text", text: "running" }] },
      { expanded: false, isPartial: true },
      {} as any,
      { lastComponent: undefined, args: { workdir: "." }, cwd: process.cwd(), state, invalidate: () => undefined },
    ));
    expect(partial).toContain("Elapsed");

    const completed = render(tool.renderResult(
      { content: [{ type: "text", text: "done" }] },
      { expanded: false, isPartial: false },
      {} as any,
      { lastComponent: undefined, args: { workdir: "." }, cwd: process.cwd(), state, invalidate: () => undefined },
    ));
    expect(completed).toContain("Took");
  });

  it("shows a bounded error tail when successful Bash previews are disabled", () => {
    // Intent: a zero-line success policy must still expose the most relevant stderr tail and an expansion path.
    const registry = createToolRegistry();
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
      getCollapsedResultLines: () => 0,
    });
    const tool = registry.getTool("shell");
    const output = Array.from({ length: 12 }, (_, index) => `error-${index + 1}`).join("\n");
    const context = {
      lastComponent: undefined,
      args: { workdir: "." },
      cwd: process.cwd(),
      state: { startedAt: Date.now(), endedAt: Date.now() },
      isError: true,
    };

    const collapsed = render(tool.renderResult(
      { content: [{ type: "text", text: output }] },
      { expanded: false, isPartial: false },
      {} as any,
      context,
    ));
    expect(collapsed).not.toContain("error-3");
    expect(collapsed).toContain("error-4");
    expect(collapsed).toContain("error-12");
    expect(collapsed).toContain("3 earlier lines");
    expect(collapsed).toContain("ctrl+o to expand");

    const expanded = render(tool.renderResult(
      { content: [{ type: "text", text: output }] },
      { expanded: true, isPartial: false },
      {} as any,
      context,
    ));
    expect(expanded).toContain("error-1");
    expect(expanded).not.toContain("ctrl+o to expand");
  });

  it("shows upstream full-output storage failures even with the Bash preview disabled", () => {
    // Intent: the shell result warning presents upstream storage failures outside the preview.
    // Pi 1.6.1 includes the reason in its footer and details. Show it once, outside the preview.
    const registry = createToolRegistry();
    registerBashRendererTool(registry.pi as any, { getCollapsedResultLines: () => 0 });
    const tool = registry.getTool("shell");
    const storageError = "ENOSPC: no space left on device";
    const warning = `Could not save the full output: ${storageError}`;
    const result = {
      content: [{ type: "text", text: `command output\n\n[Showing lines 2-2 of 2. ${warning}]` }],
      details: { fullOutputError: storageError, truncation: { truncated: true, truncatedBy: "lines", outputLines: 1, totalLines: 2 } },
    };
    const context = { cwd: process.cwd(), state: {} };
    const collapsed = render(tool.renderResult(result, { expanded: false }, {}, context));
    expect(collapsed).toContain(warning);
    expect(collapsed).not.toContain("command output");

    const failedResult = { ...result, content: [{ type: "text", text: `${result.content[0]!.text}\n\nCommand exited with code 7` }] };
    const expanded = render(tool.renderResult(failedResult, { expanded: true }, {}, { ...context, isError: true }));
    expect(expanded).toContain("command output");
    expect(expanded).toContain("Command exited with code 7");
    expect(expanded.split(warning)).toHaveLength(2);
    expect(expanded).not.toContain("[Showing lines");
  });

  it("does not offer expansion when a disabled Bash preview shows the complete error", () => {
    // Intent: retaining a short diagnostic is not truncation and must not imply hidden output.
    const registry = createToolRegistry();
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
      getCollapsedResultLines: () => 0,
    });
    const tool = registry.getTool("shell");
    const rendered = render(tool.renderResult(
      { content: [{ type: "text", text: "command failed" }] },
      { expanded: false, isPartial: false },
      {} as any,
      {
        lastComponent: undefined,
        args: { workdir: "." },
        cwd: process.cwd(),
        state: {},
        isError: true,
      },
    ));

    expect(rendered).toContain("command failed");
    expect(rendered).not.toContain("ctrl+o to expand");
    expect(rendered).not.toContain("...");
  });

  it("clears elapsed refresh intervals on real Pi ToolExecutionComponent after partial render and session shutdown without final result", async () => {
    // Intent: reproduce H9 — removing a ToolExecutionComponent after a partial render and shutting
    // down/reloading the session must stop elapsed-time refresh callbacks even without a final render.
    vi.useFakeTimers();
    const registry = createToolRegistry();
    const createBuiltInBashTool = vi.fn(() => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }));
    registerBashRendererTool(registry.pi as any, { createBuiltInBashTool });
    const tool = registry.getTool("shell");

    const ui = { requestRender: vi.fn() };
    const component = new ToolExecutionComponent("shell", "call-h9", { command: "sleep 5" }, {}, tool, ui as any, process.cwd());
    component.markExecutionStarted();
    component.updateResult({ content: [{ type: "text", text: "running" }], isError: false }, true);

    ui.requestRender.mockClear();
    vi.advanceTimersByTime(1_100);
    expect(ui.requestRender).toHaveBeenCalledTimes(1);

    await registry.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    ui.requestRender.mockClear();
    vi.advanceTimersByTime(3_000);
    expect(ui.requestRender).not.toHaveBeenCalled();
    expect(createBuiltInBashTool).not.toHaveBeenCalled();
  });

  it("unrefs decorative elapsed refresh timers and clears them on component dispose, error, and UI rebuild", () => {
    // Intent: decorative timers must not keep Node alive, repeated partial updates reuse the same
    // interval, UI rebuilds for the same toolCallId replace stale component timers, and dispose/error stop them.
    vi.useFakeTimers();
    const unrefSpy = vi.fn();
    const realSetInterval = globalThis.setInterval;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...args);
      const originalUnref = typeof (handle as any).unref === "function" ? (handle as any).unref.bind(handle) : undefined;
      (handle as any).unref = () => {
        unrefSpy();
        return originalUnref ? originalUnref() : handle;
      };
      return handle;
    }) as typeof setInterval);

    try {
      const registry = createToolRegistry();
      registerBashRendererTool(registry.pi as any);
      const tool = registry.getTool("shell");

      const stateA: any = { startedAt: Date.now() };
      const invalidateA = vi.fn();
      const firstComponent = tool.renderResult(
        { content: [{ type: "text", text: "chunk-1" }] },
        { expanded: false, isPartial: true },
        {} as any,
        { lastComponent: undefined, toolCallId: "call-rebuild", args: { workdir: "." }, cwd: process.cwd(), state: stateA, invalidate: invalidateA },
      );
      const firstInterval = stateA.interval;
      expect(firstInterval).toBeDefined();
      expect(unrefSpy).toHaveBeenCalledTimes(1);

      // Repeated partial render on the same state reuses the existing interval.
      tool.renderResult(
        { content: [{ type: "text", text: "chunk-2" }] },
        { expanded: false, isPartial: true },
        {} as any,
        { lastComponent: firstComponent, toolCallId: "call-rebuild", args: { workdir: "." }, cwd: process.cwd(), state: stateA, invalidate: invalidateA },
      );
      expect(stateA.interval).toBe(firstInterval);
      expect(unrefSpy).toHaveBeenCalledTimes(1);

      // UI rebuild creates a new component/state for the same toolCallId: old timer is cleared immediately.
      const stateB: any = { startedAt: stateA.startedAt };
      const invalidateB = vi.fn();
      const rebuiltComponent = tool.renderResult(
        { content: [{ type: "text", text: "chunk-2" }] },
        { expanded: false, isPartial: true },
        {} as any,
        { lastComponent: undefined, toolCallId: "call-rebuild", args: { workdir: "." }, cwd: process.cwd(), state: stateB, invalidate: invalidateB },
      );
      expect(stateA.interval).toBeUndefined();
      expect(stateB.interval).toBeDefined();

      vi.advanceTimersByTime(1_100);
      expect(invalidateA).not.toHaveBeenCalled();
      expect(invalidateB).toHaveBeenCalledTimes(1);

      // Disposing the returned component stops its refresh interval immediately.
      expect(typeof rebuiltComponent.dispose).toBe("function");
      rebuiltComponent.dispose();
      expect(stateB.interval).toBeUndefined();
      invalidateB.mockClear();
      vi.advanceTimersByTime(2_500);
      expect(invalidateB).not.toHaveBeenCalled();

      // Error partial renders must not leave a timer running.
      const errState: any = { startedAt: Date.now() };
      const invalidateErr = vi.fn();
      tool.renderResult(
        { content: [{ type: "text", text: "failed" }] },
        { expanded: false, isPartial: true },
        {} as any,
        { lastComponent: undefined, toolCallId: "call-err", args: { workdir: "." }, cwd: process.cwd(), state: errState, invalidate: invalidateErr, isError: true },
      );
      expect(errState.interval).toBeUndefined();
      expect(errState.endedAt).toBeDefined();

      // A throwing invalidate callback stops its own interval cleanly.
      const throwState: any = { startedAt: Date.now() };
      const throwingInvalidate = vi.fn(() => {
        throw new Error("view unmounted");
      });
      tool.renderResult(
        { content: [{ type: "text", text: "running" }] },
        { expanded: false, isPartial: true },
        {} as any,
        { lastComponent: undefined, toolCallId: "call-throw", args: { workdir: "." }, cwd: process.cwd(), state: throwState, invalidate: throwingInvalidate },
      );
      vi.advanceTimersByTime(2_500);
      expect(throwingInvalidate).toHaveBeenCalledTimes(1);
      expect(throwState.interval).toBeUndefined();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("clears refresh timers on execute completion, tool_execution_end, rebind, and custom panel close", async () => {
    // Intent: timers must terminate when execution finishes without a final render, when a session rebinds,
    // or when a custom overlay panel viewing a headless subagent closes.
    vi.useFakeTimers();

    const rootRegistry = createToolRegistry({ hasUI: true });
    let finishExecute!: () => void;
    const executeGate = new Promise<void>((resolve) => {
      finishExecute = resolve;
    });
    registerBashRendererTool(rootRegistry.pi as any, {
      createBuiltInBashTool: () => ({
        execute: async () => {
          await executeGate;
          return { content: [{ type: "text", text: "done" }] };
        },
      }),
    });
    await rootRegistry.emit("session_start", { reason: "startup" }, { hasUI: true });
    const rootTool = rootRegistry.getTool("shell");

    // 1. execute() completion clears timer for that toolCallId even if no final renderResult arrives.
    const execPromise = rootTool.execute("call-exec", { command: "echo hi", workdir: "." }, undefined, undefined, { cwd: process.cwd() });
    const execState: any = { startedAt: Date.now() };
    const execInvalidate = vi.fn();
    rootTool.renderResult(
      { content: [{ type: "text", text: "running" }] },
      { expanded: false, isPartial: true },
      {} as any,
      { lastComponent: undefined, toolCallId: "call-exec", args: { workdir: "." }, cwd: process.cwd(), state: execState, invalidate: execInvalidate },
    );
    expect(execState.interval).toBeDefined();
    finishExecute();
    await execPromise;
    expect(execState.interval).toBeUndefined();

    // 2. tool_execution_end clears only the matching toolCallId.
    const state1: any = { startedAt: Date.now() };
    const state2: any = { startedAt: Date.now() };
    const inv1 = vi.fn();
    const inv2 = vi.fn();
    rootTool.renderResult({ content: [{ type: "text", text: "1" }] }, { expanded: false, isPartial: true }, {} as any, { toolCallId: "call-1", args: { workdir: "." }, cwd: process.cwd(), state: state1, invalidate: inv1 });
    rootTool.renderResult({ content: [{ type: "text", text: "2" }] }, { expanded: false, isPartial: true }, {} as any, { toolCallId: "call-2", args: { workdir: "." }, cwd: process.cwd(), state: state2, invalidate: inv2 });
    await rootRegistry.emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "call-1", toolName: "shell" });
    expect(state1.interval).toBeUndefined();
    expect(state2.interval).toBeDefined();

    // 3. Headless subagent panel timer clears when custom overlay closes on root, leaving root's own timer intact.
    const subRegistry = createToolRegistry({ hasUI: false });
    registerBashRendererTool(subRegistry.pi as any);
    await subRegistry.emit("session_start", { reason: "startup" }, { hasUI: false });
    const subTool = subRegistry.getTool("shell");
    const subState: any = { startedAt: Date.now() };
    const subInv = vi.fn();
    subTool.renderResult({ content: [{ type: "text", text: "sub" }] }, { expanded: false, isPartial: true }, {} as any, { toolCallId: "sub-call-1", args: { workdir: "." }, cwd: process.cwd(), state: subState, invalidate: subInv });
    expect(subState.interval).toBeDefined();

    await rootRegistry.emit("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt", kind: "custom" }, { hasUI: true });
    expect(subState.interval).toBeUndefined();
    expect(state2.interval).toBeDefined();

    // 4. tool_result, session_tree, agent_end, and session_start rebind clear remaining timers.
    const state3: any = { startedAt: Date.now() };
    rootTool.renderResult({ content: [{ type: "text", text: "3" }] }, { expanded: false, isPartial: true }, {} as any, { toolCallId: "call-3", args: { workdir: "." }, cwd: process.cwd(), state: state3, invalidate: vi.fn() });
    await rootRegistry.emit("tool_result", { type: "tool_result", toolName: "shell", toolCallId: "call-3", content: [] });
    expect(state3.interval).toBeUndefined();

    await rootRegistry.emit("session_tree", { type: "session_tree" }, { hasUI: true });
    expect(state2.interval).toBeUndefined();

    const state4: any = { startedAt: Date.now() };
    rootTool.renderResult({ content: [{ type: "text", text: "4" }] }, { expanded: false, isPartial: true }, {} as any, { toolCallId: "call-4", args: { workdir: "." }, cwd: process.cwd(), state: state4, invalidate: vi.fn() });
    await rootRegistry.emit("agent_end", { type: "agent_end", messages: [] }, { hasUI: true });
    expect(state4.interval).toBeUndefined();

    const state5: any = { startedAt: Date.now() };
    rootTool.renderResult({ content: [{ type: "text", text: "5" }] }, { expanded: false, isPartial: true }, {} as any, { toolCallId: "call-5", args: { workdir: "." }, cwd: process.cwd(), state: state5, invalidate: vi.fn() });
    await rootRegistry.emit("session_start", { reason: "switch" }, { hasUI: true });
    expect(state5.interval).toBeUndefined();

    await subRegistry.emit("session_shutdown", { reason: "quit" }, { hasUI: false });
    await rootRegistry.emit("session_shutdown", { reason: "quit" }, { hasUI: true });
    inv1.mockClear();
    inv2.mockClear();
    subInv.mockClear();
    execInvalidate.mockClear();
    vi.advanceTimersByTime(3_000);
    expect(inv1).not.toHaveBeenCalled();
    expect(inv2).not.toHaveBeenCalled();
    expect(subInv).not.toHaveBeenCalled();
    expect(execInvalidate).not.toHaveBeenCalled();
  });

  it("avoids creating executors during pure rendering and bounds/clears the builtin executor cache", async () => {
    // Intent: renderCall/renderResult must never construct unused shell executors, and execution caches
    // must be bounded across workdirs and cleared on session lifecycle boundaries.
    const createdToolCwds: string[] = [];
    const createdDefCwds: string[] = [];
    const registry = createToolRegistry();
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: (cwd) => {
        createdToolCwds.push(cwd);
        return { execute: async () => ({ content: [{ type: "text", text: cwd }] }) };
      },
      createBuiltInBashToolDefinition: (cwd) => {
        createdDefCwds.push(cwd);
        return { renderResult: () => ({ render: () => ["builtin"], invalidate: () => {} }) };
      },
    });
    const tool = registry.getTool("shell");

    // Pure rendering with and without custom definition never constructs the execution tool.
    tool.renderCall({ command: "echo hi", workdir: "." }, {} as any, { cwd: process.cwd(), state: {} });
    tool.renderResult(
      { content: [{ type: "text", text: "ok" }] },
      { expanded: false, isPartial: false },
      {} as any,
      { lastComponent: undefined, args: { workdir: "." }, cwd: process.cwd(), state: {} },
    );
    expect(createdToolCwds).toEqual([]);
    expect(createdDefCwds).toHaveLength(1);

    // Execute across 20 distinct workdirs to exceed the bounded cache size, then revisit the first workdir.
    for (let i = 0; i < 20; i += 1) {
      await tool.execute(`call-${i}`, { command: "pwd", workdir: `/tmp/pi-shell-cache-${i}` }, undefined, undefined, { cwd: process.cwd() });
    }
    expect(createdToolCwds).toHaveLength(20);
    // Most recent entry is still cached (reused without creating a new tool).
    await tool.execute("call-recent", { command: "pwd", workdir: "/tmp/pi-shell-cache-19" }, undefined, undefined, { cwd: process.cwd() });
    expect(createdToolCwds).toHaveLength(20);
    // Oldest entry was evicted, so revisiting it constructs a fresh tool.
    await tool.execute("call-evicted", { command: "pwd", workdir: "/tmp/pi-shell-cache-0" }, undefined, undefined, { cwd: process.cwd() });
    expect(createdToolCwds).toHaveLength(21);

    // session_shutdown clears the cache completely.
    await registry.emit("session_shutdown", { reason: "quit" });
    await tool.execute("call-after-shutdown", { command: "pwd", workdir: "/tmp/pi-shell-cache-0" }, undefined, undefined, { cwd: process.cwd() });
    expect(createdToolCwds).toHaveLength(22);
  });

  it("allocates a fresh BashRenderText when lastComponent is not a Text instance", () => {
    // Intent: reusing a non-Text component (such as a Container) must not throw on setText.
    const registry = createToolRegistry();
    registerBashRendererTool(registry.pi as any);
    const tool = registry.getTool("shell");
    const nonText = new Container();

    const component = tool.renderResult(
      { content: [{ type: "text", text: "safe shell output" }] },
      { expanded: false, isPartial: false },
      {} as any,
      { lastComponent: nonText, args: { workdir: "." }, cwd: process.cwd(), state: {} },
    );

    expect(component).not.toBe(nonText);
    expect(render(component)).toContain("safe shell output");
  });
});
