import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSubagentTaskTool, type SubagentTaskToolDeps } from "../src/subagent/task-tool.js";
import {
  PI_BASE_MODULE_INSTANCE_MARKER,
  PI_BASE_MODULE_INSTANCE_TOKEN,
  type SubagentSession,
  type SubagentSessionFactory,
} from "../src/subagent/runner.js";
import { subagentRegistry } from "../src/subagent/registry.js";
import { jobTable } from "../src/jobs/registry.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { stopJobs } from "../src/jobs/control.js";
import { DEPTH_ENTRY, ROOT_SESSION_ENTRY, rootSessionEntryData } from "../src/subagent/depth.js";

afterEach(() => {
  subagentRegistry.clear();
  jobTable.removeForRoot("parent");
  jobTable.removeForRoot("root-session");
});

interface CapturedTool {
  name: string;
  description: string;
  parameters: any;
  renderCall: (args: Record<string, unknown>, theme: unknown, context: unknown) => { render: (width: number) => string[] };
  renderResult: (result: unknown, options: { expanded?: boolean; isPartial?: boolean }, theme: unknown, context: unknown) => { render: (width: number) => string[] };
  execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: ((partial: { content: Array<{ text: string }> }) => void) | undefined, ctx: never) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
}

function registerAndCapture(deps: SubagentTaskToolDeps): CapturedTool {
  let captured: CapturedTool | undefined;
  registerSubagentTaskTool({ registerTool: (tool: unknown) => { captured = tool as CapturedTool; } } as never, deps);
  return captured!;
}

function ctx(sessionId = "parent", depth?: number, rootSessionId?: string): never {
  const entries: Array<{ type: string; customType: string; data: unknown }> = [];
  if (depth !== undefined) entries.push({ type: "custom", customType: DEPTH_ENTRY, data: { depth } });
  if (rootSessionId) entries.push({ type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData(rootSessionId) });
  return { cwd: "/tmp/work", sessionManager: { getSessionId: () => sessionId, getEntries: () => entries } } as never;
}

function fakeFactory(onSpawn?: (childDepth: number) => void): SubagentSessionFactory {
  const make = (id: string): SubagentSession => ({
    sessionId: id,
    prompt: async (_text, onEntered) => { onEntered(); },
    collect: () => ({ report: "ok", toolCount: 0 }),
    abort: vi.fn(),
    dispose: vi.fn(),
  });
  return {
    spawn: async ({ childDepth }) => {
      onSpawn?.(childDepth);
      return make("spawned");
    },
    resume: async ({ sessionId }) => make(sessionId),
  };
}

const baseDeps = (over: Partial<SubagentTaskToolDeps> = {}): SubagentTaskToolDeps => ({
  refreshAgentCatalog: () => undefined,
  getActiveAgentSubagents: () => ["worker"],
  hasAgent: (name: string) => ["worker", "other"].includes(name),
  getMaxConcurrency: () => 2,
  getMaxTotalConcurrency: () => undefined,
  getIdleTimeoutMs: () => undefined,
  getMaxTurns: () => 50,
  factory: fakeFactory(),
  ...over,
});

const text = (r: { content: Array<{ text: string }> }): string => r.content.map((c) => c.text).join("");
const render = (component: { render: (width: number) => string[] }): string => component.render(200).join("\n");

describe("task tool", () => {
  it("marks the definition with the owning pi-base module instance", () => {
    // Intent: child session startup uses this non-enumerable identity marker to reject a second
    // module copy whose process-local registries and permission hosts would be disconnected.
    const tool = registerAndCapture(baseDeps()) as unknown as Record<PropertyKey, unknown>;
    expect(tool[PI_BASE_MODULE_INSTANCE_MARKER]).toBe(PI_BASE_MODULE_INSTANCE_TOKEN);
  });

  it("rejects missing required args", async () => {
    const tool = registerAndCapture(baseDeps());
    expect((await tool.execute("1", { subagent_type: "worker" }, undefined, undefined, ctx())).isError).toBe(true);
    expect((await tool.execute("1", { prompt: "go" }, undefined, undefined, ctx())).isError).toBe(true);
  });

  it("reports a missing subagent_type with the currently available agents", async () => {
    const tool = registerAndCapture(baseDeps({ hasAgent: () => false }));
    const result = await tool.execute("1", { subagent_type: "ghost", prompt: "go" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('does not exist');
    expect(text(result)).toContain('worker');
  });

  it("rejects an existing subagent_type outside the allowlist", async () => {
    // Intent: only agents in the caller's `subagents` allowlist may be delegated to.
    const tool = registerAndCapture(baseDeps());
    const result = await tool.execute("1", { subagent_type: "other", prompt: "go" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("not allowed");
  });

  it("dispatches a valid task in the background", async () => {
    const tool = registerAndCapture(baseDeps());
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Dispatched to new subagent se_spawned as job jb_");
    expect(text(result)).toContain("Its report arrives in a <subagent_result> message");
  });

  it("returns interrupted assistant text together with the terminal error", async () => {
    // Intent: provider failures after partial generation must give the parent actionable text and
    // the failure reason while keeping the child session available for inspection or resume.
    let listener: ((event: unknown) => void) | undefined;
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "child-partial-error",
        subscribe: (next) => {
          listener = next;
          return () => undefined;
        },
        prompt: async (_text, onEntered) => {
          onEntered();
          listener?.({
            type: "message_end",
            message: {
              role: "assistant",
              stopReason: "error",
              errorMessage: "provider moderation failed",
              content: [{ type: "text", text: "usable partial findings" }],
            },
          });
        },
        collect: () => ({ report: "usable partial findings", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));

    const result = await tool.execute("1/nested", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('state="failed"');
    expect(text(result)).toContain("<error>\nprovider moderation failed\n</error>");
    expect(text(result)).toContain("<partial_result>\nusable partial findings\n</partial_result>");
  });

  it("refreshes the Agent catalog before validating and resuming a task", async () => {
    // Intent: replacing an Agent file in a live root session must affect the next resume without
    // requiring `/agent` or a root-session restart.
    const calls: string[] = [];
    const factory: SubagentSessionFactory = {
      spawn: async () => { throw new Error("unused"); },
      resume: async ({ sessionId }) => {
        calls.push("resume");
        return {
          sessionId,
          prompt: async (_text, onEntered) => { onEntered(); },
          collect: () => ({ report: "ok", toolCount: 0 }),
          abort: vi.fn(),
          dispose: vi.fn(),
        };
      },
    };
    const tool = registerAndCapture(baseDeps({
      refreshAgentCatalog: () => calls.push("refresh"),
      getActiveAgentSubagents: () => {
        calls.push("allowlist");
        return ["worker"];
      },
      hasAgent: () => {
        calls.push("exists");
        return true;
      },
      factory,
    }));

    const result = await tool.execute(
      "1",
      { subagent_type: "worker", prompt: "continue", session_id: "saved" },
      undefined,
      undefined,
      ctx(),
    );

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Resumed the subagent as new job");
    expect(calls).toEqual(["refresh", "allowlist", "exists", "resume"]);
  });

  it("registers without reading any workspace default", () => {
    // Registration has no session cwd; the static schema must not advertise a different workspace's value.
    const getMaxTurns = vi.fn(() => 7);
    const tool = registerAndCapture(baseDeps({ getMaxTurns }));
    expect(getMaxTurns).not.toHaveBeenCalled();
    expect(tool.parameters.properties.max_turns.description).toContain("configured default");
    expect(tool.parameters.properties.max_turns.description).not.toMatch(/Defaults to \d+/);
  });

  it("describes one call per independent delegation without repeating the system prompt", () => {
    // Intent: the tool description owns the one-call-per-subtask rule, while same-turn
    // batching lives in prompts/task-system.md (deduplicated in d02e8d3); the description
    // must not grow the removed duplicate back.
    const tool = registerAndCapture(baseDeps());
    expect(tool.description).toContain("such as `X + Y + Z`");
    expect(tool.description).toContain("into separate `task` calls");
    expect(tool.description).not.toContain("All calls must be emitted in the same assistant turn");
  });

  it("uses task max_turns to override the configured budget", async () => {
    // Intent: omit the override to retain the config budget, then prove a smaller call budget
    // reaches the runner's phase-report steer path for the same child behavior.
    const steer = vi.fn(async () => undefined);
    const factory: SubagentSessionFactory = {
      spawn: async () => {
        let listener: ((event: unknown) => void) | undefined;
        return {
          sessionId: "child-budget",
          prompt: async (_text, onEntered) => {
            onEntered();
            listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
            listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "report" }] } });
          },
          collect: () => ({ report: "report", toolCount: 1 }),
          subscribe: (next) => {
            listener = next;
            return () => undefined;
          },
          steer,
          abort: vi.fn(),
          dispose: vi.fn(),
        };
      },
      resume: async () => { throw new Error("unused"); },
    };
    const getMaxTurns = vi.fn(() => 2);
    const tool = registerAndCapture(baseDeps({ getMaxTurns, factory }));

    await tool.execute("configured/nested", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());
    expect(getMaxTurns).toHaveBeenCalledExactlyOnceWith("/tmp/work");
    expect(steer).not.toHaveBeenCalled();

    await tool.execute("override/nested", { subagent_type: "worker", prompt: "go", max_turns: 1 }, undefined, undefined, ctx());
    expect(steer).toHaveBeenCalledWith(expect.stringContaining("phase report"));
  });

  it("rejects a non-positive task max_turns override", async () => {
    // Intent: direct execution in tests bypasses TypeBox validation, so the tool also protects
    // the runner from an invalid budget supplied by a programmatic caller.
    const tool = registerAndCapture(baseDeps());
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go", max_turns: 0 }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("max_turns");
  });

  it("renders only the task command and prompt while running regardless of expansion", () => {
    // Intent: live progress belongs in the /subagent panel, so task history remains stable in every state.
    const tool = registerAndCapture(baseDeps());
    const call = render(
      tool.renderCall(
        { subagent_type: "worker", prompt: "line 1\nline 2", max_turns: 3 },
        {},
        { lastComponent: undefined },
      ),
    );
    expect(call).toContain("task new worker");
    expect(call).toContain("--max-turns 3");
    expect(call).not.toContain("--description");
    expect(call).toContain("line 1");
    expect(call).toContain("line 2");
    expect(call).not.toContain("Command");
    expect(call).not.toContain("Prompt");

    const partialResult = {
      content: [{ type: "text", text: "running · turns: 1 · tool calls: 1" }],
      details: {
        progress: true,
        progressEntries: ['→ read {"path":"src/a.ts"}', '✓ read {"path":"src/a.ts"}'],
        turns: 1,
        toolCalls: 1,
      },
    };
    expect(render(
      tool.renderResult(partialResult, { isPartial: true, expanded: false }, {}, { lastComponent: undefined }),
    )).toBe("");
    expect(render(
      tool.renderResult(partialResult, { isPartial: true, expanded: true }, {}, { lastComponent: undefined }),
    )).toBe("");

    const final = render(
      tool.renderResult(
        {
          content: [
            {
              type: "text",
              text: '<task id="s" state="completed">\n<task_result>\nREPORT\n</task_result>\n</task>',
            },
          ],
          details: { result: { sessionId: "s", state: "completed", report: "REPORT" } },
        },
        { isPartial: false },
        {},
        { lastComponent: undefined },
      ),
    );
    expect(final).toContain("task completed");
    expect(final).toContain("Result");
    expect(final).toContain("REPORT");
    expect(final).not.toContain("running · turns:");
  });

  it("uses configured collapsed task result budgets until expanded", () => {
    // Intent: final task results must respect the same render.* line/char policy as other tools.
    const tool = registerAndCapture(baseDeps({
      getCollapsedResultLines: () => 5,
      getCollapsedResultMaxChars: () => 1000,
    }));
    const report = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = {
      content: [{ type: "text", text: "" }],
      details: { result: { sessionId: "s", state: "completed", report } },
    };
    const collapsed = render(
      tool.renderResult(result, { isPartial: false, expanded: false }, {}, { lastComponent: undefined, cwd: "/tmp/work" }),
    );
    expect(collapsed).toContain("line 4");
    expect(collapsed).not.toContain("line 5");
    expect(collapsed).toContain("ctrl+o to expand");

    const expanded = render(
      tool.renderResult(result, { isPartial: false, expanded: true }, {}, { lastComponent: undefined, cwd: "/tmp/work" }),
    );
    expect(expanded).toContain("line 12");
    expect(expanded).not.toContain("ctrl+o to expand");
  });

  it("keeps task errors visible when successful result previews are disabled", () => {
    // Intent: task failures need a bounded diagnostic body even when zero suppresses successful reports.
    const tool = registerAndCapture(baseDeps({
      getCollapsedResultLines: () => 0,
    }));
    const report = Array.from({ length: 12 }, (_, index) => `failure ${index + 1} ${"x".repeat(300)}`).join("\n");
    const result = {
      content: [{ type: "text", text: "" }],
      details: { result: { sessionId: "s", state: "error", error: report } },
      isError: true,
    };

    const collapsed = render(
      tool.renderResult(result, { isPartial: false, expanded: false }, {}, {
        lastComponent: undefined,
        cwd: "/tmp/work",
        isError: true,
      }),
    );
    expect(collapsed).toContain("task error");
    expect(collapsed).toContain("failure 1");
    expect(collapsed).not.toContain("failure 10");
    expect(collapsed).toContain("output truncated");
    expect(collapsed).toContain("ctrl+o to expand");

    const expanded = render(
      tool.renderResult(result, { isPartial: false, expanded: true }, {}, {
        lastComponent: undefined,
        cwd: "/tmp/work",
        isError: true,
      }),
    );
    expect(expanded).toContain("failure 12");
    expect(expanded).not.toContain("ctrl+o to expand");
  });

  it("does not offer expansion when a disabled task preview shows the complete error", () => {
    // Intent: a short retained task error has no hidden body and should not look truncated.
    const tool = registerAndCapture(baseDeps({
      getCollapsedResultLines: () => 0,
    }));
    const result = {
      content: [{ type: "text", text: "" }],
      details: { result: { sessionId: "s", state: "error", error: "short failure" } },
      isError: true,
    };

    const rendered = render(
      tool.renderResult(result, { isPartial: false, expanded: false }, {}, {
        lastComponent: undefined,
        cwd: "/tmp/work",
        isError: true,
      }),
    );
    expect(rendered).toContain("short failure");
    expect(rendered).not.toContain("ctrl+o to expand");
    expect(rendered).not.toContain("...");
  });

  it("renders partial failed output after the error from a raw task envelope", () => {
    // Intent: restored tool results may lack in-memory details, so the textual envelope must retain
    // enough structure to reconstruct both the failure and its incomplete output.
    const tool = registerAndCapture(baseDeps());
    const result = {
      content: [{
        type: "text",
        text: [
          '<task id="s&amp;partial" state="error">',
          "<task_error>provider failed</task_error>",
          "<task_partial_result>",
          "draft &amp; findings",
          "</task_partial_result>",
          "</task>",
        ].join("\n"),
      }],
      isError: true,
    };

    const rendered = render(
      tool.renderResult(result, { isPartial: false, expanded: true }, {}, {
        lastComponent: undefined,
        cwd: "/tmp/work",
        isError: true,
      }),
    );
    expect(rendered).toContain("(s&partial)");
    expect(rendered).toContain("Error: provider failed");
    expect(rendered).toContain("Partial result (incomplete):");
    expect(rendered).toContain("draft & findings");
    expect(rendered).not.toContain("draft &amp; findings");
  });

  it("keeps child progress out of task partial updates", async () => {
    // Intent: live counters belong to the registry-backed widget/overlay, not the historical task block.
    let listener: ((event: unknown) => void) | undefined;
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "child-progress",
        subscribe: (fn) => {
          listener = fn;
          return () => undefined;
        },
        prompt: async (_text, onEntered) => {
          onEntered();
          listener?.({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "src/a.ts" } });
          listener?.({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read", isError: false, result: { content: [{ type: "text", text: "path: src/a.ts\n1|alpha" }] } });
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
        },
        collect: () => ({ report: "ok", toolCount: 1 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async ({ sessionId }) => ({
        sessionId,
        prompt: async (_text, onEntered) => { onEntered(); },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
    };
    const updates: string[] = [];
    const tool = registerAndCapture(baseDeps({ factory }));
    const result = await tool.execute("1/nested", { subagent_type: "worker", prompt: "go" }, undefined, (partial) => updates.push(text(partial)), ctx());
    expect(result.isError).toBeFalsy();
    expect(updates).toEqual([]);
    expect(text(result)).toContain('state="completed"');
  });

  it("delivers a queued steer after the original prompt ends and switches agent before entering it", async () => {
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    let promptCount = 0;
    const received: string[] = [];
    const switched = vi.fn(async () => undefined);
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "steer-child",
        prompt: async (value, onEntered) => {
          onEntered();
          if (promptCount++ === 0) await initialGate;
          else received.push(value);
        },
        switchAgent: switched,
        collect: () => ({ report: "final report", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({
      getActiveAgentSubagents: () => ["worker", "other"],
      factory,
    }));

    const dispatched = await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    expect(text(dispatched)).toContain("Dispatched to new subagent se_steer-child");
    const job = jobTable.currentSubagentJob("steer-child")!;
    const queue = getSteerQueue(job.id)!;
    const steer = tool.execute("steer", { subagent_type: "other", prompt: "new direction", session_id: "steer-child" }, undefined, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    expect(queue.peek()).toBeDefined();
    releaseInitial();

    const result = await steer;
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("has received this prompt");
    expect(switched).toHaveBeenCalledExactlyOnceWith("other");
    expect(received).toEqual([expect.stringContaining("new direction")]);
    expect(queue.delivered).toEqual(["new direction"]);
  });

  it("withdraws a queued steer when its caller is interrupted before delivery", async () => {
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "withdraw-child",
        prompt: async (_value, onEntered) => { onEntered(); await initialGate; },
        collect: () => ({ report: "done", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobTable.currentSubagentJob("withdraw-child")!;
    const queue = getSteerQueue(job.id)!;
    const controller = new AbortController();
    const steer = tool.execute("steer", { subagent_type: "worker", prompt: "withdraw me", session_id: "withdraw-child" }, controller.signal, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    controller.abort();
    const result = await steer;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("interrupted before the steer was delivered");
    expect(queue.delivered).toEqual([]);
    releaseInitial();
  });

  it("withdraws queued steers as not delivered when the child fails before continuation", async () => {
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((_resolve, reject) => {
      releaseInitial = () => reject(new Error("prompt failed"));
    });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "failed-steer-child",
        prompt: async (_value, onEntered) => { onEntered(); await initialGate; },
        collect: () => ({ report: "unused", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobTable.currentSubagentJob("failed-steer-child")!;
    const queue = getSteerQueue(job.id)!;
    const steer = tool.execute("steer", { subagent_type: "worker", prompt: "pending", session_id: "failed-steer-child" }, undefined, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    releaseInitial();
    const result = await steer;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("failed before receiving this prompt");
    expect(queue.delivered).toEqual([]);
  });

  it("withdraws queued steers when the running job is stopped", async () => {
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const aborted = vi.fn(() => releaseInitial());
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "stopped-steer-child",
        prompt: async (_value, onEntered) => { onEntered(); await initialGate; },
        collect: () => ({ report: "unused", toolCount: 0 }),
        abort: aborted,
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobTable.currentSubagentJob("stopped-steer-child")!;
    const queue = getSteerQueue(job.id)!;
    const steer = tool.execute("steer", { subagent_type: "worker", prompt: "pending", session_id: "stopped-steer-child" }, undefined, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    await stopJobs([job.id], "user", "jobs_panel");
    const result = await steer;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("user stopped the subagent");
    expect(queue.delivered).toEqual([]);
    expect(aborted).toHaveBeenCalled();
  });

  it("passes childDepth = parent depth + 1", async () => {
    // Intent: depth must increment per level so maxDepth can withhold `task` at the leaf.
    let seenDepth = 0;
    const tool = registerAndCapture(baseDeps({ factory: fakeFactory((d) => { seenDepth = d; }) }));
    await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx("parent", 2));
    expect(seenDepth).toBe(3);
  });

  it("enforces the per-session concurrency cap for new spawns", async () => {
    // Intent: a session running maxConcurrency subagents must reject further new delegations.
    const running = (id: string) => ({
      id: `${id}-job`, kind: "subagent" as const, sessionId: id, ownerSessionId: "parent",
      rootSessionId: "parent", agentType: "worker", state: "running" as const,
      turns: 0, toolCount: 0, startedAt: 0, summary: id,
    });
    jobTable.add(running("r1"));
    jobTable.add(running("r2"));
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 2 }));
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      "Task was not started: direct subagent concurrency limit reached (2/2 running or starting). Retry after one of them reports back.",
    );
  });

  it("enforces maxConcurrency across parallel task calls in the same turn", async () => {
    // Intent: parallel `task` execution must reserve slots before async spawn so the third
    // call in one batch fails immediately instead of slipping past the concurrency guard.
    let nextId = 0;
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: `spawned-${++nextId}`,
        prompt: async (_text, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async ({ sessionId }) => ({
        sessionId,
        prompt: async (_text, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
    };
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 2, factory }));

    const first = tool.execute("1", { subagent_type: "worker", prompt: "go-a" }, undefined, undefined, ctx());
    const second = tool.execute("2", { subagent_type: "worker", prompt: "go-b" }, undefined, undefined, ctx());
    const third = tool.execute("3", { subagent_type: "worker", prompt: "go-c" }, undefined, undefined, ctx());

    await Promise.resolve();
    releasePrompt();
    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    expect(r3.isError).toBe(true);
    expect(text(r3)).toContain("concurrency limit");
  });

  it("applies maxConcurrency to resumed subagent sessions too", async () => {
    // Intent: resume should consume the same concurrency budget as a new child run.
    jobTable.add({ id: "other-job", kind: "subagent", sessionId: "other", ownerSessionId: "parent", rootSessionId: "parent", agentType: "worker", state: "running", turns: 0, toolCount: 0, startedAt: 0, summary: "other" });
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 1 }));
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go", session_id: "resume-me" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("concurrency limit");
  });

  it("enforces maxTotalConcurrency across the whole root delegation tree", async () => {
    // Intent: nested delegation must respect the root-wide total cap even when the current parent
    // still has free direct-child capacity.
    jobTable.add({
      id: "sibling-job", kind: "subagent", sessionId: "sibling-child", ownerSessionId: "sibling-parent",
      rootSessionId: "root-session", agentType: "worker", state: "running", turns: 0, toolCount: 0,
      startedAt: 0, summary: "sibling",
    });
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 10, getMaxTotalConcurrency: () => 1 }));
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx("nested-parent", 2, "root-session"));
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      "Task was not started: total subagent concurrency limit reached (1/1 running or starting across this delegation tree). Retry after other delegated work reports back.",
    );
  });

  it("enforces maxTotalConcurrency across parallel starts under the same root", async () => {
    // Intent: the root-wide cap must count in-flight starts too, otherwise sibling branches could
    // slip past the total limit before their child sessions register as running.
    let nextId = 0;
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: `spawned-total-${++nextId}`,
        prompt: async (_text, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async ({ sessionId }) => ({
        sessionId,
        prompt: async (_text, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
    };
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 10, getMaxTotalConcurrency: () => 2, factory }));

    const first = tool.execute("1", { subagent_type: "worker", prompt: "go-a" }, undefined, undefined, ctx("parent-a", 2, "root-session"));
    const second = tool.execute("2", { subagent_type: "worker", prompt: "go-b" }, undefined, undefined, ctx("parent-b", 2, "root-session"));
    const third = tool.execute("3", { subagent_type: "worker", prompt: "go-c" }, undefined, undefined, ctx("parent-c", 2, "root-session"));

    await Promise.resolve();
    releasePrompt();
    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    expect(r3.isError).toBe(true);
    expect(text(r3)).toBe(
      "Task was not started: total subagent concurrency limit reached (2/2 running or starting across this delegation tree). Retry after other delegated work reports back.",
    );
  });

  it("rejects non-owner steering and job IDs as session references", async () => {
    // Intent: only the owning session may steer a child, and task references must be session IDs rather than job IDs.
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "protected-child",
        prompt: async (_prompt, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobTable.currentSubagentJob("protected-child")!;

    const nonOwner = await tool.execute(
      "outsider",
      { subagent_type: "worker", prompt: "intrude", session_id: "protected-child" },
      undefined,
      undefined,
      ctx("outsider"),
    );
    const jobReference = await tool.execute(
      "owner",
      { subagent_type: "worker", prompt: "resume", session_id: job.id },
      undefined,
      undefined,
      ctx(),
    );
    releasePrompt();

    expect(nonOwner.isError).toBe(true);
    expect(text(nonOwner)).toContain("started by another agent");
    expect(jobReference.isError).toBe(true);
    expect(text(jobReference)).toContain("session_id takes a subagent session ID (se_…), not a job ID.");
    expect(text(jobReference)).toContain(job.id);
  });

  it.each([
    ["model", undefined],
    ["owner_stopped", undefined],
    ["session_closed", "quit"],
  ] as const)("closes queued steers for %s stops", async (reason, cause) => {
    // Intent: every non-user stop reason cancels an undelivered steer instead of leaving its caller blocked.
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: `stopped-${reason}`,
        prompt: async (_prompt, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "unused", toolCount: 0 }),
        abort: vi.fn(() => releasePrompt()),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobTable.currentSubagentJob(`stopped-${reason}`)!;
    const steer = tool.execute(
      "steer",
      { subagent_type: "worker", prompt: "pending", session_id: job.sessionId },
      undefined,
      undefined,
      ctx(),
    );
    const queue = getSteerQueue(job.id)!;
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();

    await stopJobs([job.id], reason, cause);
    const result = await steer;

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Not delivered: the subagent's job was cancelled before it received this prompt.");
    expect(queue.delivered).toEqual([]);
  });

  it("does not create a job when factory startup fails", async () => {
    // Intent: a failed spawn must not leave a phantom running job or consume the parent's job slot.
    const spawn = vi.fn(async () => { throw new Error("factory startup failed"); });
    const tool = registerAndCapture(baseDeps({
      factory: { spawn, resume: async () => { throw new Error("unused"); } },
    }));

    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("factory startup failed");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(jobTable.owned("parent")).toEqual([]);
  });

  it("steers a parallel resume into the first job instead of opening the session twice", async () => {
    // Intent: serialize the factory-open window and deliver the second prompt to the existing job.
    let resumeCalls = 0;
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    let releasePrompt!: () => void;
    const running = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const prompts: string[] = [];
    const factory: SubagentSessionFactory = {
      spawn: async () => { throw new Error("unused"); },
      resume: async ({ sessionId }) => {
        resumeCalls += 1;
        await resumeGate;
        return {
          sessionId,
          prompt: async (prompt, onEntered) => {
            prompts.push(prompt);
            onEntered();
            if (prompts.length === 1) await running;
          },
          collect: () => ({ report: "ok", toolCount: 0 }),
          abort: vi.fn(),
          dispose: vi.fn(),
        };
      },
    };
    const tool = registerAndCapture(baseDeps({ factory }));

    const first = tool.execute("1", { subagent_type: "worker", prompt: "go-a", session_id: "same" }, undefined, undefined, ctx());
    const second = tool.execute("2", { subagent_type: "worker", prompt: "go-b", session_id: "same" }, undefined, undefined, ctx());

    expect(resumeCalls).toBe(1);
    releaseResume();
    const dispatch = await first;
    expect(dispatch.isError).toBe(false);
    const id = jobTable.currentSubagentJob("same")?.id;
    expect(id).toBeDefined();
    releasePrompt();
    expect(text(await second)).toContain(`Steered job ${id}`);
    expect(prompts).toEqual(["go-a", "New input from the delegating agent for your current task:\n\ngo-b"]);
    expect(resumeCalls).toBe(1);
  });

  it("refuses to resume a session that is currently running", async () => {
    // Intent: prevent double-driving one subagent session (P13).
    jobTable.add({ id: "s1-job", kind: "subagent", sessionId: "s1", ownerSessionId: "parent", rootSessionId: "parent", agentType: "worker", state: "running", turns: 0, toolCount: 0, startedAt: 0, summary: "running" });
    const tool = registerAndCapture(baseDeps());
    const result = await tool.execute("1/nested", { subagent_type: "worker", prompt: "go", session_id: "s1" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("currently running");
  });
});
