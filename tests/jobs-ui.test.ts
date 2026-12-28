import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionAPI, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type KeybindingsManager, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, expect, it, vi } from "vitest";
import piBaseExtension from "../index.js";
import { startJob } from "../src/jobs/control.js";
import { stopDetached as stopDetachedProcess } from "../src/jobs/shell-jobs.js";
import { jobRegistry, type DetachedProcess, type ShellJob, type SubagentJob } from "../src/jobs/registry.js";
import { JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE, JOB_SNAPSHOT_ENTRY, JOB_STEER_MESSAGE, systemReminder } from "../src/jobs/records.js";
import { formatRunResult } from "../src/subagent/receipt.js";
import { registerJobsCommand } from "../src/jobs/ui/command.js";
import { JOBS_WIDGET_KEY, renderJobsWidget } from "../src/jobs/ui/widget.js";
import { getLiveSubagentView, getPersistedSubagentView, type SubagentViewSource } from "../src/subagent/runner.js";
import { createTempWorkspace, createToolRegistry } from "./helpers.js";

const readLogTailSpy = vi.hoisted(() => vi.fn());

vi.mock("../src/subagent/runner.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/subagent/runner.js")>(),
  getLiveSubagentView: vi.fn(),
  getPersistedSubagentView: vi.fn(),
}));
vi.mock("../src/jobs/shell-jobs.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/jobs/shell-jobs.js")>(),
  stopDetached: vi.fn(async () => {}),
}));
vi.mock("../src/jobs/ui/tail.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/jobs/ui/tail.js")>();
  return {
    ...actual,
    readLogTail: (...args: Parameters<typeof actual.readLogTail>) => {
      readLogTailSpy(...args);
      return actual.readLogTail(...args);
    },
  };
});
initTheme("dark", false);
const rootId = "test-session";
const base = { ownerSessionId: rootId, rootSessionId: rootId, startedAt: 0, summary: "test", state: "running" } as const;
function shell(overrides: Partial<ShellJob> = {}): ShellJob {
  return { ...base, id: "jb_123456", kind: "shell", command: "npm test\n--watch", workdir: "/work", outputPath: "/missing", pid: 17, deadlineAt: 100_000, ...overrides };
}
function agent(overrides: Partial<SubagentJob> = {}): SubagentJob {
  return { ...base, id: "jb_agent1", kind: "subagent", sessionId: "child", agentType: "explorer", turns: 2, toolCount: 3, lastActivity: "reading\nfiles", ...overrides };
}
const detached: DetachedProcess = { ...base, id: "jb_detach", command: "npm run dev", workdir: "/work", outputPath: "/missing", pid: 123 };

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  jobRegistry.removeDetached(detached.id);
  jobRegistry.removeForRoot(rootId);
  jobRegistry.removeForRoot("foreign");
});

it("formats the mixed job tree and detached summary", () => {
  // Intent: nest by owning session and show waiting or progress with elapsed durations.
  expect(renderJobsWidget([
    shell({ id: "top" }), agent(), shell({ ownerSessionId: "child", startedAt: 64_000 }),
    agent({ id: "waiter", sessionId: "waiting", agentType: "reviewer" }), shell({ id: "nested", ownerSessionId: "waiting" }),
  ], [detached], (id) => id === "waiting", (job) => job.id === "top" ? "pass" : undefined, 65_000, 120)).toEqual([
    "⟳ 5 jobs running", "├─ $ npm test · 1m05s · pass", "├─ explorer · test · running · 1m05s",
    "│  └─ $ npm test · 1s", "└─ reviewer · waiting for 1 job · 1m05s · test", "   └─ $ npm test · 1m05s",
    "⧉ 1 detached process · /jobs to manage",
  ]);
});

it("hides an empty widget and caps visible rows and width", () => {
  // Intent: maintain the existing content cap plus overflow marker without showing a redundant 0-jobs header for detached-only state.
  const render = (jobs: ShellJob[], processes: DetachedProcess[], width: number) => renderJobsWidget(jobs, processes, () => false, () => "wide界".repeat(20), 0, width);
  expect(render([], [], 50)).toEqual([]);
  expect(render([], [detached], 90)).toEqual(["⧉ 1 detached process · /jobs to manage"]);
  const lines = render(Array.from({ length: 15 }, (_, i) => shell({ id: String(i) })), [detached], 50);
  expect(lines).toHaveLength(11);
  expect(lines.at(-2)).toBe("... (widget truncated)");
  expect(lines.at(-1)).toContain("/jobs to manage");
  expect(lines[1]).toContain("…");
  expect(lines.every((line) => visibleWidth(line) <= 50)).toBe(true);
});

it("shows waiting without a zero count and preserves narrow status, identity and title without inferring activity", () => {
  // Intent: a waiting subagent with no registered children must render "waiting", and without a live view
  // narrow widths must keep role, factual running status and elapsed before summaries or long commands.
  const waitingEmpty = agent({ id: "jb_wait0", sessionId: "wait0", agentType: "reviewer", summary: "Investigate bug" });
  const runningBusy = agent({
    id: "jb_busy", sessionId: "busy", agentType: "explorer",
    summary: "Very long task summary that would otherwise hide activity",
    lastActivity: "reading src/index.ts",
  });
  const longShellStopping = shell({
    id: "jb_stop", state: "stopping",
    command: "npm run test:integration -- --reporter=verbose --maxWorkers=4",
  });
  const longShellActive = shell({
    id: "jb_act", state: "running",
    command: "npm run test:integration -- --reporter=verbose --maxWorkers=4",
  });

  const wide = renderJobsWidget([waitingEmpty], [], (id) => id === "wait0", () => undefined, 5_000, 100);
  expect(wide[1]).toBe("└─ reviewer · waiting · 5s · Investigate bug");
  expect(wide[1]).not.toContain("waiting for 0 jobs");

  const narrowAgent = renderJobsWidget([runningBusy], [], () => false, () => undefined, 5_000, 62);
  expect(narrowAgent[1]).toContain("explorer · Very long");
  expect(narrowAgent[1]).toContain("running · 5s");
  expect(narrowAgent[1]).not.toContain("reading src/index.ts");
  expect(visibleWidth(narrowAgent[1]!)).toBeLessThanOrEqual(62);

  const narrowShells = renderJobsWidget([longShellStopping, longShellActive], [], () => false, (j) => j.id === "jb_act" ? "PASS 12/12" : undefined, 65_000, 50);
  expect(narrowShells[1]).toContain("stopping · 1m05s");
  expect(narrowShells[2]).toContain("1m05s · PASS 12/12");
  expect(narrowShells.every((line) => visibleWidth(line) <= 50)).toBe(true);
});

it("uses available columns for multilingual job titles before dropping optional fields", () => {
  // Intent: use the row budget without letting a model crowd out the title.
  const helper = agent({ id: "helper", sessionId: "helper", agentType: "helper", summary: "Pi 1.10.0 隔离验证受影响工具和插件的兼容性" });
  const coder = agent({ id: "coder", sessionId: "coder", agentType: "coder", summary: "调整共享派发偏好，验证任意角色的委派行为", startedAt: 50_000 });
  const render = (width: number, models = true) => {
    const lines = renderJobsWidget([helper, coder], [], () => false, () => undefined, 177_000, width, false, {
      getSubagentLiveInfo: (id) => models ? { model: id === "helper" ? "gpt-6-luna-fast" : "gpt-6.2-sol" } : undefined,
    });
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    return lines.map(stripVTControlCharacters);
  };
  const full = ["⟳ 2 jobs running", `├─ helper · ${helper.summary} · running · 2m57s`, `└─ coder · ${coder.summary} · running · 2m07s`];
  expect(render(120)).toEqual([full[0], `${full[1]} · gpt-6-luna-fast`, `${full[2]} · gpt-6.2-sol`]);
  expect(render(86, false)).toEqual(full);
  expect(render(86)).toEqual([
    full[0], "├─ helper · Pi 1.10.0 隔离验证受影响工具和插件的… · running · 2m57s · gpt-6-luna-fast", `${full[2]} · gpt-6.2-sol`,
  ]);
  expect(render(64)).toEqual([
    full[0], "├─ helper · Pi 1.10.0 隔离验证受影响工具和插… · running · 2m57s", "└─ coder · 调整共享派发偏好，验证任意角色的委… · running · 2m07s",
  ]);
  expect(render(29)).toEqual([full[0], "├─ helper · running · 2m57s", "└─ coder · running · 2m07s"]);

  const inactive = [agent({ ...helper, state: "stopping" }), coder];
  const statusRows = renderJobsWidget(inactive, [], (id) => id === "coder", () => undefined, 177_000, 86);
  expect(statusRows.slice(1)).toEqual([
    `├─ helper · stopping · 2m57s · ${helper.summary}`, `└─ coder · waiting · 2m07s · ${coder.summary}`,
  ]);
});

it("keeps subagent activity factual without a live view", () => {
  // Intent: lastActivity can contain raw tool arguments or assistant text, so the widget never renders it;
  // without a live view it reports only the factual running state while preserving identity and title.
  const job = agent({ summary: "Inspect auth", lastActivity: '→ shell {"command":"TOKEN=secret"}\nassistant-only text' });
  for (const width of [120, 62, 32]) {
    const text = renderJobsWidget([job], [], () => false, () => undefined, 5_000, width).join("\n");
    expect(text).not.toContain("TOKEN");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("assistant-only");
    expect(text).not.toContain("shell {");
    expect(text).toContain("explorer");
    expect(text).toContain("running");
    expect(text).toContain("5s");
  }
  expect(renderJobsWidget([job], [], () => false, () => undefined, 5_000, 120)[1]).toBe("└─ explorer · Inspect auth · running · 5s");
  const live = renderJobsWidget([job], [], () => false, () => undefined, 5_000, 120, false, {
    getSubagentLiveInfo: () => ({ activeTool: undefined }),
  });
  expect(live[1]).toBe("└─ explorer · Inspect auth · running · 5s");
  expect(live.join("\n")).not.toContain("TOKEN");
  expect(live.join("\n")).not.toContain("assistant-only");
});

it("shows how to manage a surviving job while automatic wake is paused", async () => {
  // Intent: Esc leaves the job visible; the pause hint clears on user input, not on a custom message.
  const cwd = await createTempWorkspace();
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  await registry.emit("session_start", { reason: "startup" }, { cwd });
  vi.useFakeTimers();
  try {
    jobRegistry.add(agent());
    await registry.emit("agent_settled", { aborted: true }, { cwd });
    await registry.emit("message_end", { message: { role: "custom" } }, { cwd });
    vi.advanceTimersByTime(50);
    expect(registry.getWidget(JOBS_WIDGET_KEY)?.[0]).toBe("⟳ 1 job running · /jobs to manage · auto-wake paused until your next message");
    await registry.emit("message_end", { message: { role: "user", content: "continue" } }, { cwd });
    vi.advanceTimersByTime(50);
    expect(registry.getWidget(JOBS_WIDGET_KEY)?.[0]).toBe("⟳ 1 job running");
  } finally {
    await registry.emit("session_shutdown", { reason: "quit" }, { cwd });
  }
});

it("wires the root widget, refreshes visible elapsed durations on demand, avoids log polling for pure counts, and cleans up on shutdown", async () => {
  // Intent: throttle changes, isolate roots, refresh visible elapsed times on demand without polling
  // logs for detached-only counts or subagents, and leave no timer behind after jobs end or shutdown.
  const cwd = await createTempWorkspace();
  const outputPath = join(cwd, "log");
  await writeFile(outputPath, "first\n");
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  await registry.emit("session_start", { reason: "startup" }, { cwd });
  vi.useFakeTimers({ now: 10_000 });
  jobRegistry.add(shell({ id: "foreign-job", rootSessionId: "foreign" }));
  vi.advanceTimersByTime(50);
  expect(registry.getWidget(JOBS_WIDGET_KEY)).toBeUndefined();

  // Detached-only is a pure count with no elapsed duration or log tail -> zero timers, zero log reads.
  readLogTailSpy.mockClear();
  jobRegistry.addDetached(detached);
  vi.advanceTimersByTime(50);
  expect(registry.getWidget(JOBS_WIDGET_KEY)).toEqual(["⧉ 1 detached process · /jobs to manage"]);
  expect(vi.getTimerCount()).toBe(0);
  expect(readLogTailSpy).not.toHaveBeenCalled();
  jobRegistry.removeDetached(detached.id);
  vi.advanceTimersByTime(50);
  expect(registry.getWidget(JOBS_WIDGET_KEY)).toBeUndefined();

  // Subagent displays elapsed seconds: refreshes on demand at the 1s boundary without polling logs.
  jobRegistry.add(agent({ startedAt: Date.now() }));
  vi.advanceTimersByTime(50);
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.[0]).toBe("⟳ 1 job running");
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.[1]).toContain("explorer · test · running · 0s");
  vi.advanceTimersByTime(950);
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.[1]).toContain("explorer · test · running · 1s");
  expect(readLogTailSpy).not.toHaveBeenCalled();

  // Running shell polls its log every 1s; stopping shell stops polling its log while keeping duration updates.
  jobRegistry.add(shell({ outputPath, startedAt: Date.now() }));
  vi.advanceTimersByTime(49);
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.[0]).toBe("⟳ 1 job running");
  vi.advanceTimersByTime(1);
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.join("\n")).toContain("· first");
  await writeFile(outputPath, "previous\nnew line\n");
  vi.advanceTimersByTime(1000);
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.join("\n")).toContain("· new line");
  jobRegistry.markStopping("jb_123456");
  vi.advanceTimersByTime(50);
  readLogTailSpy.mockClear();
  vi.advanceTimersByTime(2000);
  expect(readLogTailSpy).not.toHaveBeenCalled();
  jobRegistry.markEnded("jb_123456", "completed");
  vi.advanceTimersByTime(50);
  jobRegistry.markEnded("jb_agent1", "completed");
  vi.advanceTimersByTime(50);
  expect(vi.getTimerCount()).toBe(0);
  expect(registry.getWidget(JOBS_WIDGET_KEY)).toBeUndefined();

  // A job running >= 1h updates at minute granularity rather than waking every second.
  jobRegistry.add(agent({ id: "jb_old", sessionId: "old-child", startedAt: Date.now() - 3_600_000 }));
  vi.advanceTimersByTime(50);
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.[1]).toContain("1h");
  vi.advanceTimersByTime(59_000);
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.[1]).not.toContain("1h1m");
  vi.advanceTimersByTime(1_000);
  expect(registry.getWidget(JOBS_WIDGET_KEY)?.[1]).toContain("1h1m");

  await registry.emit("session_shutdown", { reason: "quit" }, { cwd });
  expect(vi.getTimerCount()).toBe(0);
  expect(registry.getWidget(JOBS_WIDGET_KEY)).toBeUndefined();
});

it("shows only a live view's currently executing tool and falls back after it ends", async () => {
  // Intent: a live view contributes only executionStarted tools that have not ended; drafts, raw args
  // and lastActivity never become widget activity, and an empty active set falls back to running.
  const cwd = await createTempWorkspace();
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  await registry.emit("session_start", { reason: "startup" }, { cwd });
  vi.useFakeTimers({ now: 10_000 });
  let activeTools = [
    { toolCallId: "draft", toolName: "read", args: { path: "TOKEN" }, executionStarted: false, argsComplete: false },
    { toolCallId: "running", toolName: "edit", args: { content: "TOKEN" }, executionStarted: true, argsComplete: true },
  ];
  const source: SubagentViewSource = {
    cwd: "/work", getMessages: () => [], getStreamingMessage: () => undefined,
    getActiveTools: () => activeTools, getCompletedTools: () => [],
    getToolDefinition: () => undefined, subscribe: () => () => {},
  };
  vi.mocked(getLiveSubagentView).mockReturnValue(source);
  try {
    jobRegistry.add(agent({ startedAt: Date.now(), summary: "", lastActivity: "assistant-only text" }));
    vi.advanceTimersByTime(50);
    const active = registry.getWidget(JOBS_WIDGET_KEY)?.join("\n") ?? "";
    expect(active).toContain("explorer · edit · 0s");
    expect(active).not.toContain("read");
    expect(active).not.toContain("TOKEN");
    expect(active).not.toContain("assistant-only");

    activeTools = [];
    vi.advanceTimersByTime(1_000);
    const ended = registry.getWidget(JOBS_WIDGET_KEY)?.join("\n") ?? "";
    expect(ended).toContain("explorer · running · 1s");
    expect(ended).not.toContain("edit");
  } finally {
    activeTools = [];
    await registry.emit("session_shutdown", { reason: "quit" }, { cwd });
  }
});

function click(y: number, width = 100, height = 28): TuiMouseEvent {
  return { type: "click", button: "left", x: width - 2, y, width, height, screenX: width - 2, screenY: y + 1,
    alt: false, ctrl: false, shift: false };
}

function harness(registeredHandler?: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]) {
  const stopJobs = vi.fn(async (_ids: string[]) => {});
  const stopDetached = vi.fn(async (_id: string) => {});
  const pauseWake = vi.fn((_rootId: string) => {});
  const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>(async () => true);
  const setHidden = vi.fn();
  const requestRender = vi.fn();
  let handler!: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  registerJobsCommand({ registerCommand: (name, command) => {
    expect(name).toBe("jobs");
    handler = command.handler;
  } }, { stopJobs, stopDetached, pauseWake });
  const keybindings = { matches: (key: string, binding: string) => key === "\x1b" && binding === "tui.select.cancel" } as KeybindingsManager;
  const tui = { mode: "regular", terminal: { rows: 30 }, requestRender } as unknown as TUI;
  const theme = { fg: (_color: string, text: string) => text } as Theme;
  let panel!: Component & { dispose(): void };
  const finished = (registeredHandler ?? handler)("", {
    hasUI: true, mode: "tui", cwd: "/work", sessionManager: { getSessionId: () => rootId, getEntries: () => [] },
    ui: { confirm, notify: vi.fn(), custom: (factory: (t: TUI, th: Theme, k: KeybindingsManager, done: () => void) => typeof panel,
      options: { onHandle: (handle: { setHidden: typeof setHidden }) => void }) => new Promise<void>((resolve) => {
      panel = factory(tui, theme, keybindings, () => { panel.dispose(); resolve(); });
      options.onHandle({ setHidden });
    }) },
  } as unknown as ExtensionCommandContext);
  return { finished, stopJobs, stopDetached, pauseWake, confirm, setHidden, requestRender, mouse: (event: TuiMouseEvent) => panel.handleMouse?.(event),
    press: (key: string) => panel.handleInput?.(key), render: (width = 100) => panel.render(width).join("\n"), close: () => panel.dispose() };
}

it("pauses wake only for confirmed stop-all before awaiting stopJobs", async () => {
  // Intent: stop-all pauses wake immediately on confirmation before async stop work; declines and x do not.
  jobRegistry.add(agent());
  jobRegistry.add(shell({ ownerSessionId: "child" }));
  const order: string[] = [];
  let releaseStop!: () => void;
  let firstStopDone = false;
  const ui = harness();
  ui.stopJobs.mockImplementation(async () => {
    order.push("stopJobs");
    await new Promise<void>(resolve => { releaseStop = resolve; });
    firstStopDone = true;
  });
  ui.pauseWake.mockImplementation(() => { order.push("pauseWake"); });
  try {
    ui.confirm.mockResolvedValueOnce(false);
    ui.press("X");
    await vi.waitFor(() => expect(ui.confirm).toHaveBeenCalledTimes(1));
    expect(ui.pauseWake).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ui.setHidden).toHaveBeenLastCalledWith(false));

    ui.press("X");
    await vi.waitFor(() => expect(ui.pauseWake).toHaveBeenCalledExactlyOnceWith(rootId));
    expect(order).toEqual(["pauseWake", "stopJobs"]);
    expect(ui.stopJobs).toHaveBeenCalledTimes(1);
    releaseStop();
    await vi.waitFor(() => expect(firstStopDone).toBe(true));

    ui.press("x");
    await vi.waitFor(() => expect(ui.stopJobs).toHaveBeenCalledTimes(2));
    expect(ui.pauseWake).toHaveBeenCalledTimes(1);
  } finally { ui.close(); }
});

it("distinguishes same-role jobs without displacing live status on resize", () => {
  // Intent: both surfaces fit safe, single-line labels around the existing identity and progress.
  vi.useFakeTimers({ now: 5000 });
  const jobs = [
    agent({ summary: "\x1b[31m检查\x07\tAPI\nignored" }),
    agent({ id: "second", sessionId: "other", summary: `Docs ${"é中🔧".repeat(40)}`, state: "stopping" }),
  ];
  for (const job of jobs) jobRegistry.add(job);
  const ui = harness();
  try {
    for (const width of [100, 56, 40, 8, 1]) {
      const widget = renderJobsWidget(jobs, [], () => false, () => undefined, 5000, width);
      const panel = ui.render(width).split("\n");
      for (const lines of [widget, panel]) {
        expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
        // Pi's truncator adds its own SGR resets around ellipses.
        expect(lines.join("").replaceAll("\x1b[0m", "")).not.toMatch(/[\x00-\x1f\x7f-\x9f]|ignored|\ufffd/);
        if (width >= 40) expect(lines[2]).toContain("stopping");
        if (width >= 56) {
          expect(lines[2]).toMatch(/Docs é中🔧.*…/);
        }
      }
      if (width >= 56) {
        expect(panel[1]).toContain("检查 API");
        expect(widget[1]).toContain("检查 API");
        expect(widget[1]).toContain("running");
        expect(widget[1]).not.toContain("reading files");
      }
      if (width >= 100) {
        expect(widget[1]).toContain("检查 API");
      }
      if (width >= 40) {
        expect(widget[1]).toContain("explorer");
        expect(widget[1]).toContain("running · 5s");
        expect(panel[1]).toContain("explorer · se_…child · running 5s");
      }
    }
  } finally { ui.close(); }
});

it("registers /jobs and shares its real stop actions with bare /subagent", async () => {
  // Intent: exercise both registered entry points, the core jobs_panel receipt, and the detached stop binding.
  const cwd = await createTempWorkspace();
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  const stop = vi.fn(async () => "cancelled result");
  const job = shell();
  const sessionManager = {
    getSessionId: () => rootId,
    getBranch: () => [{ type: "message", message: { role: "toolResult", toolName: "shell", details: { job } } }],
    getEntries: () => [],
  };
  await registry.emit("session_start", { reason: "startup" }, { cwd, sessionManager });
  startJob(job, { stop });
  jobRegistry.addDetached(detached);
  const jobs = harness(registry.getCommand("jobs").handler);
  try {
    expect(jobs.render()).toContain("▸ $ npm test");
    jobs.press("x");
    await vi.waitFor(() => expect(job.outcome).toBe("cancelled"));
    expect(stop).toHaveBeenCalledExactlyOnceWith("user", "jobs_panel");
    expect(registry.getMessages()).toContainEqual(expect.objectContaining({
      customType: JOB_RESULT_MESSAGE,
      details: expect.objectContaining({ reason: "user", cause: "jobs_panel" }),
    }));
    jobs.press("\x1b");
    await jobs.finished;

    const alias = harness(registry.getCommand("subagent").handler);
    try {
      expect(alias.render()).toContain("▸ $ npm run dev");
      alias.press("x");
      expect(stopDetachedProcess).toHaveBeenCalledExactlyOnceWith(detached.id);
      alias.press("\x1b");
      await alias.finished;
    } finally { alias.close(); }
  } finally {
    jobs.close();
    await registry.emit("session_shutdown", { reason: "quit" }, { cwd });
  }
});

it("moves through the tree and confirms only child and bulk stops", async () => {
  // Intent: x targets the selection, X targets only jobs, and declining leaves callbacks untouched.
  jobRegistry.add(agent());
  jobRegistry.add(shell({ ownerSessionId: "child" }));
  jobRegistry.addDetached(detached);
  const ui = harness();
  try {
    expect(ui.render()).toContain("▸ explorer");
    ui.confirm.mockResolvedValueOnce(false);
    ui.press("x");
    await vi.waitFor(() => expect(ui.setHidden).toHaveBeenLastCalledWith(false));
    expect(ui.stopJobs).not.toHaveBeenCalled();
    ui.press("x");
    await vi.waitFor(() => expect(ui.stopJobs).toHaveBeenCalledWith(["jb_agent1"]));
    ui.press("\x1b[B");
    expect(ui.render()).toContain("▸   $ npm test");
    ui.press("x");
    expect(ui.stopJobs).toHaveBeenLastCalledWith(["jb_123456"]);
    await Promise.resolve();
    ui.press("\x1b[B");
    expect(ui.render()).toContain("Detached");
    expect(ui.render()).toContain("▸ $ npm run dev · PID 123");
    ui.press("x");
    expect(ui.stopDetached).toHaveBeenCalledExactlyOnceWith(detached.id);
    await Promise.resolve();
    expect(ui.confirm).toHaveBeenCalledTimes(2);
    ui.press("\x1b[A");
    expect(ui.render()).toContain("▸   $ npm test");
    ui.press("X");
    await vi.waitFor(() => expect(ui.stopJobs).toHaveBeenLastCalledWith(["jb_agent1", "jb_123456"]));
    expect(ui.confirm).toHaveBeenCalledTimes(3);
    jobRegistry.markEnded("jb_123456", "completed");
    ui.press("x"); // The selected shell disappeared before the next draw; do not stop its replacement.
    expect(ui.stopJobs).toHaveBeenCalledTimes(3);
    expect(ui.stopDetached).toHaveBeenCalledTimes(1);
    ui.press("\x1b");
    await ui.finished;
  } finally { ui.close(); }
});

it.each(["live", "persisted"] as const)("opens the %s subagent view on Enter", async (kind) => {
  // Intent: prefer the live source and look up the persisted session only when it is unavailable.
  const source: SubagentViewSource = {
    cwd: "/work", agentType: `${kind} agent`, getMessages: () => [
      { role: "user", content: `${kind} transcript`, timestamp: 0 },
      { role: "custom", customType: JOB_RESULT_MESSAGE, content: "saved detail", display: true, timestamp: 1, details: {} },
    ], getStreamingMessage: () => undefined,
    getActiveTools: () => [], getCompletedTools: () => [], getModel: () => undefined, getThinkingLevel: () => undefined,
    getToolDefinition: () => undefined, subscribe: () => () => {},
  };
  if (kind === "live") vi.mocked(getLiveSubagentView).mockReturnValue(source);
  else vi.mocked(getPersistedSubagentView).mockReturnValue({ sessionId: "child", source });
  jobRegistry.add(agent());
  const ui = harness();
  try {
    ui.press("\r");
    expect(ui.render()).toContain(`${kind} transcript`);
    expect(ui.render()).toContain("explorer · running · turns: 2 · tool calls: 3 · reading files");
    jobRegistry.setWaiting("child", true);
    expect(ui.render()).toContain("explorer · waiting");
    // Intent: clicks cross both overlay and jobs list without operating on the selected job.
    const row = ui.render().split("\n").findIndex(line => line.includes("▸ Job result"));
    expect(ui.mouse(click(row))?.handled).toBe(true);
    expect(ui.render()).toContain("saved detail");
    expect(ui.mouse(click(row + 1))?.handled).not.toBe(true);
    expect(ui.mouse(click(row))?.handled).toBe(true);
    expect(ui.render()).not.toContain("saved detail");
    expect(ui.stopJobs).not.toHaveBeenCalled();
    expect(ui.stopDetached).not.toHaveBeenCalled();
    ui.close();
    expect(ui.mouse(click(row))).toBeUndefined();
    expect(getLiveSubagentView).toHaveBeenCalledExactlyOnceWith("child");
    if (kind === "live") expect(getPersistedSubagentView).not.toHaveBeenCalled();
    else expect(getPersistedSubagentView).toHaveBeenCalledExactlyOnceWith("/work", "child");
  } finally { ui.close(); }
});

it.each(["shell", "detached"] as const)("opens %s details and refreshes its bounded log tail", async (kind) => {
  // Intent: show command metadata and the newest twelve lines, refresh after one second, and stop the right row.
  const cwd = await createTempWorkspace();
  const outputPath = join(cwd, "log");
  const command = "npm test\n--watch";
  if (kind === "shell") jobRegistry.add(shell({ outputPath }));
  else jobRegistry.addDetached({ ...detached, command, outputPath });
  await writeFile(outputPath, `large prefix ${"a".repeat(1 << 17)}\n${Array.from({ length: 15 }, (_, i) => `line-${i + 20}\n`).join("")}`);
  vi.useFakeTimers();
  const ui = harness();
  try {
    ui.press("\r");
    const text = ui.render();
    for (const line of ["$ npm test", "--watch", "workdir  /work", "log  ", kind === "shell" ? "stops at" : "PID 123", "line-23", "line-34"]) expect(text).toContain(line);
    expect(text).not.toContain("line-22");
    expect(text).not.toContain("large prefix");
    await writeFile(outputPath, "\x1b[31mupdated\x1b[0m\n");
    vi.advanceTimersByTime(999);
    expect(ui.render()).not.toContain("updated");
    vi.advanceTimersByTime(1);
    expect(ui.render()).toContain("updated");
    expect(ui.render()).not.toContain("\x1b");
    ui.press("x");
    if (kind === "shell") expect(ui.stopJobs).toHaveBeenCalledExactlyOnceWith(["jb_123456"]);
    else expect(ui.stopDetached).toHaveBeenCalledExactlyOnceWith(detached.id);
    await Promise.resolve();
    ui.press("\x1b");
    await ui.finished;
    expect(vi.getTimerCount()).toBe(0);
  } finally { ui.close(); }
});

it("disposes the open detail and releases polling on session switch", async () => {
  // Intent: shutdown is not guaranteed to send Escape or a final render.
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  const cwd = await createTempWorkspace();
  await registry.emit("session_start", { reason: "startup" }, { cwd });
  vi.useFakeTimers();
  jobRegistry.addDetached(detached);
  const ui = harness(registry.getCommand("jobs").handler);
  ui.press("\r");
  expect(ui.render()).toContain("output (live)");
  await registry.emit("session_shutdown", { reason: "switch" }, { cwd });
  expect(vi.getTimerCount()).toBe(0);
  await ui.finished;
});

it("aborts a pending confirmation without reviving the overlay or stopping a replacement", async () => {
  // Intent: a late answer after disposal cannot reclaim focus or invoke stop.
  jobRegistry.add(shell());
  const ui = harness();
  let answer!: (value: boolean) => void;
  ui.confirm.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  ui.press("X");
  expect(ui.confirm.mock.calls[0][1]).toContain("1 background job?");
  ui.press("\x1b");
  await ui.finished;
  expect(ui.confirm.mock.calls[0][2]?.signal?.aborted).toBe(true);
  answer(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(ui.setHidden.mock.calls).toEqual([[true]]);
  expect(ui.stopJobs).not.toHaveBeenCalled();
});

it("tracks detach cleanup, exit and terminal-safe text in the list, widget and detail", () => {
  // Intent: a retained process reference alone cannot tell whether its leader has exited.
  vi.useFakeTimers();
  const command = "cmd\x1b[31m\x07\x9b\r";
  const process: DetachedProcess = { ...detached, command, cleanupError: "not confirmed\x07" };
  jobRegistry.addDetached(process);
  const ui = harness();
  try {
    const controls = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;
    expect(renderJobsWidget([shell({ command })], [], () => false, () => command, 1, 100).join("\n")).not.toMatch(controls);
    expect(ui.render()).not.toMatch(controls);
    expect(ui.render()).toContain("not confirmed");
    process.stopping = Promise.resolve();
    expect(ui.render()).toContain("stopping");
    ui.press("\r");
    expect(ui.render()).toContain("jb_…detach · detached · stopping");
    expect(ui.render()).not.toMatch(controls);
    jobRegistry.removeDetached(process.id);
    expect(ui.render()).toContain("detached · exited");
    expect(vi.getTimerCount()).toBe(0);
  } finally { ui.close(); }
});

function receiptView(content: string, details: unknown, expanded = false): string {
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  const component = registry.getMessageRenderer(JOB_RESULT_MESSAGE)(
    { content: systemReminder(content), details }, { expanded, keyText: () => "alt+o" }, {},
  );
  return component.render(120).map((line: string) => line.trimEnd()).join("\n");
}

it("identifies the saved task and expands the original task and each steer in delivery order", () => {
  // Intent: formatting an actual receipt must not interpret quoted tags in the report as markup.
  const job = agent({ id: "jb_full-agent1", summary: "Check A & B" });
  const report = "Found <result> & &lt;literal&gt;\nsecond\nthird\nfinal detail";
  const block = formatRunResult({ sessionId: job.sessionId, state: "completed", report }, "Check A & B", job, ["first input", "second input"]);
  const details = { jobs: [{ ...job, outcome: "completed", durationMs: 2500 }] };
  const preview = receiptView(block, details);
  expect(preview).toBe("▸ Subagent explorer · Check A & B  [completed · 2s · jb_…agent1]");
  const full = receiptView(block, details, true);
  expect(full).toContain(job.id);
  expect(full).toContain("se_child");
  expect(full).toMatch(/Task.*Check A & B.*Steer.*first input.*Steer.*second input.*Result/s);
  expect(full).toContain(report);
  expect(full).not.toMatch(/system_reminder|subagent_result|<steer>|to expand/);
});

it("renders an unknown unconfirmed stop receipt and command detail without reporting failure", () => {
  // Intent: XML state=unknown and details.outcome=unknown agree; collapsed/expanded UI says stop unconfirmed.
  const job = shell({ id: "jb_unknown-123456", summary: "test" });
  const block = `<shell_result job_id="${job.id}" state="unknown">\n<command>npm test</command>\n<output>\npartial\n</output>\n<error>Stop unconfirmed. still alive</error>\n</shell_result>`;
  const details = { reason: "user", cause: "jobs_panel", jobs: [{ ...job, outcome: "unknown", cleanup: "unconfirmed" }] };
  expect(receiptView(block, details)).toBe("▸ Shell test  [stop unconfirmed · jb_…123456]");
  const full = receiptView(block, details, true);
  expect(full).toContain("stop unconfirmed");
  expect(full).toContain("Stop unconfirmed. still alive");
  expect(full).not.toContain("shell_result");
  expect(full).not.toMatch(/\[failed/);
});

it("shows stop unconfirmed in the open command panel after unknown completion", () => {
  vi.useFakeTimers();
  const job = shell({ id: "jb_unknown_panel" });
  jobRegistry.add(job);
  const ui = harness();
  try {
    ui.press("\r");
    jobRegistry.markEnded(job.id, "unknown");
    expect(ui.render()).toContain("· stop unconfirmed ");
  } finally { ui.close(); }
});

it("shows shell output, exit status and timeout information without opening the log", () => {
  // Intent: timeout and exit status stay visible without previewing the output.
  const job = shell({ id: "jb_full-123456" });
  const block = `<shell_result job_id="${job.id}" state="timed_out" exit_code="143">\n<command>run &amp;&amp; check</command>\n<output>\nfirst line\n2\n3\nlast &lt;/output&gt;\n</output>\nReached timeout_seconds (3).\nLog: /tmp/a&amp;b.log\n</shell_result>`;
  const details = { jobs: [{ ...job, outcome: "timed_out" }] };
  const preview = receiptView(block, details);
  expect(preview).toBe("▸ Shell test  [timed out · exit 143 · jb_…123456]");
  const full = receiptView(block, details, true);
  expect(full).toContain(job.id);
  expect(full).toContain("143");
  expect(full).toMatch(/Command.*run && check.*Output.*first line.*last <\/output>.*timeout_seconds \(3\)/s);
  expect(full).toContain("Log: /tmp/a&b.log");
  expect(full).not.toContain("<shell_result");
});

it("ignores per-tool preview limits for receipts", async () => {
  // Intent: diagnostic text is also confined to the expanded body.
  const cwd = await createTempWorkspace();
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi/pi-base.json"), JSON.stringify({ render: {
    collapsedToolResultLines: { task: 0 }, collapsedToolResultMaxChars: { shell: 3 },
  } }));
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  await registry.emit("session_start", { reason: "startup" }, { cwd });
  try {
    const render = (job: ShellJob | SubagentJob, field: string, expanded = false, outcome = "completed") => {
      const content = systemReminder(`<${job.kind}_result job_id="${job.id}" state="${outcome}">\n${field}\n</${job.kind}_result>`);
      return registry.getMessageRenderer(JOB_RESULT_MESSAGE)(
        { content, details: { jobs: [{ ...job, outcome }] } }, { expanded }, {},
      ).render(100).join("\n");
    };
    expect(render(agent(), "<result>success</result>")).not.toContain("success");
    expect(render(agent(), "<result>success</result>", true)).toContain("success");
    expect(render(agent(), "<error>connection lost</error>", false, "failed")).toBe("▸ Subagent explorer · test  [failed · jb_…agent1]");
    expect(render(shell(), "<output>earlier 🔧ok</output>")).not.toContain("🔧ok");
    expect(render(shell(), "<output>\n\n</output>", true)).toContain("(no output)");
  } finally {
    await registry.emit("session_shutdown", { reason: "quit" }, { cwd });
  }
});

it("keeps errors, partial results and detached services associated with the right stopped jobs", () => {
  // Intent: a combined stop receipt carries both safety warnings and useful partial work.
  const job = agent();
  jobRegistry.addDetached({ ...detached, ownerSessionId: job.sessionId }, { sessions: [job.sessionId], jobs: [job.id] });
  const block = formatRunResult({ sessionId: job.sessionId, state: "cancelled", partialReport: "partial work" }, "inspect", job);
  const failure = '<shell_result job_id="jb_test" state="failed">\n<error>Check PID 17\x1b[31m\x07</error>\n</shell_result>';
  const content = `Some background jobs could not be confirmed stopped.\n${block}\n${failure}`;
  const details = { reason: "user", jobs: [{ ...job, outcome: "cancelled" }, { ...shell(), id: "jb_test", outcome: "failed" }] };
  expect(receiptView(content, details)).toBe("▸ Jobs  [1 stopped · 1 stop unconfirmed]");
  const full = receiptView(content, details, true);
  expect(full).toMatch(/could not be confirmed.*jb_agent1.*Partial result.*partial work.*Detached.*PID 123.*jb_test.*Error.*Check PID 17/s);
  expect(full).not.toMatch(/\x1b|\x07|<partial_result>|<detached>|<error>/);
});

it("renders the saved compaction state even after the live jobs disappear", async () => {
  // Intent: replay uses the persisted snapshot rather than recomputing current job state or injecting a second message.
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  const child = agent({ id: "jb_original-agent1", summary: "Inspect <index> & verify" });
  jobRegistry.add(child);
  jobRegistry.add(shell({ ownerSessionId: child.sessionId }));
  jobRegistry.add(shell({ id: "jb_direct", command: "echo 'job, untracked: text'" }));
  jobRegistry.setWaiting(child.sessionId, true);
  jobRegistry.addDetached({ ...detached, cleanupError: "not confirmed" });
  try {
    await registry.emit("session_compact", { compactionEntry: { id: "compact" }, reason: "manual" });
  } finally {
    jobRegistry.setWaiting(child.sessionId, false);
    jobRegistry.removeForRoot(rootId);
    jobRegistry.removeDetached(detached.id);
  }
  const [entry] = registry.getEntries().filter(item => item.customType === JOB_SNAPSHOT_ENTRY);
  const renderer = registry.getEntryRenderer(JOB_SNAPSHOT_ENTRY)!;
  const render = (expanded: boolean) => renderer(entry, { expanded } as never, {} as Theme)!.render(120).join("\n");
  const preview = render(false);
  expect(preview).toBe(" ▸ Jobs at compaction  [2 jobs · 1 detached]");
  const card = renderer(entry, { expanded: false } as never, {} as Theme)!;
  card.render(120);
  expect(card.handleMouse?.(click(0, 120, 1))?.handled).toBe(true);
  const full = card.render(120).join("\n");
  expect(full).toContain("waiting for 1 job");
  expect(full).toContain("Inspect <index> & verify");
  expect(full).toContain("detached PID 123, stop unconfirmed");
  card.handleMouse?.(click(0, 120, full.split("\n").length));
  expect(card.render(120)).toEqual([preview]);
  expect(render(true)).toContain(child.id);
  expect(render(true)).not.toMatch(/<system_reminder>|to expand/);
  expect(registry.getMessages()).toEqual([]);
});

it("decodes historical &quot; snapshots and nested same-name XML tags exactly once in TUI receipts", () => {
  // Intent: legacy &quot; samples, new unescaped-quote reminders, and nested same-name tags must each decode one layer cleanly.
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  const job = agent({ id: "jb_nested-1", summary: 'Check "quotes"' });
  const nestedReport = [
    "<result>inner</result>",
    "</subagent_result>",
    "</system_reminder>",
    'literal &quot; and "quotes"',
    "Log: /fake/a&b.log",
  ].join("\n");
  const block = formatRunResult({ sessionId: job.sessionId, state: "completed", report: nestedReport }, 'Task "with" <task>tags</task>', job);
  const expandedReceiptText = receiptView(block, { jobs: [{ ...job, outcome: "completed" }] }, true);
  expect(expandedReceiptText).toContain('Task "with" <task>tags</task>');
  expect(expandedReceiptText).toContain("<result>inner</result>");
  expect(expandedReceiptText).toContain("</subagent_result>");
  expect(expandedReceiptText).toContain("</system_reminder>");
  expect(expandedReceiptText).toContain('literal &quot; and "quotes"');
  expect(expandedReceiptText).toContain("Log: /fake/a&b.log");

  const legacyReminder = systemReminder(
    'Session reopened with missing job results.\nJobs:\n- jb_old subagent se_child (explorer), untracked: &quot;legacy &amp; &lt;tag&gt;&quot;',
  );
  const reminderRenderer = registry.getMessageRenderer(JOB_REMINDER_MESSAGE);
  const legacyRendered = reminderRenderer(
    { content: [{ type: "text", text: legacyReminder }] }, { expanded: true }, {},
  ).render(120).join("\n");
  expect(legacyRendered).toContain('"legacy & <tag>"');
  expect(legacyRendered).not.toContain("&quot;");

  const modernReminder = systemReminder(
    'Session reopened with missing job results.\nJobs:\n- jb_new subagent se_child (explorer), untracked: "modern &amp;quot; &lt;/system_reminder&gt;"',
  );
  const modernRendered = reminderRenderer(
    { content: [{ type: "text", text: modernReminder }] }, { expanded: true }, {},
  ).render(120).join("\n");
  expect(modernRendered).toContain('"modern &quot; </system_reminder>"');
});

it("registers receipt, reminder and steer summaries with expanded text", () => {
  // Intent: summarize structured outcomes and keep full message content available on expansion.
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  const render = (type: string, expanded = false, details?: unknown, text = "first line\nsecond line") => registry.getMessageRenderer(type)(
    { content: [{ type: "text", text }], details }, { expanded }, {},
  ).render(100).map((line: string) => line.trimEnd());
  const jobs = ["completed", "failed", "timed_out"].map((outcome) => ({ id: "jb_123456", kind: "shell", summary: "npm test", outcome }));
  expect(render(JOB_RESULT_MESSAGE, false, { jobs })).toEqual(["▸ Jobs  [1 completed · 1 failed · 1 timed out]"]);
  // Intent: a switched child shows the final role and elapsed time from the persisted receipt even on replay.
  expect(render(JOB_RESULT_MESSAGE, false, { jobs: [{ ...jobs[0], kind: "subagent", agentType: "coder", durationMs: 252000 }] }))
    .toEqual(["▸ Subagent coder · npm test  [completed · 4m12s · jb_…123456]"]);
  expect(render(JOB_RESULT_MESSAGE, false, { jobs: [{ ...jobs[0], durationMs: 12000 }] }))
    .toEqual(["▸ Shell npm test  [completed · 12s · jb_…123456]"]);
  // Intent: only confirmed cancellations count as stopped; failed cleanup remains visible collapsed.
  const stopped = { ...jobs[0], outcome: "cancelled" };
  const mixed = [stopped, { ...stopped, id: "jb_second" }, { ...jobs[1], id: "jb_third" }];
  expect(render(JOB_RESULT_MESSAGE, false, { reason: "user", jobs: mixed })).toEqual(["▸ Jobs  [2 stopped · 1 stop unconfirmed]"]);
  expect(render(JOB_RESULT_MESSAGE, false, { reason: "session_closed", cause: "quit", jobs: [stopped] })[0]).toContain("stop requested on exit");
  for (const [cause, label] of [["switch", "session switch"], ["reload", "reload"], ["fork", "fork"]]) {
    expect(render(JOB_RESULT_MESSAGE, false, { reason: "session_closed", cause, jobs: [stopped] })[0]).toContain(`stopped on ${label}`);
  }
  expect(render(JOB_RESULT_MESSAGE, true, undefined, "text\x1b[31m\x07")).toEqual(["▾ Job result", "text"]);
  expect(render(JOB_REMINDER_MESSAGE, false, undefined, systemReminder("Reopened\nJobs:\n- jb_123456 shell, untracked: npm")))
    .toEqual(["▸ Jobs  [1 untracked]"]);
  const steer = "New input from the delegating agent for your current task:\n\nfirst line\nsecond line";
  expect(render(JOB_STEER_MESSAGE, false, undefined, steer)).toEqual(["▸ Steer from parent"]);
  expect(render(JOB_REMINDER_MESSAGE, false, undefined, systemReminder("first line\nsecond line"))).toEqual(["▸ Jobs"]);
  for (const type of [JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE, JOB_STEER_MESSAGE]) {
    expect(render(type, true)).toEqual([expect.stringMatching(/^▾ /), "first line", "second line"]);
  }
});

it("reserves actual columns for risk ahead of long commands and mixed stop counts", () => {
  // Intent: the same padded component adapts to resizing without wrapping, even with wide graphemes.
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  const job = { ...shell(), summary: `\x1b[31m检查${"é中🔧".repeat(50)}\nignored`, outcome: "failed", durationMs: 1500 };
  const make = (jobs: unknown[]): Component => registry.getMessageRenderer(JOB_RESULT_MESSAGE)(
    { content: "private output", details: { jobs } }, { expanded: false, outputPad: 2 }, {},
  );
  const stopped = { ...job, outcome: "cancelled" };
  const cards = [
    [make([job]), "failed"],
    [make([{ ...job, outcome: "timed_out" }]), "timed out"],
    [make([{ ...stopped, cleanup: "deferred_on_quit" }]), "stop requested on exit"],
    [make([stopped, { ...job, cleanup: "unconfirmed" }, { ...stopped, cleanup: "deferred_on_quit" }]), "1 stop unconfirmed"],
  ] as const;
  for (const [card, risk] of cards) {
    for (const width of [40, 80, 120, 8, 3, 1]) {
      const lines = card.render(width);
      expect(lines).toHaveLength(1);
      expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width < 4 ? width : width - 2);
      expect(lines[0]).not.toMatch(/\x1b\[31m|\n|ignored|private output/);
      if (width >= 40) expect(lines[0]).toContain(risk);
    }
  }
  expect(cards[0][0].render(80)[0]).toContain("检查");
  expect(cards[3][0].render(80)[0]).toContain("1 stopped · 1 stop unconfirmed · 1 stop requested on exit");
});

it("keeps root receipt clicks local and resets on host reconstruction", () => {
  // Intent: only a left click on the title toggles; old unparseable data stays readable and inert.
  const registry = createToolRegistry();
  piBaseExtension(registry.pi as never);
  const make = (summary: string, expanded = false): Component => registry.getMessageRenderer(JOB_RESULT_MESSAGE)(
    { content: "<unknown>legacy\x07</unknown>", details: { jobs: [{ ...agent({ summary }), outcome: "completed" }] } },
    { expanded, keyText: () => "" }, {},
  );
  const a = make("first");
  const b = make("second");
  const title = a.render(100);
  expect(title[0]).toContain("explorer · first");
  expect(b.render(100)[0]).toContain("explorer · second");
  const event = click(0, 100, 1);
  for (const type of ["press", "drag", "release", "wheel"] as const) expect(a.handleMouse?.({ ...event, type })?.handled).not.toBe(true);
  expect(a.handleMouse?.({ ...event, button: "right" })?.handled).not.toBe(true);
  expect(a.handleMouse?.(event)?.handled).toBe(true);
  a.invalidate();
  expect(a.render(100)[1].trim()).toBe("<unknown>legacy</unknown>");
  expect(a.handleMouse?.(click(1, 100, 2))?.handled).not.toBe(true);
  expect(b.render(100)).toHaveLength(1);
  expect(a.handleMouse?.(click(0, 100, 2))?.handled).toBe(true);
  expect(a.render(100)).toEqual(title);
  expect(make("first", true).render(100)).toHaveLength(2);
  expect(registry.getEntries()).toEqual([]);
  expect(registry.getMessages()).toEqual([]);
});

it("renders waiting child counts and live subagent tool activity across widths", () => {
  // Intent: show ordinary child counts and fit verified tool activity to the available width.
  const subA = agent({ id: "jb_sub_a", sessionId: "sub-a", agentType: "coder", summary: "Slice E subagent transaction" });
  const subB = agent({ id: "jb_sub_b", sessionId: "sub-b", agentType: "coder", summary: "Slice I prompts and docs" });
  const subWait = agent({ id: "jb_sub_w", sessionId: "sub-wait", agentType: "reviewer", summary: "Coordinate 3 children" });
  const child1 = shell({ id: "jb_c1", ownerSessionId: "sub-wait" });
  const child2 = shell({ id: "jb_c2", ownerSessionId: "sub-wait" });
  const child3 = shell({ id: "jb_c3", ownerSessionId: "sub-wait" });

  const wide = renderJobsWidget(
    [subA, subB, subWait, child1, child2, child3],
    [],
    (id) => id === "sub-wait",
    () => undefined,
    65_000,
    120,
    false,
    {
      getSubagentLiveInfo: (id) => (
        id === "sub-a"
          ? { activeTool: "edit", model: "gpt-5" }
          : id === "sub-b"
            ? { activeTool: undefined, model: "gpt-5" }
            : undefined
      ),
    },
  );
  expect(wide[0]).toBe("⟳ 6 jobs running");
  expect(wide[1]).toBe("├─ coder · Slice E subagent transaction · edit · 1m05s · gpt-5");
  expect(wide[2]).toBe("├─ coder · Slice I prompts and docs · running · 1m05s · gpt-5");
  expect(wide[3]).toBe("└─ reviewer · waiting for 3 jobs · 1m05s · Coordinate 3 children");

  // Narrow screens drop optional model and title while keeping role · activeTool · elapsed within column width.
  for (const width of [48, 32, 20]) {
    const narrow = renderJobsWidget(
      [subA],
      [],
      () => false,
      () => undefined,
      65_000,
      width,
      false,
      { getSubagentLiveInfo: () => ({ activeTool: "shell", model: "claude-sonnet-4" }) },
    );
    expect(narrow.every((line) => visibleWidth(line) <= width)).toBe(true);
    expect(narrow[1]).not.toContain("claude-sonnet-4");
    if (width >= 32) {
      expect(narrow[1]).toContain("coder");
      expect(narrow[1]).toContain("shell · 1m05s");
    }
  }
});
