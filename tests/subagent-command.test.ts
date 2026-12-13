import { mkdir } from "node:fs/promises";
import {
  initTheme,
  SessionManager,
  type ExtensionCommandContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type OverlayHandle,
  getKeybindings,
  KeybindingsManager,
  setKeybindings,
  type Terminal,
  type TUI,
  type TuiMouseEvent,
  TUI_KEYBINDINGS,
  TuiAltScreen,
} from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_STATE_ENTRY } from "../src/agent-support.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { registerJobsCommand } from "../src/jobs/ui/command.js";
import { registerSubagentCommand } from "../src/subagent/command.js";
import { jobRegistry } from "../src/jobs/registry.js";
import {
  runSubagent,
  subagentSessionDir,
  type SubagentSession,
  type SubagentViewSource,
} from "../src/subagent/runner.js";
import { createTempWorkspace } from "./helpers.js";

initTheme("dark", false);

type Command = { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> };
type OverlayFactory = (
  tui: TUI,
  theme: Theme,
  keybindings: KeybindingsManager,
  done: (result: void) => void,
) => Component & { dispose?: () => void };

class TestTerminal implements Terminal {
  readonly columns = 120;
  readonly rows = 12;
  readonly kittyProtocolActive = false;
  private onInput: ((data: string) => void) | undefined;

  start(onInput: (data: string) => void): void {
    this.onInput = onInput;
  }

  stop(): void {
    this.onInput = undefined;
  }

  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}

  sendInput(data: string): void {
    this.onInput?.(data);
  }
}

function captureCommand(openJobs: (ctx: ExtensionCommandContext) => Promise<void> = async () => undefined): Command {
  let command: Command | undefined;
  registerSubagentCommand({
    registerCommand(_name: string, value: unknown) {
      command = value as Command;
    },
  } as never, openJobs);
  if (!command) throw new Error("subagent command was not registered");
  return command;
}

function createContext(
  cwd: string,
  custom: (factory: OverlayFactory, options?: unknown) => Promise<void>,
  notifications: string[],
): ExtensionCommandContext {
  return {
    hasUI: true,
    mode: "tui",
    cwd,
    sessionManager: {
      getSessionId: () => "root",
      getEntries: () => [],
    },
    ui: {
      custom,
      notify: (message: string) => notifications.push(message),
    },
  } as never;
}

function renderOverlay(
  factory: OverlayFactory,
  options: {
    keybindings?: KeybindingsManager;
    tui?: TUI;
    done?: () => void;
  } = {},
): Component & { dispose?: () => void } {
  const keybindings = options.keybindings ?? {
    matches: () => false,
    getKeys: () => [],
    getUserBindings: () => ({}),
    setUserBindings: () => undefined,
  } as never;
  return factory(
    options.tui ?? { mode: "fullscreen", terminal: { rows: 24 }, requestRender: () => undefined } as never,
    { fg: (_color: string, text: string) => text } as never,
    keybindings,
    options.done ?? (() => undefined),
  );
}

async function createPersistedSession(cwd: string, sessionId: string, userMessageCount = 1, withReceipt = false): Promise<void> {
  const sessionDir = subagentSessionDir(cwd);
  await mkdir(sessionDir, { recursive: true });
  const session = SessionManager.create(cwd, sessionDir, { id: sessionId });
  session.appendCustomEntry(AGENT_STATE_ENTRY, { name: "explorer" });
  for (let index = 0; index < userMessageCount; index += 1) {
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: `inspect persisted state ${index}` }],
    } as never);
  }
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "finished report" }],
    provider: "actual-provider",
    model: "actual-model",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    stopReason: "stop",
  } as never);
  session.appendModelChange("selected-provider", "selected-but-unused-model");
  session.appendThinkingLevelChange("max");
  if (withReceipt) session.appendCustomMessageEntry(JOB_RESULT_MESSAGE, "command forwarded receipt", true);
}

afterEach(() => {
  jobRegistry.removeForRoot("root");
});

it("scopes real fullscreen navigation to /jobs and releases it on host failure", async () => {
  // Intent: the fullscreen listener must not swallow remapped selection keys or retain them after teardown.
  const previous = getKeybindings();
  const keys = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.altScreen.lineDown": ["ctrl+down"] });
  const terminal = new TestTerminal();
  const tui = new TuiAltScreen(terminal);
  const open = registerJobsCommand({ registerCommand() {} }, { stopJobs: vi.fn(), stopDetached: vi.fn() });
  setKeybindings(keys);
  tui.start();
  try {
    for (const id of ["first", "second"]) jobRegistry.add({
      id, ownerSessionId: "root", rootSessionId: "root", startedAt: 0, state: "running", summary: id,
      kind: "shell", command: id, pid: 42, outputPath: "/missing", workdir: "/work", deadlineAt: 10,
    });
    const ctx = createContext("/work", async (factory, options) => {
      const panel = renderOverlay(factory, { tui, keybindings: keys });
      const overlay = tui.showOverlay(panel);
      (options as { onHandle(handle: OverlayHandle): void }).onHandle(overlay);
      try {
        expect(panel.render(90).join("\n")).toContain("▸ $ first");
        terminal.sendInput("\x1b[1;5B");
        expect(panel.render(90).join("\n")).toContain("▸ $ second");
        terminal.sendInput("X");
        expect(overlay.isFocused()).toBe(false);
        await Promise.resolve();
        expect(overlay.isFocused()).toBe(true);
        throw new Error("host failed");
      } finally { overlay.hide(); }
    }, []);
    ctx.ui.confirm = async () => false;
    await expect(open(ctx)).rejects.toThrow("host failed");
    expect(keys.getKeys("tui.altScreen.lineDown")).toEqual(["ctrl+down"]);
  } finally { tui.stop(); setKeybindings(previous); }
});

describe("/subagent", () => {
  it("routes bare /subagent to the injected jobs UI", async () => {
    // Intent: bare /subagent delegates to the injected jobs UI without opening a viewer overlay.
    const openJobs = vi.fn(async () => undefined);
    const command = captureCommand(openJobs);
    let releasePrompt = (): void => undefined;
    const pendingPrompt = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const source: SubagentViewSource = {
      cwd: "/tmp/work",
      getMessages: () => [],
      getStreamingMessage: () => undefined,
      getActiveTools: () => [],
      getCompletedTools: () => [],
      getToolDefinition: () => undefined,
      subscribe: () => () => undefined,
    };
    const child: SubagentSession = {
      sessionId: "child-live",
      prompt: (_text, onEntered) => {
        onEntered();
        return pendingPrompt;
      },
      collect: () => ({ report: "done", toolCount: 0 }),
      view: source,
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const runPromise = runSubagent(
      { cwd: "/tmp/work", sessionManager: { getSessionId: () => "root", getEntries: () => [] } } as never,
      {
        agentType: "explorer",
        prompt: "inspect",
        childDepth: 2,
        onStarted: () => undefined,
      },
      { spawn: async () => child, resume: async () => child },
    );
    await Promise.resolve();
    await Promise.resolve();

    const originalBindings = {
      "tui.altScreen.pageUp": ["pageUp", "ctrl+alt+u"],
      "tui.altScreen.pageDown": ["pageDown", "ctrl+alt+d"],
      "tui.altScreen.halfPageUp": ["ctrl+u"],
      "tui.altScreen.halfPageDown": ["ctrl+d"],
      "tui.altScreen.lineUp": ["ctrl+up"],
      "tui.altScreen.lineDown": ["ctrl+down"],
      "tui.altScreen.previousPrompt": ["ctrl+shift+up"],
      "tui.altScreen.nextPrompt": ["ctrl+shift+down"],
      "tui.altScreen.search": ["ctrl+alt+f"],
      "tui.altScreen.searchNext": ["enter", "ctrl+g"],
      "tui.altScreen.searchPrevious": ["shift+enter", "ctrl+shift+g"],
      "tui.altScreen.searchClose": ["escape"],
      "tui.altScreen.top": ["home", "ctrl+alt+shift+u"],
      "tui.altScreen.bottom": ["end", "ctrl+alt+shift+d"],
    };
    let activeBindings: Record<string, string | string[]> = { ...originalBindings };
    const keybindings = {
      matches: () => false,
      getKeys: (binding: string) => {
        const keys = activeBindings[binding];
        return keys === undefined ? [] : Array.isArray(keys) ? [...keys] : [keys];
      },
      getUserBindings: () => ({ ...activeBindings }),
      setUserBindings: (next: Record<string, string | string[]>) => {
        activeBindings = { ...next };
      },
    } as never;
    let overlayOptions: unknown;
    const custom = async (factory: OverlayFactory, options?: unknown): Promise<void> => {
      overlayOptions = options;
      const component = renderOverlay(factory, { keybindings });
      try {
        expect(activeBindings).toEqual({
          ...originalBindings,
          "tui.altScreen.pageUp": [],
          "tui.altScreen.pageDown": [],
          "tui.altScreen.halfPageUp": [],
          "tui.altScreen.halfPageDown": [],
          "tui.altScreen.lineUp": [],
          "tui.altScreen.lineDown": [],
          "tui.altScreen.previousPrompt": [],
          "tui.altScreen.nextPrompt": [],
          "tui.altScreen.search": [],
          "tui.altScreen.searchNext": [],
          "tui.altScreen.searchPrevious": [],
          "tui.altScreen.searchClose": [],
          "tui.altScreen.top": [],
          "tui.altScreen.bottom": [],
        });
        expect(component.render(60)).toBeDefined();
        activeBindings = {
          ...activeBindings,
          "tui.altScreen.pageUp": "alt+pageUp",
          "app.tools.expand": "ctrl+x",
        };
      } finally {
        component.dispose?.();
        expect(activeBindings).toEqual({
          ...originalBindings,
          "tui.altScreen.pageUp": "alt+pageUp",
          "app.tools.expand": "ctrl+x",
        });
      }
    };
    const notifications: string[] = [];
    try {
      await command.handler("", createContext("/tmp/work", custom, notifications));
      expect(openJobs).toHaveBeenCalledTimes(1);
      expect(openJobs).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/tmp/work" }));
      expect(overlayOptions).toBeUndefined();
      expect(notifications).toEqual([]);
      expect(child.abort).not.toHaveBeenCalled();
      expect(child.dispose).not.toHaveBeenCalled();
    } finally {
      releasePrompt();
      await runPromise;
    }
    expect(child.dispose).toHaveBeenCalledTimes(1);
  });

  it("routes fullscreen PageUp through TuiAltScreen to the focused session panel", async () => {
    // Intent: exercise Pi's real input-listener order, not only the keybinding snapshot passed to the panel.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousKeybindings = getKeybindings();
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    const terminal = new TestTerminal();
    const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.altScreen.pageUp": ["pageUp", "ctrl+alt+u"],
      "tui.altScreen.pageDown": ["pageDown", "ctrl+alt+d"],
      "tui.altScreen.halfPageUp": ["ctrl+u", "ctrl+shift+up"],
      "tui.altScreen.halfPageDown": ["ctrl+d", "ctrl+shift+down"],
      "tui.altScreen.lineUp": ["ctrl+up"],
      "tui.altScreen.lineDown": ["ctrl+down"],
      "tui.altScreen.search": ["ctrl+alt+f"],
      "tui.altScreen.top": ["home", "ctrl+home"],
      "tui.altScreen.bottom": ["end", "ctrl+end"],
    });
    const originalFullscreenBindings = {
      pageUp: [...keybindings.getKeys("tui.altScreen.pageUp")],
      previousPrompt: [...keybindings.getKeys("tui.altScreen.previousPrompt")],
      nextPrompt: [...keybindings.getKeys("tui.altScreen.nextPrompt")],
      lineUp: [...keybindings.getKeys("tui.altScreen.lineUp")],
      lineDown: [...keybindings.getKeys("tui.altScreen.lineDown")],
      search: [...keybindings.getKeys("tui.altScreen.search")],
      searchNext: [...keybindings.getKeys("tui.altScreen.searchNext")],
      searchPrevious: [...keybindings.getKeys("tui.altScreen.searchPrevious")],
      searchClose: [...keybindings.getKeys("tui.altScreen.searchClose")],
    };
    const tui = new TuiAltScreen(terminal);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    setKeybindings(keybindings);
    tui.start();
    try {
      await createPersistedSession(cwd, "scroll-child", 12);
      const command = captureCommand();
      const custom = async (factory: OverlayFactory): Promise<void> => {
        const component = renderOverlay(factory, { keybindings, tui });
        tui.showOverlay(component, { width: "100%", maxHeight: "100%" });
        try {
          expect(keybindings.getKeys("tui.altScreen.pageUp")).toEqual([]);
          expect(keybindings.getKeys("tui.altScreen.previousPrompt")).toEqual([]);
          expect(keybindings.getKeys("tui.altScreen.nextPrompt")).toEqual([]);
          expect(keybindings.getKeys("tui.altScreen.lineUp")).toEqual([]);
          expect(keybindings.getKeys("tui.altScreen.lineDown")).toEqual([]);
          expect(keybindings.getKeys("tui.altScreen.search")).toEqual([]);
          expect(keybindings.getKeys("tui.altScreen.searchNext")).toEqual([]);
          expect(keybindings.getKeys("tui.altScreen.searchPrevious")).toEqual([]);
          expect(keybindings.getKeys("tui.altScreen.searchClose")).toEqual([]);
          const initial = component.render(120).join("\n");
          expect(initial).not.toContain("inspect persisted state 0");

          terminal.sendInput("\x1b[5~");
          expect(component.render(120).join("\n")).not.toBe(initial);

          terminal.sendInput("\x1b[1;5H");
          expect(component.render(120).join("\n")).toContain("inspect persisted state 0");

          terminal.sendInput("\x04");
          expect(component.render(120).join("\n")).not.toContain("inspect persisted state 0");
          terminal.sendInput("\x15");
          expect(component.render(120).join("\n")).toContain("inspect persisted state 0");

          terminal.sendInput("\x1b[1;5F");
          const atBottom = component.render(120).join("\n");
          expect(atBottom).toContain("finished report");

          terminal.sendInput("\x1b[1;5A");
          const afterLineUp = component.render(120).join("\n");
          expect(afterLineUp).not.toBe(atBottom);
          terminal.sendInput("\x1b[1;5B");
          expect(component.render(120).join("\n")).toBe(atBottom);

          terminal.sendInput("\x1b[1;6A");
          const afterConflictingHalfPageUp = component.render(120).join("\n");
          expect(afterConflictingHalfPageUp).not.toBe(atBottom);
          terminal.sendInput("\x1b[1;6B");
          expect(component.render(120).join("\n")).toBe(atBottom);
        } finally {
          tui.hideOverlay();
          component.dispose?.();
        }
        expect(keybindings.getKeys("tui.altScreen.pageUp")).toEqual(originalFullscreenBindings.pageUp);
        expect(keybindings.getKeys("tui.altScreen.previousPrompt")).toEqual(originalFullscreenBindings.previousPrompt);
        expect(keybindings.getKeys("tui.altScreen.nextPrompt")).toEqual(originalFullscreenBindings.nextPrompt);
        expect(keybindings.getKeys("tui.altScreen.lineUp")).toEqual(originalFullscreenBindings.lineUp);
        expect(keybindings.getKeys("tui.altScreen.lineDown")).toEqual(originalFullscreenBindings.lineDown);
        expect(keybindings.getKeys("tui.altScreen.search")).toEqual(originalFullscreenBindings.search);
        expect(keybindings.getKeys("tui.altScreen.searchNext")).toEqual(originalFullscreenBindings.searchNext);
        expect(keybindings.getKeys("tui.altScreen.searchPrevious")).toEqual(originalFullscreenBindings.searchPrevious);
        expect(keybindings.getKeys("tui.altScreen.searchClose")).toEqual(originalFullscreenBindings.searchClose);
      };

      await command.handler("scroll-child", createContext(cwd, custom, []));
    } finally {
      tui.stop();
      setKeybindings(previousKeybindings);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("does not rewrite fullscreen bindings in regular TUI mode", async () => {
    // Intent: the workaround must stay scoped to the renderer that owns the competing viewport listener.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await createPersistedSession(cwd, "regular-child");
      const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
        "tui.altScreen.pageUp": "ctrl+pageUp",
      });
      const setUserBindings = vi.spyOn(keybindings, "setUserBindings");
      const custom = async (factory: OverlayFactory): Promise<void> => {
        const component = renderOverlay(factory, {
          keybindings,
          tui: { mode: "regular", terminal: { rows: 24 }, requestRender: () => undefined } as never,
        });
        component.dispose?.();
      };

      await captureCommand().handler("regular-child", createContext(cwd, custom, []));
      expect(setUserBindings).not.toHaveBeenCalled();
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("opens persisted sessions without a legacy registry subscription", async () => {
    // Intent: the migrated panel is independent of the removed subagent registry.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await createPersistedSession(cwd, "broken-child");
      const originalBindings = {
        "tui.altScreen.pageUp": "pageUp",
        "tui.altScreen.pageDown": "pageDown",
      } as const;
      const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, originalBindings);
      const custom = async (factory: OverlayFactory): Promise<void> => {
        const component = renderOverlay(factory, { keybindings });
        component.dispose?.();
        expect(keybindings.getUserBindings()).toEqual(originalBindings);
      };

      await captureCommand().handler("broken-child", createContext(cwd, custom, []));
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("restores bindings when an explicit live target disappears before the overlay mounts", async () => {
    // Intent: Pi stores custom components in a promise continuation, so an early close must wait until disposal is wired.
    const cwd = await createTempWorkspace();
    let releasePrompt = (): void => undefined;
    const pendingPrompt = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const source: SubagentViewSource = {
      cwd,
      getMessages: () => [],
      getStreamingMessage: () => undefined,
      getActiveTools: () => [],
      getCompletedTools: () => [],
      getToolDefinition: () => undefined,
      subscribe: () => () => undefined,
    };
    const child: SubagentSession = {
      sessionId: "volatile-child",
      prompt: (_text, onEntered) => {
        onEntered();
        return pendingPrompt;
      },
      collect: () => ({ report: "done", toolCount: 0 }),
      view: source,
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const runPromise = runSubagent(
      { cwd, sessionManager: { getSessionId: () => "root", getEntries: () => [] } } as never,
      {
        agentType: "explorer",
        prompt: "inspect",
        childDepth: 2,
        onStarted: () => undefined,
      },
      { spawn: async () => child, resume: async () => child },
    );
    await Promise.resolve();
    await Promise.resolve();

    const originalBindings = {
      "tui.altScreen.pageUp": "pageUp",
      "tui.altScreen.pageDown": "pageDown",
      "tui.altScreen.top": "home",
      "tui.altScreen.bottom": "end",
    } as const;
    const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, originalBindings);
    let disposed = false;
    const custom = async (factory: OverlayFactory): Promise<void> => {
      releasePrompt();
      await runPromise;
      await new Promise<void>((resolve, reject) => {
        let mounted: (Component & { dispose?: () => void }) | undefined;
        let closed = false;
        const done = () => {
          if (closed) return;
          closed = true;
          try {
            mounted?.dispose?.();
            disposed = mounted !== undefined;
            resolve();
          } catch (error) {
            reject(error);
          }
        };
        Promise.resolve(renderOverlay(factory, { keybindings, done }))
          .then((component) => {
            if (!closed) mounted = component;
          })
          .catch(reject);
      });
    };
    const notifications: string[] = [];
    try {
      await captureCommand().handler("volatile-child", createContext(cwd, custom, notifications));
    } finally {
      releasePrompt();
      await runPromise;
    }

    expect(disposed).toBe(true);
    expect(keybindings.getUserBindings()).toEqual(originalBindings);
    expect(notifications).toEqual(['Subagent "volatile-child" is no longer available.']);
  });

  it("routes a bare command to jobs and rejects unsupported or missing selections", async () => {
    // Intent: bare invocation delegates to jobs, while invalid contexts and explicit missing IDs stay local.
    const openJobs = vi.fn(async () => undefined);
    const command = captureCommand(openJobs);
    const notifications: string[] = [];
    const custom = vi.fn(async () => undefined);
    const nonInteractive = {
      ...createContext("/tmp/work", custom, notifications),
      hasUI: false,
      mode: "rpc",
    } as never;

    await command.handler("", nonInteractive);
    await command.handler("", createContext("/tmp/work", custom, notifications));
    await command.handler("missing", createContext("/tmp/work", custom, notifications));

    expect(custom).not.toHaveBeenCalled();
    expect(openJobs).toHaveBeenCalledTimes(1);
    expect(notifications).toEqual([
      "/subagent requires the root interactive UI.",
      'Subagent "missing" was not found.',
    ]);
  });

  it.each(["persisted-prefix", "se_persisted-prefix"])("opens the uniquely matching persisted session by prefix %s", async (query) => {
    // Intent: direct prefixes resolve a single persisted session without requiring a live job record.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await createPersistedSession(cwd, "persisted-prefix-target", 1, true);
      const custom = async (factory: OverlayFactory): Promise<void> => {
        const component = renderOverlay(factory);
        try {
          const output = component.render(120).join("\n");
          expect(output).toContain("session persisted-prefix-target");
          expect(output).toContain("finished report");
          const titleRow = output.split("\n").findIndex(line => line.includes("Job result"));
          expect(titleRow).toBeGreaterThan(0);
          expect(component.handleMouse?.({
            type: "click", button: "left", x: 5, y: titleRow, screenX: 5, screenY: titleRow,
            width: 120, height: output.split("\n").length, shift: false, alt: false, ctrl: false,
          } satisfies TuiMouseEvent)).toEqual({ handled: true });
          expect(component.render(120).join("\n")).toContain("▾ Job result");
        } finally {
          component.dispose?.();
        }
      };

      const opened = vi.fn(custom);
      await captureCommand().handler(query, createContext(cwd, opened, []));
      expect(opened).toHaveBeenCalledOnce();
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it.each(["shared-prefix", "se_shared-prefix"])("reports ambiguous persisted session prefix %s", async (query) => {
    // Intent: a prefix must identify exactly one persisted session before the overlay is created.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await createPersistedSession(cwd, "shared-prefix-a");
      await createPersistedSession(cwd, "shared-prefix-b");
      const command = captureCommand();
      const notifications: string[] = [];
      const custom = vi.fn(async () => undefined);

      await command.handler(query, createContext(cwd, custom, notifications));

      expect(custom).not.toHaveBeenCalled();
      expect(notifications).toEqual(['Subagent "shared-prefix" is ambiguous.']);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it.each(["race-child", "se_race-child"])("opens a live session directly by its exact session id %s", async (query) => {
    // Intent: exact live-job resolution opens the session panel without an intermediate selector.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await createPersistedSession(cwd, "race-child");
      let releasePrompt = (): void => undefined;
      const pendingPrompt = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      const source: SubagentViewSource = {
        cwd,
        getMessages: () => [],
        getStreamingMessage: () => undefined,
        getActiveTools: () => [],
        getCompletedTools: () => [],
        getToolDefinition: () => undefined,
        subscribe: () => () => undefined,
      };
      const child: SubagentSession = {
        sessionId: "race-child",
        prompt: (_text, onEntered) => {
          onEntered();
          return pendingPrompt;
        },
        collect: () => ({ report: "done", toolCount: 0 }),
        view: source,
        abort: vi.fn(),
        dispose: vi.fn(),
      };
      const runPromise = runSubagent(
        { cwd, sessionManager: { getSessionId: () => "root", getEntries: () => [] } } as never,
        {
          agentType: "explorer",
          prompt: "inspect",
          childDepth: 2,
          onStarted: () => undefined,
        },
        { spawn: async () => child, resume: async () => child },
      );
      await Promise.resolve();
      await Promise.resolve();

      const command = captureCommand();
      const notifications: string[] = [];
      const custom = async (factory: OverlayFactory): Promise<void> => {
        const component = renderOverlay(factory);
        try {
          const initial = component.render(80).join("\n");
          expect(initial).toContain("subagent explorer · running");
          expect(initial).toContain("session race-child");
          releasePrompt();
          await runPromise;
          expect(component.render(80).join("\n")).toContain("session race-child");
        } finally {
          releasePrompt();
          await runPromise;
          component.dispose?.();
        }
      };

      await command.handler(query, createContext(cwd, custom, notifications));
      expect(notifications).toEqual([]);
      expect(child.dispose).toHaveBeenCalledTimes(1);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("prevents concurrent viewer overlays and allows reopening after close", async () => {
    // Intent: concurrent command dispatch must not create a second overlay while one is active.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    let closeViewer = (): void => undefined;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await createPersistedSession(cwd, "completed-child");
      const command = captureCommand();
      const notifications: string[] = [];
      const viewerClosed = new Promise<void>((resolve) => { closeViewer = resolve; });
      const custom = vi.fn(async () => viewerClosed);
      const ctx = createContext(cwd, custom, notifications);

      const firstOpen = command.handler("completed-child", ctx);
      const concurrentOpen = command.handler("completed-child", ctx);
      await concurrentOpen;
      await vi.waitFor(() => expect(custom).toHaveBeenCalledTimes(1));

      expect(custom).toHaveBeenCalledTimes(1);
      expect(notifications).toEqual(["The subagent viewer is already open."]);

      closeViewer();
      await firstOpen;
      await command.handler("completed-child", ctx);
      expect(custom).toHaveBeenCalledTimes(2);
    } finally {
      closeViewer();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("opens a completed persisted session directly by explicit id", async () => {
    // Intent: completed children remain inspectable without recreating or taking ownership of AgentSession.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await createPersistedSession(cwd, "completed-child");

      const command = captureCommand();
      const notifications: string[] = [];
      const custom = async (factory: OverlayFactory): Promise<void> => {
        const component = renderOverlay(factory);
        try {
          const output = component.render(120).join("\n");
          expect(output).not.toContain("View subagent");
          expect(output).toContain("subagent explorer · done · actual-provider/actual-model · thinking: max · turns: 1 · tool calls: 0");
          expect(output).toContain("finished report");
          expect(output).toContain("session completed-child");
        } finally {
          component.dispose?.();
        }
      };

      await command.handler("completed-child", createContext(cwd, custom, notifications));
      expect(notifications).toEqual([]);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("shares one overlay owner between /jobs and /subagent, restores bindings on exit, and registers no plural command", async () => {
    // Intent: /jobs and /subagent must not mount competing overlays or clobber fullscreen viewport bindings,
    // and only singular /subagent + /jobs commands are registered.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    const cwd = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await createPersistedSession(cwd, "shared-owner-child");
      const registeredNames: string[] = [];
      const commands = new Map<string, Command>();
      const shutdownListeners: Array<() => void> = [];
      const sharedPi = {
        registerCommand(name: string, value: unknown) {
          registeredNames.push(name);
          commands.set(name, value as Command);
        },
        on(event: string, listener: () => void) {
          if (event === "session_shutdown") shutdownListeners.push(listener);
        },
      };
      const openJobs = registerJobsCommand(sharedPi as never, { stopJobs: vi.fn(), stopDetached: vi.fn() });
      registerSubagentCommand(sharedPi as never, openJobs);

      expect(registeredNames).toEqual(["jobs", "subagent"]);
      expect(commands.has("subagents")).toBe(false);
      expect(shutdownListeners).toHaveLength(1);

      const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
        "tui.altScreen.pageUp": ["pageUp"],
        "tui.altScreen.lineDown": ["ctrl+down"],
      });
      const notifications: string[] = [];
      let closeActive = (): void => undefined;
      const custom = vi.fn(async (factory: OverlayFactory) => {
        await new Promise<void>((resolve) => {
          const component = renderOverlay(factory, {
            keybindings,
            done: () => {
              component.dispose?.();
              resolve();
            },
          });
          closeActive = () => {
            component.dispose?.();
            resolve();
          };
        });
      });
      const ctx = createContext(cwd, custom, notifications);

      // 1. Opening /jobs blocks a concurrent /subagent <id> and preserves single fullscreen capture.
      const jobsRun = commands.get("jobs")!.handler("", ctx);
      await vi.waitFor(() => expect(custom).toHaveBeenCalledTimes(1));
      expect(keybindings.getKeys("tui.altScreen.lineDown")).toEqual([]);

      await commands.get("subagent")!.handler("shared-owner-child", ctx);
      expect(custom).toHaveBeenCalledTimes(1);

      closeActive();
      await jobsRun;
      expect(keybindings.getKeys("tui.altScreen.lineDown")).toEqual(["ctrl+down"]);

      // 2. Opening /subagent <id> blocks a concurrent /jobs and shutdown closes + restores bindings.
      const subagentRun = commands.get("subagent")!.handler("shared-owner-child", ctx);
      await vi.waitFor(() => expect(custom).toHaveBeenCalledTimes(2));
      expect(keybindings.getKeys("tui.altScreen.lineDown")).toEqual([]);

      await commands.get("jobs")!.handler("", ctx);
      expect(custom).toHaveBeenCalledTimes(2);

      shutdownListeners[0]!();
      await subagentRun;
      expect(keybindings.getKeys("tui.altScreen.lineDown")).toEqual(["ctrl+down"]);

      // 3. Shutdown arriving before ctx.ui.custom invokes its factory closes cleanly without capturing bindings.
      const deferredCustom = vi.fn(async (factory: OverlayFactory) => {
        shutdownListeners[0]!();
        await new Promise<void>((resolve) => {
          const component = renderOverlay(factory, {
            keybindings,
            done: () => {
              component.dispose?.();
              resolve();
            },
          });
          expect(component.render(80)).toEqual([]);
          component.invalidate();
        });
      });
      await commands.get("jobs")!.handler("", createContext(cwd, deferredCustom, notifications));
      expect(keybindings.getKeys("tui.altScreen.lineDown")).toEqual(["ctrl+down"]);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });
});
