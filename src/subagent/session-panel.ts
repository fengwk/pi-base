import {
  AssistantMessageComponent,
  getMarkdownTheme,
  ToolExecutionComponent,
  UserMessageComponent,
  type AgentSessionEvent,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  type Component,
  type KeybindingsManager,
  type TuiMouseEvent,
  matchesKey,
  Spacer,
  type TUI,
  type KeyId,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { JobRegistry } from "../jobs/registry.js";
import { firstLine } from "../jobs/ui/format.js";
import { createJobMessageComponent, JobReceipt } from "../jobs/ui/messages.js";
import type {
  SubagentActiveTool,
  SubagentAssistantMessage,
  SubagentCompletedTool,
  SubagentViewMessage,
  SubagentViewSource,
} from "./runner.js";

type CustomMessage = Extract<SubagentViewMessage, { role: "custom" }>;

const PANEL_MARGIN_ROWS = 2;

function historicalToolDefinition(name: string): ToolDefinition {
  // A definition selects the SDK's expandable default renderer, without replacing its
  // args/result/error/image handling. Historical tools must never be executed here.
  return {
    name,
    label: name,
    description: "",
    parameters: Type.Object({}),
    execute: async () => { throw new Error("Historical tool definitions are render-only"); },
  };
}

export interface SubagentViewportKeybindings {
  pageUp: readonly KeyId[];
  pageDown: readonly KeyId[];
  halfPageUp: readonly KeyId[];
  halfPageDown: readonly KeyId[];
  lineUp: readonly KeyId[];
  lineDown: readonly KeyId[];
  top: readonly KeyId[];
  bottom: readonly KeyId[];
}

const EMPTY_VIEWPORT_KEYBINDINGS: SubagentViewportKeybindings = {
  pageUp: [],
  pageDown: [],
  halfPageUp: [],
  halfPageDown: [],
  lineUp: [],
  lineDown: [],
  top: [],
  bottom: [],
};

function matchesAnyKey(data: string, keys: readonly KeyId[]): boolean {
  return keys.some((key) => matchesKey(data, key));
}

function userText(message: Extract<SubagentViewMessage, { role: "user" }>): string {
  if (typeof message.content === "string") return message.content.trim();
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}

function padToWidth(value: string, width: number): string {
  const clipped = truncateToWidth(value, width, "…");
  return `${clipped}${" ".repeat(Math.max(0, width - visibleWidth(clipped)))}`;
}

function borderLine(theme: Theme, left: string, label: string, right: string, width: number): string {
  const fixedWidth = visibleWidth(left) + visibleWidth(right);
  const available = Math.max(0, width - fixedWidth);
  const clippedLabel = truncateToWidth(firstLine(label), available, "…");
  const fill = "─".repeat(Math.max(0, available - visibleWidth(clippedLabel)));
  return theme.fg("borderAccent", `${left}${clippedLabel}${fill}${right}`);
}

export class SubagentSessionPanel implements Component {
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly done: () => void;
  private readonly sessionId: string;
  private readonly source: SubagentViewSource;
  private readonly jobRegistry: Pick<JobRegistry, "currentSubagentJob" | "isWaiting" | "onChange">;
  private readonly viewportKeybindings: SubagentViewportKeybindings;
  private readonly jobMessageComponents = new Set<JobReceipt>();
  private readonly transcript = new Container();
  private readonly pendingTools = new Map<string, ToolExecutionComponent>();
  private readonly toolComponents = new Set<ToolExecutionComponent>();
  private streamingComponent: AssistantMessageComponent | undefined;
  private toolsExpanded = false;
  private followTail = true;
  private scrollTop = 0;
  private lastMaxScroll = 0;
  private lastViewportHeight = 1;
  private lastRenderedWidth = 0;
  private lastRenderedScrollTop = 0;
  private readonly lastReceiptHeaders = new Map<number, JobReceipt>();
  private closed = false;
  private readonly subscriptions: Array<() => void> = [];

  constructor(options: {
    tui: TUI;
    theme: Theme;
    keybindings: KeybindingsManager;
    done: () => void;
    sessionId: string;
    source: SubagentViewSource;
    jobRegistry: Pick<JobRegistry, "currentSubagentJob" | "isWaiting" | "onChange">;
    viewportKeybindings?: SubagentViewportKeybindings;
  }) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.done = options.done;
    this.sessionId = options.sessionId;
    this.source = options.source;
    this.jobRegistry = options.jobRegistry;
    this.viewportKeybindings = options.viewportKeybindings ?? EMPTY_VIEWPORT_KEYBINDINGS;
    this.rebuildFromSnapshot();
    try {
      this.subscriptions.push(this.source.subscribe((event) => this.handleSessionEvent(event)));
      if (this.source.subscribeRefresh) {
        this.subscriptions.push(this.source.subscribeRefresh(() => {
          if (this.closed) return;
          this.rebuildFromSnapshot();
          this.tui.requestRender();
        }));
      }
      this.subscriptions.push(this.jobRegistry.onChange(() => this.tui.requestRender()));
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private createTool(toolName: string, toolCallId: string, args: unknown): ToolExecutionComponent {
    const component = new ToolExecutionComponent(
      toolName,
      toolCallId,
      args,
      { showImages: true },
      this.source.getToolDefinition(toolName) ?? historicalToolDefinition(toolName),
      this.tui,
      this.source.cwd,
    );
    component.setExpanded(this.toolsExpanded);
    this.toolComponents.add(component);
    return component;
  }

  private addUserMessage(message: Extract<SubagentViewMessage, { role: "user" }>): void {
    const text = userText(message);
    if (!text) return;
    if (this.transcript.children.length > 0) this.transcript.addChild(new Spacer(1));
    this.transcript.addChild(new UserMessageComponent(text, getMarkdownTheme(), 0));
  }

  private addJobMessage(message: CustomMessage): void {
    const component = createJobMessageComponent(message, this.toolsExpanded, { theme: this.theme });
    if (!component) return;
    this.jobMessageComponents.add(component);
    if (this.transcript.children.length > 0) this.transcript.addChild(new Spacer(1));
    this.transcript.addChild(component);
  }

  private addAssistantMessage(message: SubagentAssistantMessage): void {
    const component = new AssistantMessageComponent(message, false, getMarkdownTheme(), "Thinking...", 0);
    this.transcript.addChild(component);
    for (const content of message.content) {
      if (content.type !== "toolCall") continue;
      const tool = this.createTool(content.name, content.id, content.arguments);
      this.transcript.addChild(tool);
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        tool.updateResult({
          content: [{ type: "text", text: message.errorMessage || (message.stopReason === "aborted" ? "Operation aborted" : "Error") }],
          isError: true,
        });
      } else {
        tool.setArgsComplete();
        this.pendingTools.set(content.id, tool);
      }
    }
  }

  private applyActiveTool(snapshot: SubagentActiveTool): void {
    let component = this.pendingTools.get(snapshot.toolCallId);
    if (!component) {
      component = this.createTool(snapshot.toolName, snapshot.toolCallId, snapshot.args);
      this.transcript.addChild(component);
      this.pendingTools.set(snapshot.toolCallId, component);
    } else {
      component.updateArgs(snapshot.args);
    }
    if (snapshot.executionStarted) component.markExecutionStarted();
    if (snapshot.argsComplete) component.setArgsComplete();
    if (snapshot.partialResult !== undefined) component.updateResult({ ...snapshot.partialResult, isError: false }, true);
  }

  private applyToolCompletion(snapshot: SubagentCompletedTool): void {
    const component = this.pendingTools.get(snapshot.toolCallId);
    if (!component) return;
    component.updateResult({ ...snapshot.result, isError: snapshot.isError });
    this.pendingTools.delete(snapshot.toolCallId);
  }

  private applyToolResultMessage(message: Extract<SubagentViewMessage, { role: "toolResult" }>): void {
    const component = this.pendingTools.get(message.toolCallId);
    if (!component) return;
    component.updateResult(message);
    this.pendingTools.delete(message.toolCallId);
  }

  private rebuildFromSnapshot(): void {
    this.lastReceiptHeaders.clear();
    this.streamingComponent = undefined;
    this.transcript.clear();
    this.pendingTools.clear();
    this.toolComponents.clear();
    this.jobMessageComponents.clear();
    for (const message of this.source.getMessages()) {
      if (message.role === "user") {
        this.addUserMessage(message);
      } else if (message.role === "assistant") {
        this.addAssistantMessage(message);
      } else if (message.role === "toolResult") {
        this.applyToolResultMessage(message);
      } else if (message.role === "custom") {
        this.addJobMessage(message);
      }
    }

    const streamingMessage = this.source.getStreamingMessage();
    if (streamingMessage) {
      this.streamingComponent = new AssistantMessageComponent(streamingMessage, false, getMarkdownTheme(), "Thinking...", 0);
      this.transcript.addChild(this.streamingComponent);
      for (const content of streamingMessage.content) {
        if (content.type !== "toolCall" || this.pendingTools.has(content.id)) continue;
        const component = this.createTool(content.name, content.id, content.arguments);
        this.transcript.addChild(component);
        this.pendingTools.set(content.id, component);
      }
    }
    for (const tool of this.source.getCompletedTools()) this.applyToolCompletion(tool);
    for (const tool of this.source.getActiveTools()) this.applyActiveTool(tool);
  }

  private ensureStreamingTool(toolCallId: string, toolName: string, args: unknown): ToolExecutionComponent {
    let component = this.pendingTools.get(toolCallId);
    if (!component) {
      component = this.createTool(toolName, toolCallId, args);
      this.transcript.addChild(component);
      this.pendingTools.set(toolCallId, component);
    } else {
      component.updateArgs(args);
    }
    return component;
  }

  private handleSessionEvent(event: AgentSessionEvent): void {
    if (this.closed) return;
    if (event.type === "entry_appended" && event.entry.type === "custom_message") {
      // Pi refreshes the entire committed batch before emitting its first entry.
      this.rebuildFromSnapshot();
    } else if (event.type === "message_start") {
      if (event.message.role === "user") {
        this.addUserMessage(event.message);
      } else if (event.message.role === "assistant") {
        this.streamingComponent = new AssistantMessageComponent(event.message, false, getMarkdownTheme(), "Thinking...", 0);
        this.transcript.addChild(this.streamingComponent);
      } else if (event.message.role === "custom") {
        this.addJobMessage(event.message);
      }
    } else if (event.type === "message_update" && event.message.role === "assistant") {
      if (!this.streamingComponent) {
        this.streamingComponent = new AssistantMessageComponent(event.message, false, getMarkdownTheme(), "Thinking...", 0);
        this.transcript.addChild(this.streamingComponent);
      } else {
        this.streamingComponent.updateContent(event.message);
      }
      for (const content of event.message.content) {
        if (content.type === "toolCall") this.ensureStreamingTool(content.id, content.name, content.arguments);
      }
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      this.streamingComponent?.updateContent(event.message);
      if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
        const errorText = event.message.errorMessage || (event.message.stopReason === "aborted" ? "Operation aborted" : "Error");
        for (const component of this.pendingTools.values()) {
          component.updateResult({ content: [{ type: "text", text: errorText }], isError: true });
        }
        this.pendingTools.clear();
      } else {
        for (const content of event.message.content) {
          if (content.type !== "toolCall") continue;
          const component = this.ensureStreamingTool(content.id, content.name, content.arguments);
          component.setArgsComplete();
        }
      }
      this.streamingComponent = undefined;
    } else if (event.type === "message_end" && event.message.role === "toolResult") {
      this.applyToolResultMessage(event.message);
    } else if (event.type === "tool_execution_start") {
      this.ensureStreamingTool(event.toolCallId, event.toolName, event.args).markExecutionStarted();
    } else if (event.type === "tool_execution_update") {
      const component = this.ensureStreamingTool(event.toolCallId, event.toolName, event.args);
      component.markExecutionStarted();
      component.updateResult({ ...event.partialResult, isError: false }, true);
    } else if (event.type === "tool_execution_end") {
      this.applyToolCompletion(event);
    }
    this.tui.requestRender();
  }

  private moveScroll(delta: number): void {
    this.followTail = false;
    this.scrollTop = Math.max(0, Math.min(this.lastMaxScroll, this.scrollTop + delta));
    if (this.scrollTop >= this.lastMaxScroll) this.followTail = true;
    this.tui.requestRender();
  }

  private moveToTop(followWhenUnscrollable: boolean): void {
    this.scrollTop = 0;
    this.followTail = followWhenUnscrollable && this.lastMaxScroll === 0;
    this.tui.requestRender();
  }

  private moveToBottom(): void {
    this.followTail = true;
    this.scrollTop = this.lastMaxScroll;
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (matchesAnyKey(data, this.viewportKeybindings.pageUp)) {
      this.moveScroll(-this.lastViewportHeight);
      return;
    }
    if (matchesAnyKey(data, this.viewportKeybindings.pageDown)) {
      this.moveScroll(this.lastViewportHeight);
      return;
    }
    if (matchesAnyKey(data, this.viewportKeybindings.halfPageUp)) {
      this.moveScroll(-Math.max(1, Math.floor(this.lastViewportHeight / 2)));
      return;
    }
    if (matchesAnyKey(data, this.viewportKeybindings.halfPageDown)) {
      this.moveScroll(Math.max(1, Math.floor(this.lastViewportHeight / 2)));
      return;
    }
    if (matchesAnyKey(data, this.viewportKeybindings.lineUp)) {
      this.moveScroll(-1);
      return;
    }
    if (matchesAnyKey(data, this.viewportKeybindings.lineDown)) {
      this.moveScroll(1);
      return;
    }
    if (matchesAnyKey(data, this.viewportKeybindings.top)) {
      this.moveToTop(true);
      return;
    }
    if (matchesAnyKey(data, this.viewportKeybindings.bottom)) {
      this.moveToBottom();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.done();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.moveScroll(-1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down")) {
      this.moveScroll(1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageUp")) {
      this.moveScroll(-this.lastViewportHeight);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageDown")) {
      this.moveScroll(this.lastViewportHeight);
      return;
    }
    if (this.keybindings.matches(data, "tui.editor.cursorLineStart")) {
      this.moveToTop(false);
      return;
    }
    if (this.keybindings.matches(data, "tui.editor.cursorLineEnd")) {
      this.moveToBottom();
      return;
    }
    if (this.keybindings.matches(data, "app.tools.expand")) {
      this.toolsExpanded = !this.toolsExpanded;
      for (const component of this.toolComponents) component.setExpanded(this.toolsExpanded);
      for (const component of this.jobMessageComponents) component.setExpanded(this.toolsExpanded);
      this.tui.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): { handled?: boolean } | undefined {
    if (this.closed || event.type !== "click" || event.button !== "left") return undefined;
    // The framed panel's first row is a border; map using the last rendered scroll position.
    if (event.y < 1 || event.y >= this.lastViewportHeight + 1 || event.x < 1 || event.x >= this.lastRenderedWidth - 1) return undefined;
    const transcriptY = this.lastRenderedScrollTop + event.y - 1;
    const receipt = this.lastReceiptHeaders.get(transcriptY);
    if (!receipt) return undefined;
    const expanded = receipt.toggle();
    // Leave space for details only when expanding a title on the very last visible row.
    this.scrollTop = expanded && event.y === this.lastViewportHeight ? transcriptY : this.lastRenderedScrollTop;
    this.followTail = false;
    this.lastReceiptHeaders.clear();
    this.tui.requestRender();
    return { handled: true };
  }

  invalidate(): void {
    this.transcript.invalidate();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(4, width);
    const innerWidth = Math.max(1, safeWidth - 2);
    this.lastRenderedWidth = safeWidth;
    const maxHeight = Math.max(4, this.tui.terminal.rows - PANEL_MARGIN_ROWS);
    const viewportHeight = Math.max(1, maxHeight - 2);
    const transcriptLines: string[] = [];
    this.lastReceiptHeaders.clear();
    for (const child of this.transcript.children) {
      const lines = child.render(innerWidth);
      if (child instanceof JobReceipt && lines.length > 0) this.lastReceiptHeaders.set(transcriptLines.length, child);
      for (const line of lines) transcriptLines.push(line);
    }
    const contentLines = transcriptLines.length > 0
      ? transcriptLines
      : [this.theme.fg("muted", "Waiting for subagent output...")];
    const maxScroll = Math.max(0, contentLines.length - viewportHeight);
    if (this.followTail) this.scrollTop = maxScroll;
    else this.scrollTop = Math.min(this.scrollTop, maxScroll);
    this.lastMaxScroll = maxScroll;
    this.lastViewportHeight = viewportHeight;
    this.lastRenderedScrollTop = this.scrollTop;

    const job = this.jobRegistry.currentSubagentJob(this.sessionId);
    const waiting = this.jobRegistry.isWaiting(this.sessionId);
    const status = waiting && job?.state !== "stopping" ? "waiting" : job?.state ?? this.source.status ?? "finished";
    const agentType = job?.agentType ?? this.source.agentType ?? "unknown";
    const turns = job?.turns ?? this.source.turns ?? 0;
    const toolCount = job?.toolCount ?? this.source.toolCount ?? 0;
    const model = this.source.getModel?.();
    const modelLabel = model ? ` · ${model.provider}/${model.modelId}` : "";
    const thinkingLevel = this.source.getThinkingLevel?.();
    const thinkingLabel = thinkingLevel ? ` · thinking: ${thinkingLevel}` : "";
    const activity = job?.lastActivity?.replace(/\s+/g, " ").trim();
    const title = ` subagent ${agentType} · ${status}${modelLabel}${thinkingLabel} · turns: ${turns} · tool calls: ${toolCount}${activity ? ` · ${activity}` : ""} `;
    const visible = contentLines.slice(this.scrollTop, this.scrollTop + viewportHeight);
    while (visible.length < viewportHeight) visible.push("");

    return [
      borderLine(this.theme, "╭─", title, "╮", safeWidth),
      ...visible.map((line) => `${this.theme.fg("borderAccent", "│")}${padToWidth(line, innerWidth)}${this.theme.fg("borderAccent", "│")}`),
      borderLine(this.theme, "╰─", ` session ${this.sessionId} `, "╯", safeWidth),
    ];
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const unsubscribe of this.subscriptions.splice(0).reverse()) unsubscribe();
  }
}
