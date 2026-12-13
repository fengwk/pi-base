import { initTheme, ToolExecutionComponent, type AgentSessionEvent, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, Text, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import type { SubagentViewMessage, SubagentViewSource } from "../src/subagent/runner.js";
import { SubagentSessionPanel, type SubagentViewportKeybindings } from "../src/subagent/session-panel.js";
import { createLiveViewSource } from "../src/subagent/session-view.js";
import { JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE, JOB_STEER_MESSAGE } from "../src/jobs/records.js";
import { draft, gate, setup } from "./support/offline-session.js";

initTheme("dark", false);

function createHarness(
  initialMessages: readonly SubagentViewMessage[] = [],
  sourceOverrides: Partial<ConstructorParameters<typeof SubagentSessionPanel>[0]["source"]> = {},
  viewportKeybindings?: SubagentViewportKeybindings,
  rows = 12,
  expandKey = "expand",
) {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const requestRender = vi.fn();
  const done = vi.fn();
  const unsubscribeJobRegistry = vi.fn();
  const currentJob = {
    id: "job-1", kind: "subagent", sessionId: "child-1", ownerSessionId: "root", rootSessionId: "root",
    startedAt: 1, summary: "inspect", state: "running", agentType: "explorer", turns: 1, toolCount: 1,
  };
  let waiting = false;
  const jobRegistry = {
    currentSubagentJob: (sessionId: string) => sessionId === "child-1" ? currentJob : undefined,
    isWaiting: (sessionId: string) => sessionId === "child-1" && waiting,
    onChange: () => unsubscribeJobRegistry,
  };
  const source: SubagentViewSource = {
    cwd: "/tmp/work",
    getModel: () => ({ provider: "minimax-cn", modelId: "MiniMax-M3" }),
    getThinkingLevel: () => "high",
    getMessages: () => initialMessages,
    getStreamingMessage: () => undefined,
    getActiveTools: () => [],
    getCompletedTools: () => [],
    getToolDefinition: () => undefined,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ...sourceOverrides,
  };
  const bindings = new Map([
    ["cancel", "tui.select.cancel"],
    ["up", "tui.select.up"],
    ["down", "tui.select.down"],
    ["page-up", "tui.select.pageUp"],
    ["page-down", "tui.select.pageDown"],
    ["home", "tui.editor.cursorLineStart"],
    ["end", "tui.editor.cursorLineEnd"],
    [expandKey, "app.tools.expand"],
  ]);
  const panel = new SubagentSessionPanel({
    tui: { terminal: { rows }, requestRender } as never,
    theme: { fg: (_color: string, text: string) => text } as never,
    keybindings: {
      matches: (data: string, binding: string) => bindings.get(data) === binding,
      getKeys: () => [],
    } as never,
    done,
    sessionId: "child-1",
    source,
    jobRegistry: jobRegistry as never,
    viewportKeybindings,
  });
  return {
    panel,
    done,
    requestRender,
    unsubscribeJobRegistry,
    setWaiting(value: boolean) { waiting = value; },
    emit(event: AgentSessionEvent) {
      for (const listener of listeners) listener(event);
    },
  };
}

describe("SubagentSessionPanel", () => {
  it("reconciles real boundary receipts, synchronous commits and ordinary custom messages", async () => {
    // Intent: Pi commits a whole boundary before emitting each entry; repeated text is not an identity.
    const reached = gate(), release = gate();
    const { session } = await setup([{ text: "first-answer" }, { text: "next-answer" }], (pi) => {
      pi.on("turn_end", (event) => event.turnIndex === 0 ? {
        entries: [draft(JOB_RESULT_MESSAGE, "receipt\nexpanded-result"), draft(JOB_REMINDER_MESSAGE, "reminder")], continue: true,
      } : undefined);
    });
    const refresh = new Set<() => void>();
    const events: string[] = [];
    const open = () => createHarness([], {
      getMessages: () => session.messages,
      subscribe: (listener) => session.subscribe((event) => {
        if (event.type === "entry_appended" && event.entry.type === "custom_message") events.push(event.type);
        if (event.type === "message_start" && event.message.role === "custom") events.push(event.type);
        listener(event);
      }),
      subscribeRefresh(listener) { refresh.add(listener); return () => refresh.delete(listener); },
    }, undefined, 80).panel;
    const panel = open();
    const original = session.agent.finishTurn!;
    session.agent.finishTurn = async (turn, signal) => {
      const result = await original.call(session.agent, turn, signal);
      if (!session.messages.some((m) => m.role === "custom" && m.customType === JOB_STEER_MESSAGE)) {
        reached.open();
        await release.wait;
        for (let i = 0; i < 2; i++) session.sessionManager.appendCustomMessageEntry(JOB_STEER_MESSAGE, "same-input", true);
        session.refreshContext();
        for (const listener of refresh) listener();
      }
      return result ?? undefined;
    };
    const run = session.prompt("initial-question");
    try {
      await reached.wait;
      expect(events).toEqual(["entry_appended", "entry_appended"]);
      const collapsed = panel.render(120).join("\n");
      expect(collapsed.match(/Job result/g)).toHaveLength(1);
      expect(collapsed).not.toContain("expanded-result");
      panel.handleInput("expand");
      release.open();
      await run;
      expect(panel.render(120).join("\n").match(/same-input/g)).toHaveLength(2);
      await session.sendCustomMessage({ customType: JOB_STEER_MESSAGE, content: "same-input", display: true });
      expect(events.at(-1)).toBe("message_start");
      const live = panel.render(120).join("\n");
      for (const token of ["initial-question", "first-answer", "receipt", "expanded-result", "reminder", "next-answer"]) {
        expect(live.split(token)).toHaveLength(2);
      }
      expect(live.match(/same-input/g)).toHaveLength(3);
      const reopened = open();
      try {
        reopened.handleInput("expand");
        expect(reopened.render(120).join("\n")).toBe(live);
      } finally { reopened.dispose(); }
    } finally { release.open(); panel.dispose(); await run; }
    expect(refresh.size).toBe(0);
  });

  it("renders the waiting hint without rendering an empty transcript container", () => {
    // The panel builds transcript lines once; the waiting fallback must not mutate an empty render buffer.
    const { panel } = createHarness();
    const renderTranscript = vi.spyOn(Container.prototype, "render");
    try {
      expect(panel.render(120).join("\n")).toContain("Waiting for subagent output...");
      expect(panel.render(120).join("\n")).toContain("Waiting for subagent output...");
      expect(renderTranscript).not.toHaveBeenCalled();
    } finally {
      renderTranscript.mockRestore();
      panel.dispose();
    }
  });

  it.each([false, true])("expands missing historical definitions with SDK defaults (error=%s)", (isError) => {
    // Real SDK components prove that an unknown historical tool no longer uses the
    // fixed generic truncation path, including arguments, errors and image content.
    const updateResult = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
    const messages = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "historical", name: "removed-tool", arguments: { path: "args-sentinel" } }],
        stopReason: "toolUse", timestamp: 1,
      },
      {
        role: "toolResult", toolCallId: "historical", toolName: "removed-tool",
        content: [
          { type: "text", text: Array.from({ length: 15 }, (_, i) => `result-line-${i + 1}-end`).join("\n") },
          { type: "image", data: "", mimeType: "image/png" },
        ],
        isError, timestamp: 2,
      },
    ] as unknown as SubagentViewMessage[];
    const harness = createHarness(messages, {}, undefined, 60);
    try {
      const collapsed = harness.panel.render(120).join("\n");
      expect(collapsed).toContain("args-sentinel");
      expect(collapsed).toContain("result-line-10-end");
      expect(collapsed).not.toContain("result-line-11-end");
      // The SDK appends one image fallback line to the 15 text lines.
      expect(collapsed).toContain("6 more lines");
      expect(updateResult).toHaveBeenCalledWith(messages[1]);
      const toolTitleRow = collapsed.split("\n").findIndex(line => line.includes("removed-tool"));
      expect(toolTitleRow).toBeGreaterThan(0);
      expect(harness.panel.handleMouse?.({
        type: "click", button: "left", x: 5, y: toolTitleRow, screenX: 5, screenY: toolTitleRow,
        width: 120, height: collapsed.split("\n").length, shift: false, alt: false, ctrl: false,
      })).toBeUndefined();
      harness.panel.handleInput("expand");
      const expanded = harness.panel.render(120).join("\n");
      expect(expanded).toContain("result-line-15-end");
      expect(expanded).toContain("path: args-sentinel");
      expect(expanded).toContain("image/png");
      expect(expanded).not.toContain("more lines");
      harness.panel.handleInput("expand");
      expect(harness.panel.render(120).join("\n")).toBe(collapsed);
    } finally {
      harness.panel.dispose();
      updateResult.mockRestore();
    }
  });

  it("preserves existing definitions and custom SDK renderers", () => {
    // Nullish fallback must not replace either custom renderer or its render context.
    const renderCall = vi.fn(() => new Text("custom call", 0, 0));
    const renderResult = vi.fn((_result, options) => new Text(`custom result expanded=${options.expanded}`, 0, 0));
    const execute = vi.fn();
    const definition: ToolDefinition = {
      name: "known", label: "Known", description: "", parameters: Type.Object({}),
      execute, renderCall, renderResult,
    };
    const harness = createHarness([], { getToolDefinition: () => definition }, undefined, 40);
    try {
      harness.emit({ type: "tool_execution_start", toolCallId: "known-call", toolName: "known", args: { value: 7 } });
      harness.emit({
        type: "tool_execution_end", toolCallId: "known-call", toolName: "known",
        result: { content: [{ type: "text", text: "result" }], details: { value: 8 } }, isError: true,
      });
      expect(harness.panel.render(120).join("\n")).toContain("custom result expanded=false");
      harness.panel.handleInput("expand");
      expect(harness.panel.render(120).join("\n")).toContain("custom result expanded=true");
      expect(renderCall).toHaveBeenCalledWith({ value: 7 }, expect.anything(), expect.objectContaining({ expanded: true }));
      expect(renderResult).toHaveBeenLastCalledWith(
        { content: [{ type: "text", text: "result" }], details: { value: 8 } },
        { expanded: true, isPartial: false }, expect.anything(), expect.objectContaining({ isError: true }),
      );
      expect(execute).not.toHaveBeenCalled();
    } finally {
      harness.panel.dispose();
    }
  });

  it("renders live assistant text and tool execution with the main Pi components", () => {
    // Intent: the overlay must consume the same message/tool event stream as the main chat renderer.
    const harness = createHarness([], {}, undefined, 24);
    const assistant = {
      role: "assistant",
      content: [{ type: "text", text: "Inspecting files" }],
      stopReason: "stop",
      timestamp: Date.now(),
      api: "test",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } as never;
    harness.emit({ type: "message_start", message: assistant });
    harness.emit({ type: "message_update", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "" } } as never);
    harness.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "src/a.ts" } });
    harness.emit({
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "1|alpha" }], details: undefined },
      isError: false,
    });

    const output = harness.panel.render(120).join("\n");
    expect(output).toContain("subagent explorer · running · minimax-cn/MiniMax-M3 · thinking: high · turns: 1 · tool calls: 1");
    expect(output).toContain("Inspecting files");
    expect(output).toContain("read");
    expect(output).not.toContain("├─");
    expect(harness.requestRender).toHaveBeenCalled();
  });

  it("renders job steer, result, and reminder messages from history and live events with expansion", () => {
    // Intent: job-specific transcript messages use the same renderer in persisted and live views.
    const history = [JOB_STEER_MESSAGE, JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE].map((customType) => ({
      role: "custom", customType, content: `history-${customType}-full`, display: true, details: undefined, timestamp: 1,
    })) as never;
    const harness = createHarness(history, {}, undefined, 40);
    try {
      const collapsed = harness.panel.render(150).join("\n");
      expect(collapsed).toContain("Steer from parent");
      expect(collapsed).not.toContain("history-pi-base-job-steer-full");
      expect(collapsed).toContain("Jobs");
      expect(collapsed).not.toContain("history-pi-base-job-result-full");
      harness.emit({
        type: "message_start",
        message: {
          role: "custom", customType: JOB_STEER_MESSAGE, content: "live-steer-full", display: true,
          details: undefined, timestamp: 2,
        },
      } as never);
      expect(harness.panel.render(150).join("\n")).toContain("Steer from parent");
      expect(harness.panel.render(150).join("\n")).not.toContain("live-steer-full");
      harness.panel.handleInput("expand");
      const expanded = harness.panel.render(150).join("\n");
      expect(expanded).toContain("history-pi-base-job-steer-full");
      expect(expanded).toContain("history-pi-base-job-result-full");
      expect(expanded).toContain("history-pi-base-job-reminder-full");
      expect(expanded).toContain("live-steer-full");
    } finally {
      harness.panel.dispose();
    }
  });

  it("forwards left clicks from the visible transcript row to the receipt title", () => {
    // Intent: translate framed viewport coordinates through the current transcript scroll offset.
    const history = [
      ...Array.from({ length: 12 }, (_, index) => ({ role: "user", content: `older-${index}`, timestamp: index })),
      { role: "custom", customType: JOB_RESULT_MESSAGE, content: "click-result-full\n" + "detail\n".repeat(20), display: true, details: undefined, timestamp: 20 },
    ] as never;
    const harness = createHarness(history);
    try {
      const before = harness.panel.render(120);
      const titleRow = before.findIndex(line => line.includes("Job result"));
      expect(titleRow).toBeGreaterThan(0);
      expect(before.join("\n")).not.toContain("older-0");
      const click = (button: TuiMouseEvent["button"], x = 5) => harness.panel.handleMouse({
        type: "click", button, x, y: titleRow, screenX: x, screenY: titleRow + 1,
        width: 120, height: before.length, shift: false, alt: false, ctrl: false,
      });
      expect(click("left", 0)).toBeUndefined();
      expect(click("left", 119)).toBeUndefined();
      expect(click("right")).toBeUndefined();
      expect(harness.panel.render(120).join("\n")).not.toContain("click-result-full");
      expect(click("left")).toEqual({ handled: true });
      const after = harness.panel.render(120).join("\n");
      expect(after).toContain("▾ Job result");
      expect(after).toContain("click-result-full");
      expect(after).not.toContain("older-0");
    } finally {
      harness.panel.dispose();
    }
  });

  it("keeps local receipt toggles separate from remapped global expansion", () => {
    // Intent: a customized global binding applies to all receipts, while a later click remains local.
    const history = ["first-result", "second-result"].map((content, index) => ({
      role: "custom", customType: JOB_RESULT_MESSAGE, content, display: true, details: undefined, timestamp: index,
    })) as never;
    const harness = createHarness(history, {}, undefined, 12, "alt+o");
    try {
      harness.panel.handleInput("ctrl+o");
      expect(harness.panel.render(120).join("\n")).not.toContain("first-result");
      harness.panel.handleInput("alt+o");
      let output = harness.panel.render(120).join("\n");
      expect(output).toContain("first-result");
      expect(output).toContain("second-result");
      const firstTitleRow = output.split("\n").findIndex(line => line.includes("▾ Job result"));
      expect(firstTitleRow).toBeGreaterThan(0);
      expect(harness.panel.handleMouse?.({
        type: "click", button: "left", x: 5, y: firstTitleRow, screenX: 5, screenY: firstTitleRow,
        width: 120, height: 10, shift: false, alt: false, ctrl: false,
      })).toEqual({ handled: true });
      output = harness.panel.render(120).join("\n");
      expect(output).not.toContain("first-result");
      expect(output).toContain("second-result");
      expect(output).toMatch(/▸ Job result/);
      expect(output).toMatch(/▾ Job result/);
      harness.panel.handleInput("alt+o");
      expect(harness.panel.render(120).join("\n").match(/▸ Job result/g)).toHaveLength(2);
      harness.panel.handleInput("alt+o");
      expect(harness.panel.render(120).join("\n").match(/▾ Job result/g)).toHaveLength(2);
    } finally {
      harness.panel.dispose();
    }
  });

  it("shows waiting while retaining live job progress", () => {
    // Intent: the shared job table is authoritative for progress, with waiting represented in the title.
    const harness = createHarness();
    try {
      harness.setWaiting(true);
      const output = harness.panel.render(150).join("\n");
      expect(output).toContain("subagent explorer · waiting");
      expect(output).toContain("turns: 1 · tool calls: 1");
    } finally {
      harness.panel.dispose();
    }
  });

  it("replays completed parallel tools when opened while a sibling is still running", () => {
    // Intent: a panel opened after one parallel tool ended must use the live completion snapshot;
    // the core delays persisted toolResult messages until every sibling finishes.
    const initialMessages = [{
      role: "assistant",
      content: [
        { type: "toolCall", id: "finished-call", name: "finished-tool", arguments: { value: "a" } },
        { type: "toolCall", id: "running-call", name: "running-tool", arguments: { value: "b" } },
      ],
      stopReason: "toolUse",
      timestamp: 1,
      api: "test",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }] as never;
    const harness = createHarness(initialMessages, {
      getCompletedTools: () => [{
        toolCallId: "finished-call",
        result: { content: [{ type: "text", text: "finished result" }], details: undefined },
        isError: false,
      }],
      getActiveTools: () => [{
        toolCallId: "running-call",
        toolName: "running-tool",
        args: { value: "b" },
        executionStarted: true,
        argsComplete: true,
      }],
    });

    harness.panel.handleInput("home");
    expect(harness.panel.render(120).join("\n")).toContain("finished result");
  });

  it("settles a pending tool from its persisted result when the execution-end event was missed", () => {
    // Intent: the persisted message is the final fallback if a live panel did not observe
    // tool_execution_end, so the card must not remain pending until the panel is reopened.
    const harness = createHarness([{
      role: "assistant",
      content: [{ type: "toolCall", id: "missed-call", name: "missed-tool", arguments: { value: "a" } }],
      stopReason: "toolUse",
      timestamp: 1,
      api: "test",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }] as never);
    harness.emit({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "missed-call",
        toolName: "missed-tool",
        content: [{ type: "text", text: "persisted fallback result" }],
        details: undefined,
        isError: false,
        timestamp: 2,
      },
    } as never);
    expect(harness.panel.render(120).join("\n")).toContain("persisted fallback result");
  });

  it("rebuilds persisted and active tool state, then handles live error and navigation events", () => {
    // Intent: reopening a panel must reconstruct tool state and continue consuming every live update path.
    const initialMessages = [
      { role: "user", content: "inspect the file", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "saved-call", name: "read", arguments: { path: "saved.ts" } }],
        stopReason: "toolUse",
        timestamp: 2,
        api: "test",
        provider: "test",
        model: "test",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
      { role: "toolResult", toolCallId: "saved-call", toolName: "read", content: [{ type: "text", text: "saved result" }], isError: false, timestamp: 3 },
    ] as never;
    const streaming = {
      role: "assistant",
      content: [
        { type: "text", text: "working" },
        { type: "toolCall", id: "stream-call", name: "grep", arguments: { pattern: "x" } },
      ],
      stopReason: "toolUse",
      timestamp: 4,
      api: "test",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const harness = createHarness(initialMessages, {
      getStreamingMessage: () => streaming as never,
      getActiveTools: () => [{
        toolCallId: "stream-call",
        toolName: "grep",
        args: { pattern: "updated" },
        executionStarted: true,
        argsComplete: true,
        partialResult: { content: [{ type: "text", text: "partial" }], details: undefined },
      }],
    });

    harness.panel.render(100);
    harness.panel.handleInput("home");
    expect(harness.panel.render(100).join("\n")).toContain("inspect the file");
    harness.panel.handleInput("end");
    harness.emit({ type: "message_end", message: streaming } as never);
    const failed = {
      ...streaming,
      content: [{ type: "toolCall", id: "failed-call", name: "write", arguments: { path: "a.ts" } }],
      stopReason: "error",
      errorMessage: "write failed",
    } as never;
    harness.emit({ type: "message_update", message: failed, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "" } } as never);
    harness.emit({
      type: "tool_execution_update",
      toolCallId: "failed-call",
      toolName: "write",
      args: { path: "a.ts" },
      partialResult: { content: [{ type: "text", text: "writing" }], details: undefined },
    });
    harness.emit({ type: "message_end", message: failed } as never);
    expect(harness.panel.render(100).join("\n")).toContain("write failed");

    for (const key of ["down", "page-up", "page-down", "home", "expand"]) harness.panel.handleInput(key);
    harness.panel.invalidate();
    harness.panel.dispose();
    harness.panel.dispose();
    expect(harness.unsubscribeJobRegistry).toHaveBeenCalledTimes(1);
  });

  it("stops following the tail while scrolling and cleans up on close", () => {
    // Intent: inspecting older output must remain stable while live events continue, and closing only unsubscribes the view.
    const messages = Array.from({ length: 8 }, (_, index) => ({
      role: "user",
      content: [{ type: "text", text: `message ${index}` }],
      timestamp: index,
    })) as never;
    const harness = createHarness(messages);
    harness.panel.render(50);
    harness.panel.handleInput("up");
    harness.emit({
      type: "message_start",
      message: { role: "user", content: "new tail sentinel", timestamp: 9 },
    } as never);
    expect(harness.panel.render(50).join("\n")).not.toContain("new tail sentinel");
    harness.panel.handleInput("end");
    expect(harness.panel.render(50).join("\n")).toContain("new tail sentinel");
    harness.panel.handleInput("cancel");
    expect(harness.done).toHaveBeenCalledTimes(1);

    harness.panel.dispose();
    expect(harness.unsubscribeJobRegistry).toHaveBeenCalledTimes(1);
  });

  it("uses configured fullscreen viewport keys for page and edge navigation", () => {
    // Intent: fullscreen key customizations must remain usable inside the overlay after Pi's viewport claims are scoped away.
    const messages = Array.from({ length: 8 }, (_, index) => ({
      role: "user",
      content: [{ type: "text", text: `message ${index}` }],
      timestamp: index,
    })) as never;
    const harness = createHarness(messages, {}, {
      pageUp: ["ctrl+pageUp"],
      pageDown: ["ctrl+pageDown"],
      halfPageUp: ["ctrl+u"],
      halfPageDown: ["ctrl+d"],
      lineUp: ["ctrl+up"],
      lineDown: ["ctrl+down"],
      top: ["ctrl+home"],
      bottom: ["ctrl+end"],
    });

    harness.panel.render(120);
    harness.panel.handleInput("\x1b[1;5H");
    const atTop = harness.panel.render(200).join("\n");
    expect(atTop).toContain("message 0");
    expect(atTop).not.toContain("ctrl+pageUp");
    expect(atTop).not.toContain("ctrl+end");
    expect(atTop).not.toContain("half-page");

    harness.panel.handleInput("\x04");
    expect(harness.panel.render(120).join("\n")).not.toContain("message 0");
    harness.panel.handleInput("\x15");
    expect(harness.panel.render(120).join("\n")).toContain("message 0");
    harness.panel.handleInput("\x1b[6;5~");
    expect(harness.panel.render(120).join("\n")).not.toContain("message 0");
    harness.panel.handleInput("\x1b[5;5~");
    const atTopAfterPage = harness.panel.render(120).join("\n");
    expect(atTopAfterPage).toContain("message 0");
    harness.panel.handleInput("\x1b[1;5B");
    const afterLineDown = harness.panel.render(120).join("\n");
    expect(afterLineDown).not.toBe(atTopAfterPage);
    harness.panel.handleInput("\x1b[1;5A");
    expect(harness.panel.render(120).join("\n")).toBe(atTopAfterPage);
    harness.panel.handleInput("\x1b[1;5F");
    expect(harness.panel.render(120).join("\n")).toContain("message 7");
  });

  it("keeps following new output when top is pressed before scrolling is possible", () => {
    // Intent: top on a short transcript must preserve the same follow-tail semantics as Pi's ScrollView.
    const harness = createHarness(
      [{ role: "user", content: "initial", timestamp: 1 }] as never,
      {},
      {
        pageUp: [],
        pageDown: [],
        halfPageUp: [],
        halfPageDown: [],
        lineUp: [],
        lineDown: [],
        top: ["ctrl+home"],
        bottom: ["ctrl+end"],
      },
    );
    harness.panel.render(120);
    harness.panel.handleInput("\x1b[1;5H");
    for (let index = 0; index < 8; index += 1) {
      harness.emit({
        type: "message_start",
        message: { role: "user", content: `new message ${index}`, timestamp: index + 2 },
      } as never);
    }

    const output = harness.panel.render(120).join("\n");
    expect(output).toContain("new message 7");
  });

  it("preserves regular-mode Home behavior on a short transcript", () => {
    // Intent: the fullscreen ScrollView alignment must not change the existing regular-panel follow-tail behavior.
    const harness = createHarness([{ role: "user", content: "initial", timestamp: 1 }] as never);
    harness.panel.render(120);
    harness.panel.handleInput("home");
    for (let index = 0; index < 8; index += 1) {
      harness.emit({
        type: "message_start",
        message: { role: "user", content: `new message ${index}`, timestamp: index + 2 },
      } as never);
    }

    const output = harness.panel.render(120).join("\n");
    expect(output).toContain("initial");
    expect(output).not.toContain("new message 7");
  });

  it("repositions a last-row receipt only when expanding, not when collapsing", () => {
    // Intent: collapsing an expanded receipt whose header happens to sit on the last visible row
    // must keep the viewport anchored instead of jumping down.
    const history = [
      ...Array.from({ length: 8 }, (_, index) => ({ role: "user", content: `item-${index}`, timestamp: index })),
      { role: "custom", customType: JOB_RESULT_MESSAGE, content: "bottom-receipt-body\nline-2\nline-3", display: true, details: undefined, timestamp: 20 },
    ] as never;
    // rows = 10 -> maxHeight = 8, viewportHeight = 6; the collapsed receipt header lands on the last visible row.
    const harness = createHarness(history, {}, undefined, 10);
    try {
      const initial = harness.panel.render(120);
      const bottomRow = initial.findIndex((line) => line.includes("▸ Job result"));
      expect(bottomRow).toBe(6); // last visible viewport row (1..viewportHeight)
      const clickAt = (y: number) => harness.panel.handleMouse({
        type: "click", button: "left", x: 5, y, screenX: 5, screenY: y + 1,
        width: 120, height: initial.length, shift: false, alt: false, ctrl: false,
      });

      // Expanding a last-row header repositions so the body becomes visible.
      expect(clickAt(bottomRow)).toEqual({ handled: true });
      const expanded = harness.panel.render(120);
      expect(expanded.join("\n")).toContain("bottom-receipt-body");
      expect(expanded.findIndex((line) => line.includes("▾ Job result"))).toBeLessThan(bottomRow);

      // Scroll up until the expanded receipt header sits on the last visible row again, then collapse it.
      while (harness.panel.render(120).findIndex((line) => line.includes("▾ Job result")) !== bottomRow) {
        harness.panel.handleInput("up");
      }
      const beforeCollapse = harness.panel.render(120);
      expect(beforeCollapse[bottomRow]).toContain("▾ Job result");
      const firstVisibleBeforeCollapse = beforeCollapse[1];

      expect(clickAt(bottomRow)).toEqual({ handled: true });
      const afterCollapse = harness.panel.render(120);
      expect(afterCollapse[bottomRow]).toContain("▸ Job result");
      expect(afterCollapse[1]).toBe(firstVisibleBeforeCollapse);
    } finally {
      harness.panel.dispose();
    }
  });

  it.each(["aborted", "error", "length"] as const)("clears unexecuted streaming draft tools on %s without removing parallel executions", (stopReason) => {
    // Intent: aborted/error/length assistant ends never execute streamed toolCall drafts, so createLiveViewSource
    // must purge only those unexecuted drafts and keep already-running parallel tools intact.
    let listener: ((event: AgentSessionEvent) => void) | undefined;
    const fakeSession = {
      messages: [],
      model: undefined,
      thinkingLevel: undefined,
      getToolDefinition: () => undefined,
      subscribe(fn: (event: AgentSessionEvent) => void) {
        listener = fn;
        return () => { listener = undefined; };
      },
    };
    const live = createLiveViewSource(fakeSession as never, "/tmp/work");
    try {
      // Simulate an already-running parallel tool call.
      listener?.({ type: "tool_execution_start", toolCallId: "parallel-running", toolName: "shell", args: { command: "sleep 1" } });

      const draftMessage = {
        role: "assistant",
        content: [
          { type: "toolCall", id: "draft-kept-in-end", name: "write", arguments: { path: "a.ts" } },
          { type: "toolCall", id: "draft-dropped-at-end", name: "edit", arguments: { path: "b.ts" } },
        ],
        stopReason: "stop",
        timestamp: 1,
        api: "test",
        provider: "test",
        model: "test",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      listener?.({ type: "message_start", message: draftMessage } as never);
      listener?.({ type: "message_update", message: draftMessage, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "" } } as never);
      expect(live.source.getActiveTools().map((t) => t.toolCallId)).toEqual([
        "parallel-running",
        "draft-kept-in-end",
        "draft-dropped-at-end",
      ]);

      // End the assistant message with aborted/error/length (one draft still present, one omitted).
      listener?.({
        type: "message_end",
        message: {
          ...draftMessage,
          content: [{ type: "toolCall", id: "draft-kept-in-end", name: "write", arguments: { path: "a.ts" } }],
          stopReason,
        },
      } as never);

      expect(live.source.getActiveTools().map((t) => t.toolCallId)).toEqual(["parallel-running"]);
    } finally {
      live.dispose();
    }
  });
});
