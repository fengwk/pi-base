// Intent: task event accounting recognizes the renamed public shell tool without changing command payloads.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectFromMessages,
  formatRunResult,
  getLiveSubagentView,
  runSubagent,
  subagentSessionDir,
  type SubagentSession,
  type SubagentSessionFactory,
} from "../src/subagent/runner.js";
import { ROOT_SESSION_ENTRY, rootSessionEntryData } from "../src/subagent/depth.js";
import { jobRegistry, type ShellJob, type SubagentJob } from "../src/jobs/registry.js";
import { startJob, stopSelectedJobs } from "../src/jobs/control.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { attachSession, detachSession } from "../src/jobs/delivery.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createTempWorkspace } from "./helpers.js";

afterEach(() => {
  for (const rootSessionId of ["parent", "new-parent", "root-session", "root-123"]) {
    jobRegistry.removeForRoot(rootSessionId);
  }
});

function fakeCtx(sessionId = "parent", entries: Array<{ type: string; customType?: string; data?: unknown }> = []): never {
  return { cwd: "/tmp/work", sessionManager: { getSessionId: () => sessionId, getEntries: () => entries } } as never;
}

function handle(id: string, opts: { prompt?: (text: string, onEntered: () => void) => Promise<void>; entered?: boolean; report?: string; toolCount?: number }): SubagentSession {
  return {
    sessionId: id,
    // Intent: fake prompts enter only when opting into job registration, matching the synchronous no-job path.
    prompt: async (_text, onEntered) => {
      if (opts.entered) onEntered();
      await opts.prompt?.(_text, onEntered);
    },
    collect: () => ({ report: opts.report, toolCount: opts.toolCount ?? 0 }),
    abort: vi.fn(),
    dispose: vi.fn(),
  };
}

function handleWithAssistantEvents(
  id: string,
  events: unknown[],
  opts: { report?: string; toolCount?: number } = {},
): SubagentSession {
  let listener: ((event: unknown) => void) | undefined;
  return {
    ...handle(id, opts),
    prompt: async () => {
      for (const event of events) listener?.(event);
    },
    subscribe(next) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  };
}

describe("runSubagent", () => {
  it("spawns, marks the job completed, and returns the report + session id", async () => {
    // Intent: the opt-in runner contract registers a job at prompt entry and records its final outcome.
    let startedJob: SubagentJob | undefined;
    const factory: SubagentSessionFactory = {
      spawn: async () => handle("child-1", { entered: true, report: "final report", toolCount: 3 }),
      resume: async () => handle("child-1", {}),
    };
    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, onStarted: (job) => { startedJob = job; } },
      factory,
    );
    expect(result).toMatchObject({ sessionId: "child-1", state: "completed", report: "final report" });
    expect(startedJob).toBeDefined();
    expect(startedJob).toMatchObject({
      kind: "subagent",
      state: "ended",
      outcome: "completed",
      sessionId: "child-1",
      toolCount: 3,
      ownerSessionId: "parent",
      rootSessionId: "parent",
    });
  });

  it("passes the current child depth when resuming through a new delegation layer", async () => {
    // Intent: resumed sessions must persist the caller's latest delegation depth rather than
    // inheriting the depth recorded by the layer that originally created them.
    const resume = vi.fn(async () => handle("child-resumed", { report: "resumed" }));
    const factory: SubagentSessionFactory = {
      spawn: async () => handle("unused", {}),
      resume,
    };

    await runSubagent(
      fakeCtx("new-parent"),
      { agentType: "reviewer", prompt: "continue", sessionId: "child-resumed", childDepth: 4 },
      factory,
    );

    expect(resume).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "child-resumed",
      agentType: "reviewer",
      childDepth: 4,
    }));
  });

  it("publishes only the read-only view while the runner owns the live session", async () => {
    // Intent: UI observers may inspect a running child, but the source must disappear once runner cleanup begins.
    let releasePrompt: (() => void) | undefined;
    const view = {
      cwd: "/tmp/work",
      getMessages: () => [],
      getStreamingMessage: () => undefined,
      getActiveTools: () => [],
      getCompletedTools: () => [],
      getToolDefinition: () => undefined,
      subscribe: () => () => undefined,
    };
    const child: SubagentSession = {
      sessionId: "child-view",
      prompt: (_text, onEntered) => {
        onEntered();
        return new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
      },
      collect: () => ({ report: "done", toolCount: 0 }),
      view,
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const resultPromise = runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2 },
      { spawn: async () => child, resume: async () => child },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(getLiveSubagentView("child-view")).toBe(view);

    releasePrompt?.();
    await resultPromise;
    expect(getLiveSubagentView("child-view")).toBeUndefined();
  });

  it("preserves the caller's persisted root-session id in the job record", async () => {
    // Intent: the opt-in job tree must retain the persisted root id supplied by the caller.
    let startedJob: SubagentJob | undefined;
    const factory: SubagentSessionFactory = {
      spawn: async () => handle("child-rooted", { entered: true, report: "ok" }),
      resume: async () => handle("child-rooted", {}),
    };
    await runSubagent(
      fakeCtx("child-parent", [{ type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData("root-123") }]),
      { agentType: "worker", prompt: "go", childDepth: 3, onStarted: (job) => { startedJob = job; } },
      factory,
    );
    expect(startedJob?.rootSessionId).toBe("root-123");
  });

  it("returns error state (not throwing) when the subagent prompt fails", async () => {
    // Intent: a failing subagent must not break the parent turn; it returns error + session id.
    const factory: SubagentSessionFactory = {
      spawn: async () => handle("child-err", { prompt: async () => { throw new Error("boom"); } }),
      resume: async () => handle("child-err", {}),
    };
    const result = await runSubagent(fakeCtx(), { agentType: "w", prompt: "p", childDepth: 2 }, factory);
    expect(result.state).toBe("error");
    expect(result.sessionId).toBe("child-err");
    expect(result.error).toContain("boom");
  });

  it("uses the final assistant error state even when prompt resolves normally", async () => {
    // Intent: Pi can represent a provider failure as a terminal assistant message rather than a
    // rejected prompt promise; delegating tasks must still report the child as failed.
    const child = handleWithAssistantEvents("child-terminal-error", [{
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "upstream provider returned 502",
        content: [{ type: "text", text: "partial" }],
      },
    }], { report: "stale prior report" });

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2 },
      { spawn: async () => child, resume: async () => child },
    );

    expect(result).toMatchObject({
      sessionId: "child-terminal-error",
      state: "error",
      error: "upstream provider returned 502",
      partialReport: "partial",
    });
  });

  it("does not expose text from an interrupted assistant turn that contains tool calls", async () => {
    // Intent: tool-driving narration is process output, not a partial final report for the parent.
    const child = handleWithAssistantEvents("child-toolcall-error", [{
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "tool call stream failed",
        content: [
          { type: "text", text: "I will inspect another file." },
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } },
        ],
      },
    }], { report: "I will inspect another file." });

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2 },
      { spawn: async () => child, resume: async () => child },
    );

    expect(result).toMatchObject({
      sessionId: "child-toolcall-error",
      state: "error",
      error: "tool call stream failed",
    });
  });

  it("reports a length-truncated terminal response as an error with partial output", async () => {
    // Intent: an output-token stop without a recovery tool turn is incomplete and must never look
    // like a successfully completed delegated report.
    const child = handleWithAssistantEvents("child-length", [{
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "length",
        content: [{ type: "text", text: "unfinished final report" }],
      },
    }], { report: "unfinished final report" });

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2 },
      { spawn: async () => child, resume: async () => child },
    );

    expect(result).toMatchObject({
      sessionId: "child-length",
      state: "error",
      error: "Subagent assistant response was truncated before completion.",
      partialReport: "unfinished final report",
    });
  });

  it("bounds interrupted output before returning the structured task result", async () => {
    // Intent: details are persisted in the parent session, so they must obey the same bound as the
    // textual envelope instead of duplicating an arbitrarily large child response.
    const child = handleWithAssistantEvents("child-long-error", [{
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "provider failed",
        content: [{ type: "text", text: `prefix\n${"x".repeat(9_000)}\nshould be omitted` }],
      },
    }]);

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2 },
      { spawn: async () => child, resume: async () => child },
    );

    expect(result.partialReport?.length).toBeLessThanOrEqual(4_000);
    expect(result.partialReport).toContain("... [partial report truncated at 4000 characters]");
    expect(result.partialReport).not.toContain("should be omitted");
  });

  it("clears a transient assistant error after a successful retry", async () => {
    // Intent: only the final assistant message determines the delegation result when Pi retries a
    // failed provider response within the same prompt.
    const child = handleWithAssistantEvents("child-terminal-recovered", [
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "temporary",
          content: [{ type: "text", text: "failed attempt draft" }],
        },
      },
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "recovered" }] },
      },
    ], { report: "recovered" });

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2 },
      { spawn: async () => child, resume: async () => child },
    );

    expect(result).toMatchObject({
      sessionId: "child-terminal-recovered",
      state: "completed",
      report: "recovered",
    });
  });

  it("reports a terminal assistant abort as cancelled without a parent abort signal", async () => {
    // Intent: runtime/provider aborts can end as assistant messages while the parent signal stays
    // active; these must not be misreported as successful delegations.
    const child = handleWithAssistantEvents("child-terminal-aborted", [{
      type: "message_end",
      message: { role: "assistant", stopReason: "aborted", content: [] },
    }]);

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2 },
      { spawn: async () => child, resume: async () => child },
    );

    expect(result.state).toBe("cancelled");
    expect(result.error).toContain("aborted");
  });

  it("cascades parent-turn cancellation to the subagent and reports cancelled", async () => {
    // Intent: aborting the parent turn must abort the child session and yield a cancelled result.
    const controller = new AbortController();
    const child = handle("child-cx", {
      prompt: async (_text, onEntered) => {
        onEntered();
        controller.abort();
        throw new Error("interrupted");
      },
    });
    const factory: SubagentSessionFactory = { spawn: async () => child, resume: async () => child };
    const result = await runSubagent(
      fakeCtx(),
      { agentType: "w", prompt: "p", childDepth: 2, signal: controller.signal },
      factory,
    );
    expect(result.state).toBe("cancelled");
    expect(result.error).toBe(`Task cancelled for session se_${result.sessionId}.`);
    expect(child.abort).toHaveBeenCalledTimes(1);
  });

  it("treats a prompt that resolves after abort as cancelled instead of completed", async () => {
    // Intent: Pi resolves aborted child prompts with a terminal assistant message; task must still
    // surface cancellation rather than incorrectly reporting completion.
    const controller = new AbortController();
    const child = handle("child-cx-resolved", {
      prompt: async (_text, onEntered) => {
        onEntered();
        controller.abort();
      },
      report: "should not surface",
      toolCount: 4,
    });
    const factory: SubagentSessionFactory = { spawn: async () => child, resume: async () => child };
    const result = await runSubagent(
      fakeCtx(),
      { agentType: "w", prompt: "p", childDepth: 2, signal: controller.signal },
      factory,
    );
    expect(result.state).toBe("cancelled");
    expect(result.error).toBe(`Task cancelled for session se_${result.sessionId}.`);
    expect(result.error).toContain("child-cx-resolved");
    expect(child.abort).toHaveBeenCalledTimes(1);
  });

  it("keeps terminal response text when parent cancellation resolves the prompt", async () => {
    // Intent: cancellation can resolve rather than reject prompt(); if Pi emitted an interrupted
    // terminal response first, the parent should receive that response under the partial tag.
    const controller = new AbortController();
    let listener: ((event: unknown) => void) | undefined;
    const child: SubagentSession = {
      sessionId: "child-cx-partial",
      prompt: async () => {
        listener?.({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "aborted",
            content: [{ type: "text", text: "interrupted final response" }],
          },
        });
        controller.abort();
      },
      collect: () => ({ report: "interrupted final response", toolCount: 0 }),
      subscribe(next) {
        listener = next;
        return () => undefined;
      },
      abort: vi.fn(),
      dispose: vi.fn(),
    };

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, signal: controller.signal },
      { spawn: async () => child, resume: async () => child },
    );

    expect(result).toMatchObject({
      sessionId: "child-cx-partial",
      state: "cancelled",
      partialReport: "interrupted final response",
    });
  });

  it("propagates a parent abort to already-running descendant subagents in the same tree", async () => {
    // Intent: user cancellation in the root session should fan out to all live descendants, not
    // rely on each intermediate parent session to relay aborts correctly.
    const topController = new AbortController();
    let releaseGrandchild!: () => void;
    const grandchild: SubagentSession = {
      sessionId: "grandchild-running",
      prompt: (_text, onEntered) => {
        onEntered();
        return new Promise<void>((_resolve, reject) => {
          releaseGrandchild = () => reject(new Error("grandchild aborted"));
        });
      },
      collect: () => ({ report: undefined, toolCount: 0 }),
      abort: vi.fn(() => releaseGrandchild()),
      dispose: vi.fn(),
    };
    const nestedFactory: SubagentSessionFactory = {
      spawn: async () => grandchild,
      resume: async () => grandchild,
    };
    const childAbort = vi.fn(() => undefined);
    const child: SubagentSession = {
      sessionId: "child-parent",
      prompt: async () => {
        const nested = runSubagent(
          fakeCtx("child-parent", [{ type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData("root-session") }]),
          { agentType: "leaf", prompt: "leaf", childDepth: 3, onStarted: () => undefined },
          nestedFactory,
        );
        await vi.waitFor(() => expect(jobRegistry.currentSubagentJob("grandchild-running")).toBeDefined());
        topController.abort();
        await nested;
      },
      collect: () => ({ report: undefined, toolCount: 0 }),
      abort: childAbort,
      dispose: vi.fn(),
    };
    const topFactory: SubagentSessionFactory = {
      spawn: async () => child,
      resume: async () => child,
    };
    const result = await runSubagent(
      fakeCtx("root-session"),
      { agentType: "worker", prompt: "go", childDepth: 2, signal: topController.signal },
      topFactory,
    );
    expect(result.state).toBe("cancelled");
    await vi.waitFor(() => expect(childAbort).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(grandchild.abort).toHaveBeenCalledTimes(1));
  });

  it("returns an error result when the session cannot even be created", async () => {
    // Intent: a factory failure (e.g. resume of a missing session) must surface as error, not throw.
    const factory: SubagentSessionFactory = {
      spawn: async () => { throw new Error("spawn failed"); },
      resume: async () => { throw new Error("not found"); },
    };
    const result = await runSubagent(fakeCtx(), { agentType: "w", prompt: "p", childDepth: 2 }, factory);
    expect(result.state).toBe("error");
    expect(result.error).toContain("spawn failed");
  });

  it("does not create or resume a session when cancellation already happened", async () => {
    // Intent: an already-cancelled parent turn must not pay startup cost or create an orphan session.
    const controller = new AbortController();
    controller.abort();
    const spawn = vi.fn(async () => handle("unexpected", {}));
    const resume = vi.fn(async () => handle("unexpected", {}));
    const factory: SubagentSessionFactory = { spawn, resume };
    const staleCtx = {
      sessionManager: {
        getSessionId: () => { throw new Error("cancelled calls must not inspect session context"); },
      },
    } as never;

    const fresh = await runSubagent(
      staleCtx,
      { agentType: "w", prompt: "p", childDepth: 2, signal: controller.signal },
      factory,
    );
    const resumed = await runSubagent(
      staleCtx,
      { agentType: "w", prompt: "p", sessionId: "saved-session", childDepth: 2, signal: controller.signal },
      factory,
    );

    expect(fresh).toEqual({
      sessionId: "",
      state: "cancelled",
      error: "Task cancelled before the subagent started.",
    });
    expect(resumed.state).toBe("cancelled");
    expect(resumed.sessionId).toBe("saved-session");
    expect(resumed.error).toBe("Task cancelled for session se_saved-session.");
    expect(spawn).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(jobRegistry.forRoot("parent")).toEqual([]);
  });

  it("cancels while session creation is in flight and disposes a late session", async () => {
    // Intent: cancellation must not wait for a slow factory; if creation eventually finishes, the
    // orphan session must be disposed without ever entering the live registry.
    const controller = new AbortController();
    let resolveSpawn!: (session: SubagentSession) => void;
    let markSpawnStarted!: () => void;
    const spawnStarted = new Promise<void>((resolve) => {
      markSpawnStarted = resolve;
    });
    const child = handle("late-child", { report: "should not run" });
    const prompt = vi.fn(async () => undefined);
    child.prompt = prompt;
    const spawn = vi.fn(() => {
      markSpawnStarted();
      return new Promise<SubagentSession>((resolve) => {
        resolveSpawn = resolve;
      });
    });
    const pending = runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, signal: controller.signal },
      { spawn, resume: spawn },
    );
    await spawnStarted;
    controller.abort();

    const promptOutcome = await Promise.race([
      pending,
      new Promise<"timed out">((resolve) => setTimeout(() => resolve("timed out"), 50)),
    ]);
    resolveSpawn(child);
    const eventual = await pending;
    await vi.waitFor(() => expect(child.dispose).toHaveBeenCalledTimes(1));

    expect(promptOutcome).not.toBe("timed out");
    expect(eventual).toEqual({
      sessionId: "",
      state: "cancelled",
      error: "Task cancelled before the subagent started.",
    });
    expect(prompt).not.toHaveBeenCalled();
  });

  it("emits live progress, updates job counters, and ignores registration hook failures", async () => {
    // Intent: structured progress drives job-table counters, while auxiliary hooks cannot break delegation.
    const progress: Array<{ kind: string; text: string; turns?: number; toolCalls?: number }> = [];
    const jobSnapshots: Array<{ state: string; turns: number; toolCount: number; lastActivity?: string }> = [];
    let started: SubagentJob | undefined;
    let jobId: string | undefined;
    const stopObservingJobs = jobRegistry.onChange(() => {
      const job = jobId ? jobRegistry.get(jobId) : undefined;
      if (job?.kind === "subagent") {
        jobSnapshots.push({
          state: job.state,
          turns: job.turns,
          toolCount: job.toolCount,
          ...(job.lastActivity ? { lastActivity: job.lastActivity } : {}),
        });
      }
    });
    const unsubscribe = vi.fn();
    let listener!: (event: unknown) => void;
    const child: SubagentSession = {
      sessionId: "child-progress",
      async prompt(_text, onEntered) {
        onEntered();
        listener({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "src/a.ts" } });
        listener({ type: "tool_execution_update", toolCallId: "call-1", toolName: "read", partialResult: { content: [{ type: "text", text: "path: src/a.ts" }] } });
        listener({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read", result: { content: [{ type: "text", text: "path: src/a.ts\n1|alpha" }] } });
        listener({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "final summary" }] },
        });
        listener({ type: "ignored" });
      },
      collect: () => ({ report: "done", toolCount: 2 }),
      subscribe(callback) {
        listener = callback;
        return unsubscribe;
      },
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const factory: SubagentSessionFactory = { spawn: async () => child, resume: async () => child };
    const result = await runSubagent(
      fakeCtx(),
      {
        agentType: "worker",
        prompt: "go",
        childDepth: 2,
        onStarted(job) { started = job; jobId = job.id; },
        onRegistered() {
          throw new Error("ignore me");
        },
        onProgress(update) {
          progress.push(update);
        },
      },
      factory,
    );
    stopObservingJobs();
    expect(result).toMatchObject({ sessionId: "child-progress", state: "completed", report: "done" });
    expect(jobSnapshots).toContainEqual({
      state: "running",
      turns: 1,
      toolCount: 1,
      lastActivity: '✓ read {"path":"src/a.ts"}',
    });
    expect(started).toMatchObject({ state: "ended", outcome: "completed", toolCount: 2 });
    expect(progress).toEqual([
      { kind: "status", text: "started worker session child-progress" },
      { kind: "tool", text: '→ read {"path":"src/a.ts"}', toolCalls: 1 },
      { kind: "tool", text: '✓ read {"path":"src/a.ts"}' },
      { kind: "assistant", text: "assistant\nfinal summary", turns: 1 },
      { kind: "status", text: "completed" },
    ]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(child.dispose).toHaveBeenCalledTimes(1);
  });

  it("claims watchdog timeout before cancellation, aborts the tree immediately, and waits for bottom-up disposal", async () => {
    // Intent: waiting pauses B's timer. Once resumed the timeout locks the tree, aborts both C and B immediately and idempotently, and disposes C before B.
    vi.useFakeTimers();
    const aborted: string[] = [];
    const disposed: string[] = [];
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    function blocked(id: string): SubagentSessionFactory {
      let exit!: () => void;
      const child: SubagentSession = {
        ...handle(id, {}), prompt: async (_, start) => { start(); await new Promise<void>(resolve => { exit = resolve; }); },
        abort: () => { aborted.push(id); exit(); },
        dispose: () => { disposed.push(id); return id === "C" ? cleanup : undefined; },
      };
      return { spawn: async () => child, resume: async () => child };
    }
    const args = { agentType: "worker", prompt: "go", childDepth: 2, onStarted: vi.fn() };
    try {
      const b = runSubagent(fakeCtx(), { ...args, idleTimeoutMs: 30 }, blocked("B"));
      await vi.advanceTimersByTimeAsync(0);
      const job = jobRegistry.currentSubagentJob("B")!;
      const c = runSubagent(fakeCtx("B"), args, blocked("C"));
      jobRegistry.setWaiting("B", true);
      await vi.advanceTimersByTimeAsync(100);
      expect(aborted).toEqual([]);
      jobRegistry.setWaiting("B", false);
      await vi.advanceTimersByTimeAsync(30);
      expect(aborted).toEqual(["C", "B"]);
      expect(disposed).toEqual(["C"]);
      const cancel = stopSelectedJobs([job.id], "model");
      release();
      const [result] = await Promise.all([b, c]);
      expect(aborted).toEqual(["C", "B"]);
      expect(disposed).toEqual(["C", "B"]);
      expect(await cancel).toMatchObject([{ outcome: "timed_out", won: false }]);
      // Intent: the receipt text must agree with the timeout shown in jobs and the UI.
      expect(result.block).toContain('state="timed_out"');
      expect(result.block).toContain("idle timeout after 30ms");
    } finally { release(); vi.useRealTimers(); }
  });

  it("aborts a running parent and rejects queued steers immediately without waiting for slow descendants, and confirms pure quit cleanup", async () => {
    // Intent: sealing a stop tree interrupts the parent once (idempotently) and closes undelivered steers before slow child cleanup finishes, while pure subagent quit records cleanup=confirmed.
    const sendMessage = vi.fn();
    attachSession("parent", { sendMessage } as unknown as ExtensionAPI, "tui");
    let releasePrompt!: () => void;
    let releaseLeaf!: () => void;
    const abort = vi.fn(() => releasePrompt());
    const dispose = vi.fn();
    const child: SubagentSession = {
      ...handle("child-early-abort", {}),
      prompt: async (_text, start) => { start(); await new Promise<void>(resolve => { releasePrompt = resolve; }); },
      abort,
      dispose,
    };
    const running = runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "work", childDepth: 2, onStarted() {} },
      { spawn: async () => child, resume: async () => child },
    );
    try {
      await vi.waitFor(() => expect(jobRegistry.currentSubagentJob("child-early-abort")).toBeDefined());
      const job = jobRegistry.currentSubagentJob("child-early-abort")!;
      const leaf: ShellJob = {
        id: "jb_slow_leaf", kind: "shell", ownerSessionId: job.sessionId, rootSessionId: "parent",
        startedAt: Date.now(), summary: "slow", state: "running", command: "sleep 30", workdir: "/tmp",
        pid: 999, outputPath: "/tmp/slow.log", deadlineAt: Date.now() + 60_000,
      };
      startJob(leaf, { stop: () => new Promise<string>(resolve => { releaseLeaf = () => resolve("leaf-stopped"); }) });
      const steer = getSteerQueue(job.id)!.enqueue("extra", undefined);

      const stop = stopSelectedJobs([job.id], "session_closed", "quit");
      // Parent is aborted and its queued steer is rejected immediately while the slow leaf is still stopping.
      expect(abort).toHaveBeenCalledTimes(1);
      await expect(steer).resolves.toEqual({ delivered: false, reason: "cancelled", error: undefined });
      expect(dispose).not.toHaveBeenCalled();

      releaseLeaf();
      const [end] = await stop;
      await running;
      expect(abort).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(end).toMatchObject({ id: job.id, outcome: "cancelled", cleanup: "confirmed" });
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        details: expect.objectContaining({
          reason: "session_closed",
          cause: "quit",
          jobs: [expect.objectContaining({ id: job.id, outcome: "cancelled", cleanup: "confirmed" })],
        }),
      }), { triggerTurn: false });
    } finally {
      releaseLeaf?.();
      releasePrompt?.();
      detachSession("parent");
    }
  });

  it("emits subagent_result state=unknown for an unconfirmed user cancellation", async () => {
    const sendMessage = vi.fn();
    attachSession("parent", { sendMessage } as unknown as ExtensionAPI, "tui");
    let releasePrompt!: () => void;
    const child: SubagentSession = {
      ...handle("child-user-unknown", {}),
      prompt: async (_text, start) => { start(); await new Promise<void>(resolve => { releasePrompt = resolve; }); },
      abort: vi.fn(() => releasePrompt?.()),
      dispose: vi.fn(async () => { throw new Error("dispose could not confirm"); }),
    };
    const running = runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "investigate", childDepth: 2, onStarted() {} },
      { spawn: async () => child, resume: async () => child },
    );
    try {
      await vi.waitFor(() => expect(jobRegistry.currentSubagentJob("child-user-unknown")).toBeDefined());
      const job = jobRegistry.currentSubagentJob("child-user-unknown")!;
      const [end] = await stopSelectedJobs([job.id], "user", "jobs_panel");
      const result = await running;
      expect(end).toMatchObject({ outcome: "unknown", cleanup: "unconfirmed", intent: { kind: "cancel", by: "user", cause: "jobs_panel" } });
      expect(result.block).toContain('state="unknown"');
      expect(result.block).not.toContain('state="failed"');
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        content: expect.stringContaining(`session_id="se_child-user-unknown" state="unknown">`),
        details: expect.objectContaining({
          reason: "user", cause: "jobs_panel",
          jobs: [expect.objectContaining({ outcome: "unknown", cleanup: "unconfirmed" })],
        }),
      }), { triggerTurn: false });
      expect(sendMessage.mock.calls[0]![0].content).toContain("Stop unconfirmed.");
      expect(sendMessage.mock.calls[0]![0].content).toContain("dispose could not confirm");
      expect(sendMessage.mock.calls[0]![0].content).not.toContain('state="failed"');
    } finally {
      releasePrompt?.();
      detachSession("parent");
    }
  });

  it("keeps the task, partial report and original failure when child cleanup also fails", async () => {
    // Intent: the parent's actual receipt, not just the runner return value, must retain the evidence.
    const sendMessage = vi.fn();
    attachSession("parent", { sendMessage } as unknown as ExtensionAPI, "tui");
    const child = handleWithAssistantEvents("child-failed", [{ type: "message_end", message: {
      role: "assistant", stopReason: "error", errorMessage: "provider failed", content: [{ type: "text", text: "work <done>" }],
    } }]);
    const emit = child.prompt;
    child.prompt = async (text, enter) => { enter(); await emit(text, enter); };
    child.dispose = async () => { throw Error("dispose failed"); };
    try {
      await runSubagent(fakeCtx(), { agentType: "worker", childDepth: 2, prompt: "original task", onStarted() {} },
        { spawn: async () => child, resume: async () => child });
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        content: expect.stringContaining([
          'session_id="se_child-failed" state="failed">', "<task>", "original task", "</task>",
          "<error>", "provider failed", "Stop unconfirmed. dispose failed", "</error>",
          "<partial_result>", "work &lt;done&gt;", "</partial_result>",
        ].join("\n")),
        details: expect.objectContaining({ jobs: [expect.objectContaining({ outcome: "failed", cleanup: "unconfirmed" })] }),
      }), { triggerTurn: true });
    } finally { detachSession("parent"); }
  });

  it("aborts a subagent that stays idle past idleTimeoutMs", async () => {
    // Intent: a delegated child that stops emitting any assistant/session activity should
    // not block the parent forever.
    vi.useFakeTimers();
    let rejectPrompt!: (error: Error) => void;
    const child: SubagentSession = {
      sessionId: "child-idle",
      prompt: () => new Promise<void>((_resolve, reject) => {
        rejectPrompt = reject;
      }),
      collect: () => ({ report: undefined, toolCount: 0 }),
      abort: vi.fn(() => rejectPrompt(new Error("watchdog abort"))),
      dispose: vi.fn(),
    };
    const factory: SubagentSessionFactory = { spawn: async () => child, resume: async () => child };
    try {
      const resultPromise = runSubagent(
        fakeCtx(),
        { agentType: "worker", prompt: "go", childDepth: 2, idleTimeoutMs: 50 },
        factory,
      );
      await vi.advanceTimersByTimeAsync(60);
      const result = await resultPromise;
      expect(result.state).toBe("error");
      expect(result.error).toContain("idle timeout after 50ms");
      expect(child.abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("observes asynchronous abort failures from the idle watchdog", async () => {
    // Intent: session abort may return a rejecting promise; the timer callback must attach rejection
    // handling so a failed cleanup cannot become a process-level unhandled rejection.
    vi.useFakeTimers();
    let rejectPrompt!: (error: Error) => void;
    const abortCompletion = Promise.reject(new Error("abort cleanup failed"));
    const catchSpy = vi.spyOn(abortCompletion, "catch");
    void abortCompletion.catch(() => undefined);
    const child: SubagentSession = {
      sessionId: "child-idle-abort-rejection",
      prompt: () => new Promise<void>((_resolve, reject) => {
        rejectPrompt = reject;
      }),
      collect: () => ({ report: undefined, toolCount: 0 }),
      abort: vi.fn(() => {
        rejectPrompt(new Error("watchdog abort"));
        return abortCompletion;
      }),
      dispose: vi.fn(),
    };
    try {
      const resultPromise = runSubagent(
        fakeCtx(),
        { agentType: "worker", prompt: "go", childDepth: 2, idleTimeoutMs: 50 },
        { spawn: async () => child, resume: async () => child },
      );
      await vi.advanceTimersByTimeAsync(60);
      const result = await resultPromise;

      expect(result.state).toBe("error");
      expect(catchSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not count long-running tool execution silence toward idleTimeoutMs", async () => {
    // Intent: idle watchdog should target model/session-side stalls; once a tool
    // starts running, silence during the tool body itself should not trip idle.
    vi.useFakeTimers();
    let listener: ((event: unknown) => void) | undefined;
    let rejectPrompt!: (error: Error) => void;
    const child: SubagentSession = {
      sessionId: "child-tool-idle",
      prompt: async () => {
        listener?.({ type: "tool_execution_start", toolCallId: "call-shell", toolName: "shell", args: { command: "sleep 999" } });
        await new Promise<void>((_resolve, reject) => {
          rejectPrompt = reject;
        });
      },
      collect: () => ({ report: undefined, toolCount: 0 }),
      subscribe(next) {
        listener = next;
        return () => undefined;
      },
      abort: vi.fn(() => rejectPrompt(new Error("tool-finished-timeout"))),
      dispose: vi.fn(),
    };
    const factory: SubagentSessionFactory = { spawn: async () => child, resume: async () => child };
    try {
      const resultPromise = runSubagent(
        fakeCtx(),
        { agentType: "worker", prompt: "go", childDepth: 2, idleTimeoutMs: 50 },
        factory,
      );
      await vi.advanceTimersByTimeAsync(200);
      expect(child.abort).toHaveBeenCalledTimes(0);

      listener?.({ type: "tool_execution_end", toolCallId: "call-shell", toolName: "shell", isError: false, result: { content: [{ type: "text", text: "done" }] } });
      await vi.advanceTimersByTimeAsync(60);
      const result = await resultPromise;
      expect(child.abort).toHaveBeenCalledTimes(1);
      expect(result.state).toBe("error");
      expect(result.error).toContain("idle timeout after 50ms");
    } finally {
      vi.useRealTimers();
    }
  });

  it("steers the child at the turn budget without hard-aborting it", async () => {
    // Intent: once a reminder appends at budget, schedule the next reminder five turns later instead of spamming turn 2;
    // when reminder append always throws, keep the transport failure advisory without false progress or aborting the report.
    const runCase = async (failTransport: boolean) => {
      const progress: string[] = [];
      let listener: ((event: unknown) => void) | undefined;
      const steer = vi.fn((_text: string) => {
        if (failTransport) throw new Error("steer transport unavailable");
      });
      const child: SubagentSession = {
        sessionId: failTransport ? "child-turn-limit-fail" : "child-turn-limit",
        prompt: async () => {
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final answer" }] } });
        },
        collect: () => ({ report: "final answer", toolCount: 2 }),
        subscribe(next) { listener = next; return () => undefined; },
        setStep(decide) {
          const next = listener!;
          listener = event => {
            next(event);
            decide((_type, text) => { steer(text); return "id"; });
          };
        },
        abort: vi.fn(),
        dispose: vi.fn(),
      };
      const result = await runSubagent(
        fakeCtx(),
        { agentType: "worker", prompt: "go", childDepth: 2, maxTurns: 1, onProgress(update) { progress.push(update.text); } },
        { spawn: async () => child, resume: async () => child },
      );
      return { result, steer, child, progress };
    };

    const ok = await runCase(false);
    expect(ok.steer).toHaveBeenCalledTimes(1);
    expect(ok.steer).toHaveBeenCalledWith(expect.stringContaining("turn budget for this task"));
    expect(ok.steer).toHaveBeenCalledWith(expect.stringContaining("phase report"));
    expect(ok.child.abort).toHaveBeenCalledTimes(0);
    expect(ok.result).toMatchObject({ sessionId: "child-turn-limit", state: "completed", report: "final answer" });
    expect(ok.progress.join("\n")).toContain("turn budget reached (1/1)");
    expect(ok.progress.join("\n")).not.toContain("turn budget reached (2/1)");

    const failed = await runCase(true);
    expect(failed.steer).toHaveBeenCalledTimes(2);
    expect(failed.child.abort).toHaveBeenCalledTimes(0);
    expect(failed.result).toMatchObject({ sessionId: "child-turn-limit-fail", state: "completed", report: "final answer" });
    expect(failed.progress.join("\n")).not.toContain("turn budget");
  });

  it("does not steer a final-only assistant turn that exactly reaches maxTurns", async () => {
    // Intent: a terminal answer must remain the collected report rather than enqueueing a new model turn.
    let listener: ((event: unknown) => void) | undefined;
    const steer = vi.fn((_text: string) => undefined);
    const child: SubagentSession = {
      sessionId: "child-final-at-limit",
      prompt: async () => {
        listener?.({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "final answer" }] },
        });
      },
      collect: () => ({ report: "final answer", toolCount: 0 }),
      subscribe(next) {
        listener = next;
        return () => undefined;
      },
      setStep(decide) {
        const next = listener!;
        listener = event => {
          next(event);
          decide((_type, text) => { steer(text); return "id"; });
        };
      },
      abort: vi.fn(),
      dispose: vi.fn(),
    };

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, maxTurns: 1 },
      { spawn: async () => child, resume: async () => child },
    );

    expect(steer).not.toHaveBeenCalled();
    expect(result).toMatchObject({ sessionId: "child-final-at-limit", state: "completed", report: "final answer" });
  });

  it("re-steers every five effective tool-driving turns after maxTurns", async () => {
    // Intent: a noncompliant child receives periodic steer-queue reminders without a hard abort or per-turn spam.
    let listener: ((event: unknown) => void) | undefined;
    const steer = vi.fn((_text: string) => undefined);
    const child: SubagentSession = {
      sessionId: "child-repeat-reminder",
      prompt: async () => {
        for (let turn = 1; turn <= 7; turn += 1) {
          listener?.({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "toolCall" }] },
          });
        }
        listener?.({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "final answer" }] },
        });
      },
      collect: () => ({ report: "final answer", toolCount: 7 }),
      subscribe(next) {
        listener = next;
        return () => undefined;
      },
      setStep(decide) {
        const next = listener!;
        listener = event => {
          next(event);
          decide((_type, text) => { steer(text); return "id"; });
        };
      },
      abort: vi.fn(),
      dispose: vi.fn(),
    };

    const progress: string[] = [];
    const result = await runSubagent(
      fakeCtx(),
      {
        agentType: "worker",
        prompt: "go",
        childDepth: 2,
        maxTurns: 2,
        onProgress(update) {
          progress.push(update.text);
        },
      },
      { spawn: async () => child, resume: async () => child },
    );

    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer).toHaveBeenNthCalledWith(1, expect.stringContaining("turn budget for this task"));
    expect(steer).toHaveBeenNthCalledWith(2, expect.stringContaining("updated phase report"));
    expect(progress).toContain("turn budget reached (2/2); asking subagent for a phase report");
    expect(progress).toContain("turn budget still exceeded (7/2); asking subagent for an updated phase report");
    expect(progress.join("\n")).not.toContain("turn budget still exceeded (3/2)");
    expect(result).toMatchObject({ sessionId: "child-repeat-reminder", state: "completed", report: "final answer" });
  });

  it("does not count errored or aborted assistant messages toward maxTurns", async () => {
    // Intent: transient provider/network failures must neither consume the child budget nor generate repeat steer reminders.
    let listener: ((event: unknown) => void) | undefined;
    const steer = vi.fn((_text: string) => undefined);
    const child: SubagentSession = {
      sessionId: "child-error-turns",
      prompt: async () => {
        listener?.({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "toolCall" }] },
        });
        for (let attempt = 0; attempt < 5; attempt += 1) {
          listener?.({
            type: "message_end",
            message: {
              role: "assistant",
              stopReason: "error",
              errorMessage: "network connection reset",
              content: [{ type: "toolCall" }],
            },
          });
        }
        listener?.({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "aborted",
            content: [{ type: "toolCall" }],
          },
        });
        listener?.({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "recovered" }],
          },
        });
      },
      collect: () => ({ report: "recovered", toolCount: 1 }),
      subscribe(next) {
        listener = next;
        return () => undefined;
      },
      setStep(decide) {
        const next = listener!;
        listener = event => {
          next(event);
          decide((_type, text) => { steer(text); return "id"; });
        };
      },
      abort: vi.fn(),
      dispose: vi.fn(),
    };

    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, maxTurns: 1 },
      { spawn: async () => child, resume: async () => child },
    );

    expect(steer).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ sessionId: "child-error-turns", state: "completed", report: "recovered" });
  });

  it("cleans up reservation, view, listeners, timers, and handle when setStep fails during init", async () => {
    // Intent: E1 init failures inside execute must release every installed resource and allow immediate resume.
    vi.useFakeTimers();
    const unsubscribe = vi.fn();
    const dispose = vi.fn();
    const abort = vi.fn();
    const view = {
      cwd: "/tmp/work",
      getMessages: () => [],
      getStreamingMessage: () => undefined,
      getActiveTools: () => [],
      getCompletedTools: () => [],
      getToolDefinition: () => undefined,
      subscribe: () => () => undefined,
    };
    const broken: SubagentSession = {
      sessionId: "child-init-setstep",
      prompt: vi.fn(async () => undefined),
      setStep: () => { throw new Error("setStep exploded"); },
      subscribe: () => unsubscribe,
      collect: () => ({ report: undefined, toolCount: 0 }),
      view,
      abort,
      dispose,
    };
    const resumed = handle("child-init-setstep", { entered: true, report: "resumed ok" });
    try {
      const first = await runSubagent(
        fakeCtx(),
        { agentType: "worker", prompt: "go", sessionId: "child-init-setstep", childDepth: 2, idleTimeoutMs: 25, onStarted: vi.fn() },
        { spawn: async () => broken, resume: async () => broken },
      );
      expect(first).toMatchObject({ sessionId: "child-init-setstep", state: "error", error: expect.stringContaining("setStep exploded") });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(getLiveSubagentView("child-init-setstep")).toBeUndefined();
      expect(jobRegistry.counts("parent", "parent")).toEqual({ direct: 0, total: 0 });
      expect(jobRegistry.busy("child-init-setstep")).toBeUndefined();

      await vi.advanceTimersByTimeAsync(100);
      expect(abort).not.toHaveBeenCalled();

      const second = await runSubagent(
        fakeCtx(),
        { agentType: "worker", prompt: "retry", sessionId: "child-init-setstep", childDepth: 2, onStarted: vi.fn() },
        { spawn: async () => resumed, resume: async () => resumed },
      );
      expect(second).toMatchObject({ sessionId: "child-init-setstep", state: "completed", report: "resumed ok" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cleans up when monitor subscription fails, when startJob rejects, and when onStarted throws after handoff", async () => {
    // Intent: E1 must clean up every pre-handoff failure and delegate post-handoff failures to the registered job.
    const disposeSubFail = vi.fn();
    const subFail: SubagentSession = {
      sessionId: "child-sub-fail",
      prompt: vi.fn(async () => undefined),
      subscribe: () => { throw new Error("subscribe failed"); },
      collect: () => ({ report: undefined, toolCount: 0 }),
      abort: vi.fn(),
      dispose: disposeSubFail,
    };
    const subRes = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", sessionId: "child-sub-fail", childDepth: 2, onStarted: vi.fn() },
      { spawn: async () => subFail, resume: async () => subFail },
    );
    expect(subRes).toMatchObject({ state: "error", error: expect.stringContaining("subscribe failed") });
    expect(disposeSubFail).toHaveBeenCalledTimes(1);
    expect(jobRegistry.counts("parent", "parent")).toEqual({ direct: 0, total: 0 });
    expect(jobRegistry.busy("child-sub-fail")).toBeUndefined();

    // Post-handoff onStarted throw: job already owns disposal -> dispose exactly once and job ends failed.
    const disposeOnStarted = vi.fn();
    let startedJob: SubagentJob | undefined;
    const onStartedFail: SubagentSession = {
      sessionId: "child-onstarted-fail",
      prompt: async (_text, onEntered) => { onEntered(); },
      collect: () => ({ report: undefined, toolCount: 0 }),
      abort: vi.fn(),
      dispose: disposeOnStarted,
    };
    const handoffRes = await runSubagent(
      fakeCtx(),
      {
        agentType: "worker",
        prompt: "go",
        childDepth: 2,
        onStarted: (job) => {
          startedJob = job;
          throw new Error("onStarted boom");
        },
      },
      { spawn: async () => onStartedFail, resume: async () => onStartedFail },
    );
    expect(handoffRes).toMatchObject({ state: "error", error: expect.stringContaining("onStarted boom") });
    expect(startedJob).toMatchObject({ state: "ended", outcome: "failed" });
    expect(disposeOnStarted).toHaveBeenCalledTimes(1);
    expect(jobRegistry.counts("parent", "parent")).toEqual({ direct: 0, total: 0 });

    // Pre-handoff startJob failure (e.g., reservation aborted before startJob): SteerQueue closed, handle disposed once, reservation released.
    const disposeStartFail = vi.fn();
    let seenJobId: string | undefined;
    const origAdd = jobRegistry.add.bind(jobRegistry);
    const addSpy = vi.spyOn(jobRegistry, "add").mockImplementationOnce((job) => {
      seenJobId = job.id;
      throw new Error("startJob rejected");
    });
    try {
      const startFailChild: SubagentSession = {
        sessionId: "child-startjob-fail",
        prompt: async (_text, onEntered) => { onEntered(); },
        collect: () => ({ report: undefined, toolCount: 0 }),
        abort: vi.fn(),
        dispose: disposeStartFail,
      };
      const startFailRes = await runSubagent(
        fakeCtx(),
        { agentType: "worker", prompt: "go", sessionId: "child-startjob-fail", childDepth: 2, onStarted: vi.fn() },
        { spawn: async () => startFailChild, resume: async () => startFailChild },
      );
      expect(startFailRes).toMatchObject({ state: "error", error: expect.stringContaining("startJob rejected") });
      expect(seenJobId).toBeDefined();
      expect(getSteerQueue(seenJobId!)).toBeUndefined();
      expect(disposeStartFail).toHaveBeenCalledTimes(1);
      expect(jobRegistry.counts("parent", "parent")).toEqual({ direct: 0, total: 0 });
      expect(jobRegistry.busy("child-startjob-fail")).toBeUndefined();
    } finally {
      addSpy.mockRestore();
      void origAdd;
    }

    // Pre-execute bind failure when handle already resolved: disposes handle once, releases reservation, allows immediate resume.
    const disposeBindFail = vi.fn();
    const wrongIdChild = handle("wrong-session-id", { report: "nope" });
    wrongIdChild.dispose = disposeBindFail;
    const bindFailRes = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", sessionId: "expected-session-id", childDepth: 2 },
      { spawn: async () => wrongIdChild, resume: async () => wrongIdChild },
    );
    expect(bindFailRes).toMatchObject({ state: "error", error: expect.stringContaining("ID changed") });
    expect(disposeBindFail).toHaveBeenCalledTimes(1);
    expect(jobRegistry.counts("parent", "parent")).toEqual({ direct: 0, total: 0 });
    expect(jobRegistry.busy("expected-session-id")).toBeUndefined();
    const resumedAfterBindFail = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "retry", sessionId: "expected-session-id", childDepth: 2 },
      { spawn: async () => handle("expected-session-id", { report: "ok" }), resume: async () => handle("expected-session-id", { report: "ok" }) },
    );
    expect(resumedAfterBindFail).toMatchObject({ state: "completed", report: "ok" });

    // Pre-execute bind failure when dispose() also rejects: returns unconfirmed error without rejecting.
    const badDisposeChild = handle("wrong-id-2", { report: "nope" });
    badDisposeChild.dispose = vi.fn(async () => { throw new Error("pre-execute dispose boom"); });
    const badDisposeRes = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", sessionId: "expected-session-2", childDepth: 2 },
      { spawn: async () => badDisposeChild, resume: async () => badDisposeChild },
    );
    expect(badDisposeRes).toMatchObject({
      state: "error",
      cleanup: "unconfirmed",
      error: expect.stringMatching(/ID changed.*Stop unconfirmed\. pre-execute dispose boom/s),
    });
  });

  it("handles missing switchAgent cleanly and stops job on unexpected switchAgent throw", async () => {
    // Intent: missing switchAgent rejects only that steer without mutating role; an unexpected throw from switchAgent is unconfirmed and stops the job.
    let release1!: () => void;
    let job1!: SubagentJob;
    const noSwitchChild: SubagentSession = {
      sessionId: "child-no-switch",
      prompt: async (_text, enter) => { enter(); await new Promise<void>(r => { release1 = r; }); },
      collect: () => ({ report: "kept original", toolCount: 0 }),
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const run1 = runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, onStarted: j => { job1 = j; } },
      { spawn: async () => noSwitchChild, resume: async () => noSwitchChild },
    );
    await vi.waitFor(() => expect(job1).toBeDefined());
    const steer1 = getSteerQueue(job1.id)!.enqueue("switch me", "other");
    release1();
    expect(await steer1).toMatchObject({ delivered: false, reason: "failed", error: expect.stringContaining("Agent switching unavailable") });
    expect(await run1).toMatchObject({ state: "completed", report: "kept original" });

    let release2!: () => void;
    let job2!: SubagentJob;
    const throwingSwitchChild: SubagentSession = {
      sessionId: "child-throw-switch",
      prompt: async (_text, enter) => { enter(); await new Promise<void>(r => { release2 = r; }); },
      switchAgent: async () => { throw new Error("unexpected switch throw"); },
      collect: () => ({ report: "should fail", toolCount: 0 }),
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const run2 = runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, onStarted: j => { job2 = j; } },
      { spawn: async () => throwingSwitchChild, resume: async () => throwingSwitchChild },
    );
    await vi.waitFor(() => expect(job2).toBeDefined());
    const steer2 = getSteerQueue(job2.id)!.enqueue("switch me", "other");
    release2();
    expect(await steer2).toMatchObject({ delivered: false, reason: "failed", error: expect.stringContaining("unexpected switch throw") });
    expect(await run2).toMatchObject({ state: "error", error: expect.stringContaining("unexpected switch throw") });
  });

  it("waits in runner waitForWork until unfinished descendants finish before completing", async () => {
    // Intent: when prompt returns while a child still owns an unfinished descendant, runner enters waiting state and finishes once the descendant ends.
    let job!: SubagentJob;
    const child: SubagentSession = {
      sessionId: "child-wait-for-work",
      prompt: async (_text, enter) => {
        enter();
        const leaf: ShellJob = {
          id: "jb_wait_leaf", kind: "shell", ownerSessionId: "child-wait-for-work", rootSessionId: "parent",
          startedAt: Date.now(), summary: "leaf", state: "running", command: "sleep 1", workdir: "/tmp",
          pid: 111, outputPath: "/tmp/l.log", deadlineAt: Date.now() + 60_000,
        };
        startJob(leaf, { stop: async () => "stopped" });
      },
      collect: () => ({ report: "done after wait", toolCount: 0 }),
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const run = runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, onStarted: j => { job = j; } },
      { spawn: async () => child, resume: async () => child },
    );
    await vi.waitFor(() => expect(jobRegistry.isWaiting("child-wait-for-work")).toBe(true));
    jobRegistry.markEnded("jb_wait_leaf", "completed");
    expect(await run).toMatchObject({ state: "completed", report: "done after wait" });
    expect(job.outcome).toBe("completed");
    expect(jobRegistry.isWaiting("child-wait-for-work")).toBe(false);
  });

  it("sanitizes and truncates the fallback prompt first line via shortJobLabel", async () => {
    // Intent: runner.ts:152 fallback summary must apply shortJobLabel when title is empty/absent.
    let startedJob: SubagentJob | undefined;
    const prompt = `\x1b[31m${"🔧".repeat(85)}\x1b[0m\x07\nSecond line`;
    const child = handle("child-fallback-label", { entered: true, report: "ok" });
    await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt, childDepth: 2, onStarted: (job) => { startedJob = job; } },
      { spawn: async () => child, resume: async () => child },
    );
    expect(startedJob?.summary).toBe("🔧".repeat(79) + "…");
  });

  it("preserves nested synchronous timeout, cleanup errors, and partial reports without emitting a job receipt", async () => {
    // Intent: E2 nested synchronous calls write timed_out on confirmed timeout, failed when cleanup is unconfirmed, and keep trigger + cleanup error + partial report.
    vi.useFakeTimers();
    const sendMessage = vi.fn();
    attachSession("parent", { sendMessage } as unknown as ExtensionAPI, "tui");
    try {
      // 1) Confirmed nested timeout -> state="timed_out" + partial report, no job receipt.
      let listener1: ((event: unknown) => void) | undefined;
      let reject1!: (error: Error) => void;
      const child1: SubagentSession = {
        sessionId: "nested-timeout-ok",
        prompt: async () => {
          listener1?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial progress" }] } });
          await new Promise<void>((_resolve, reject) => { reject1 = reject; });
        },
        subscribe: next => { listener1 = next; return () => undefined; },
        collect: () => ({ report: undefined, toolCount: 0 }),
        abort: vi.fn(() => reject1(new Error("aborted"))),
        dispose: vi.fn(),
      };
      const p1 = runSubagent(fakeCtx(), { agentType: "worker", prompt: "nested task", childDepth: 2, idleTimeoutMs: 40 },
        { spawn: async () => child1, resume: async () => child1 });
      await vi.advanceTimersByTimeAsync(50);
      const r1 = await p1;
      expect(r1.state).toBe("error");
      expect(r1.block).toContain('state="timed_out"');
      expect(r1.block).toContain("idle timeout after 40ms");
      expect(r1.block).toContain("<partial_result>\npartial progress\n</partial_result>");
      expect(sendMessage).not.toHaveBeenCalled();

      // 2) Unconfirmed nested timeout (abort rejects) -> state="failed", retains timeout + cleanup error + partial report.
      let listener2: ((event: unknown) => void) | undefined;
      let reject2!: (error: Error) => void;
      const child2: SubagentSession = {
        sessionId: "nested-timeout-bad-abort",
        prompt: async () => {
          listener2?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial before bad abort" }] } });
          await new Promise<void>((_resolve, reject) => { reject2 = reject; });
        },
        subscribe: next => { listener2 = next; return () => undefined; },
        collect: () => ({ report: undefined, toolCount: 0 }),
        abort: vi.fn(async () => { reject2(new Error("aborted")); throw new Error("abort transport failed"); }),
        dispose: vi.fn(),
      };
      const p2 = runSubagent(fakeCtx(), { agentType: "worker", prompt: "nested task", childDepth: 2, idleTimeoutMs: 40 },
        { spawn: async () => child2, resume: async () => child2 });
      await vi.advanceTimersByTimeAsync(50);
      const r2 = await p2;
      expect(r2.state).toBe("error");
      expect(r2.block).toContain('state="failed"');
      expect(r2.block).not.toContain('state="timed_out"');
      expect(r2.block).toContain("idle timeout after 40ms");
      expect(r2.block).toContain("abort transport failed");
      expect(r2.block).toContain("<partial_result>\npartial before bad abort\n</partial_result>");
      expect(sendMessage).not.toHaveBeenCalled();

      // 3) Unconfirmed nested cancellation (abort rejects) -> state="failed", retains cancel trigger + cleanup error + partial report.
      const controller = new AbortController();
      let listener3: ((event: unknown) => void) | undefined;
      let reject3!: (error: Error) => void;
      const child3: SubagentSession = {
        sessionId: "nested-cancel-bad-abort",
        prompt: async () => {
          listener3?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial before cancel" }] } });
          await new Promise<void>((_resolve, reject) => { reject3 = reject; });
        },
        subscribe: next => { listener3 = next; return () => undefined; },
        collect: () => ({ report: undefined, toolCount: 0 }),
        abort: vi.fn(async () => { reject3(new Error("cancelled")); throw new Error("cancel abort failed"); }),
        dispose: vi.fn(),
      };
      const p3 = runSubagent(fakeCtx(), { agentType: "worker", prompt: "nested task", childDepth: 2, signal: controller.signal },
        { spawn: async () => child3, resume: async () => child3 });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      const r3 = await p3;
      expect(r3.state).toBe("error");
      expect(r3.block).toContain('state="failed"');
      expect(r3.block).toContain("Task cancelled for session se_nested-cancel-bad-abort.");
      expect(r3.block).toContain("cancel abort failed");
      expect(r3.block).toContain("<partial_result>\npartial before cancel\n</partial_result>");
      expect(sendMessage).not.toHaveBeenCalled();

      // 4) Unconfirmed nested timeout via dispose() failure + execution error with child stopOwnedJobs failure.
      let reject4!: (error: Error) => void;
      const child4: SubagentSession = {
        sessionId: "nested-timeout-bad-dispose",
        prompt: () => new Promise<void>((_resolve, reject) => { reject4 = reject; }),
        collect: () => ({ report: undefined, toolCount: 0 }),
        abort: vi.fn(() => reject4(new Error("aborted"))),
        dispose: vi.fn(async () => { throw new Error("dispose exploded"); }),
      };
      const p4 = runSubagent(fakeCtx(), { agentType: "worker", prompt: "nested task", childDepth: 2, idleTimeoutMs: 40 },
        { spawn: async () => child4, resume: async () => child4 });
      await vi.advanceTimersByTimeAsync(50);
      const r4 = await p4;
      expect(r4.state).toBe("error");
      expect(r4.block).toContain('state="failed"');
      expect(r4.block).toContain("idle timeout after 40ms");
      expect(r4.block).toContain("Stop unconfirmed. dispose exploded");
      expect(sendMessage).not.toHaveBeenCalled();

      // 5) Nested execution failure + descendant stopOwnedJobs cleanup failure retains both errors.
      const child5: SubagentSession = {
        sessionId: "nested-exec-and-child-cleanup-fail",
        prompt: async () => {
          const leaf: ShellJob = {
            id: "jb_nested_leaf_fail", kind: "shell", ownerSessionId: "nested-exec-and-child-cleanup-fail",
            rootSessionId: "parent", startedAt: Date.now(), summary: "leaf", state: "running",
            command: "sleep 10", workdir: "/tmp", pid: 9999, outputPath: "/tmp/leaf.log", deadlineAt: Date.now() + 60_000,
          };
          startJob(leaf, { stop: async () => { throw new Error("leaf kill failed"); } });
          throw new Error("primary execution boom");
        },
        collect: () => ({ report: undefined, toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      };
      const r5 = await runSubagent(fakeCtx(), { agentType: "worker", prompt: "nested task", childDepth: 2 },
        { spawn: async () => child5, resume: async () => child5 });
      expect(r5.state).toBe("error");
      expect(r5.block).toContain('state="failed"');
      expect(r5.block).toContain("primary execution boom");
      expect(r5.block).toContain("leaf kill failed");
      expect(sendMessage).not.toHaveBeenCalled();

      // 6) Nested timeout + descendant stopOwnedJobs failure inside cancelLocal retains both timeout and child stop error.
      let reject6!: (error: Error) => void;
      const child6: SubagentSession = {
        sessionId: "nested-timeout-child-stop-fail",
        prompt: async () => {
          const leaf: ShellJob = {
            id: "jb_nested_timeout_leaf_fail", kind: "shell", ownerSessionId: "nested-timeout-child-stop-fail",
            rootSessionId: "parent", startedAt: Date.now(), summary: "leaf", state: "running",
            command: "sleep 10", workdir: "/tmp", pid: 9998, outputPath: "/tmp/leaf6.log", deadlineAt: Date.now() + 60_000,
          };
          startJob(leaf, { stop: async () => { throw new Error("nested child stop failed"); } });
          await new Promise<void>((_resolve, reject) => { reject6 = reject; });
        },
        collect: () => ({ report: undefined, toolCount: 0 }),
        abort: vi.fn(() => reject6(new Error("aborted"))),
        dispose: vi.fn(),
      };
      const p6 = runSubagent(fakeCtx(), { agentType: "worker", prompt: "nested task", childDepth: 2, idleTimeoutMs: 40 },
        { spawn: async () => child6, resume: async () => child6 });
      await vi.advanceTimersByTimeAsync(50);
      const r6 = await p6;
      expect(r6.state).toBe("error");
      expect(r6.block).toContain('state="failed"');
      expect(r6.block).toContain("idle timeout after 40ms");
      expect(r6.block).toContain("nested child stop failed");
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      detachSession("parent");
      vi.useRealTimers();
    }
  });

  it("implements nextReminderAt soft budget: plain text does not consume due reminder, first vs repeated uses actual append success", async () => {
    // Intent: E3 budget=1, turn 1 plain text does not consume due reminder; turn 2 tool gets FIRST reminder (not repeated) and schedules next at turn 7 (2+5); plain text at turn 7 defers repeated reminder to turn 8 and schedules next at turn 13.
    let listener: ((event: unknown) => void) | undefined;
    const reminders: Array<{ turn: number; text: string; action: unknown }> = [];
    const progress: string[] = [];
    let currentTurn = 0;
    const child: SubagentSession = {
      sessionId: "child-next-reminder-at",
      prompt: async () => {
        // Turn 1: plain text at budget=1 -> must not remind or consume nextReminderAt
        currentTurn = 1;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "waiting text" }] } });
        // Turn 2: tool call -> FIRST reminder (2/1), nextReminderAt becomes 2+5=7
        currentTurn = 2;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
        // Turns 3..6: tool calls -> no reminders
        for (let t = 3; t <= 6; t++) {
          currentTurn = t;
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
        }
        // Turn 7: plain text at nextReminderAt=7 -> must not remind or consume nextReminderAt
        currentTurn = 7;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "interim text" }] } });
        // Turn 8: tool call -> REPEATED reminder (8/1), nextReminderAt becomes 8+5=13
        currentTurn = 8;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
        // Turns 9..12: tool calls -> no reminders (proves no catch-up at 12)
        for (let t = 9; t <= 12; t++) {
          currentTurn = t;
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
        }
        // Turn 13: tool call -> REPEATED reminder (13/1)
        currentTurn = 13;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
        // Turn 14: final text
        currentTurn = 14;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
      },
      collect: () => ({ report: "done", toolCount: 11 }),
      subscribe(next) { listener = next; return () => undefined; },
      setStep(decide) {
        const next = listener!;
        listener = event => {
          next(event);
          let appended = "";
          const action = decide((_type, content) => { appended = content; return "id"; });
          if (appended) reminders.push({ turn: currentTurn, text: appended, action });
          else if (action === "continue") reminders.push({ turn: currentTurn, text: "<unexpected continue>", action });
        };
      },
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, maxTurns: 1, onProgress: u => { if (u.kind === "status") progress.push(u.text); } },
      { spawn: async () => child, resume: async () => child },
    );
    expect(result).toMatchObject({ state: "completed", report: "done" });
    expect(reminders.map(r => r.turn)).toEqual([2, 8, 13]);
    expect(reminders[0].text).not.toContain("repeated reminder");
    expect(reminders[1].text).toContain("repeated reminder");
    expect(reminders[1].text).toContain("7 successful assistant turns past the budget (8/1)");
    expect(reminders[2].text).toContain("repeated reminder");
    expect(reminders[2].text).toContain("12 successful assistant turns past the budget (13/1)");
    expect(progress).toContain("turn budget reached (2/1); asking subagent for a phase report");
    expect(progress).toContain("turn budget still exceeded (8/1); asking subagent for an updated phase report");
    expect(progress).toContain("turn budget still exceeded (13/1); asking subagent for an updated phase report");
  });

  it("emits no false progress and retries as first reminder when reminder append fails", async () => {
    // Intent: E3 failed reminder append must not report progress, return continue, or mark the first reminder as sent.
    let listener: ((event: unknown) => void) | undefined;
    const progress: string[] = [];
    const attempts: Array<{ turn: number; text: string; action: unknown }> = [];
    let currentTurn = 0;
    const child: SubagentSession = {
      sessionId: "child-reminder-append-fail",
      prompt: async () => {
        for (let t = 1; t <= 3; t++) {
          currentTurn = t;
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
        }
        currentTurn = 4;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
      },
      collect: () => ({ report: "done", toolCount: 3 }),
      subscribe(next) { listener = next; return () => undefined; },
      setStep(decide) {
        const next = listener!;
        listener = event => {
          next(event);
          let seenText = "";
          const action = decide((_type, content) => {
            seenText = content;
            if (currentTurn === 1) throw new Error("disk full");
            if (currentTurn === 2) return "";
            return "id-3";
          });
          if (seenText) attempts.push({ turn: currentTurn, text: seenText, action });
        };
      },
      abort: vi.fn(),
      dispose: vi.fn(),
    };
    const result = await runSubagent(
      fakeCtx(),
      { agentType: "worker", prompt: "go", childDepth: 2, maxTurns: 1, onProgress: u => { if (u.kind === "status") progress.push(u.text); } },
      { spawn: async () => child, resume: async () => child },
    );
    expect(result).toMatchObject({ state: "completed", report: "done" });
    expect(attempts.map(a => [a.turn, a.action])).toEqual([[1, undefined], [2, undefined], [3, "continue"]]);
    expect(attempts[2].text).not.toContain("repeated reminder");
    expect(progress.filter(line => line.includes("turn budget"))).toEqual([
      "turn budget reached (3/1); asking subagent for a phase report",
    ]);
  });
});

describe("collectFromMessages", () => {
  it("returns the last assistant text and counts Pi toolCall blocks", () => {
    // Intent: report = last assistant text; toolCount must match Pi's real assistant block type (`toolCall`).
    const messages = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "first" }, { type: "toolCall" }] },
      { role: "assistant", content: [{ type: "text", text: "final answer" }] },
    ];
    expect(collectFromMessages(messages)).toEqual({ report: "final answer", toolCount: 1 });
  });

  it("keeps backward compatibility with legacy tool-use block aliases", () => {
    const messages = [{ role: "assistant", content: [{ type: "tool_use" }, { type: "tool_call" }] }];
    expect(collectFromMessages(messages)).toEqual({ report: undefined, toolCount: 2 });
  });
});

describe("formatRunResult", () => {
  it("wraps a completed report and includes the session id for resume", () => {
    // Intent: assert the current subagent result envelope and its resumable session reference.
    const xml = formatRunResult({ sessionId: "s1", state: "completed", report: "done" });
    expect(xml).toContain('session_id="se_s1"');
    expect(xml).toContain("state=\"completed\"");
    expect(xml).toContain("<result>\ndone\n</result>\n</subagent_result>");
  });

  it("renders a placeholder when the completed child produced no textual report", () => {
    // Intent: callers need a stable result envelope even when the child ended silently.
    const xml = formatRunResult({ sessionId: "s1-empty", state: "completed" });
    expect(xml).toContain("(no textual report produced)");
  });

  it("emits an error envelope with the session id for failures", () => {
    // Intent: failed runs must use the current failed-state envelope and keep the child resumable.
    const xml = formatRunResult({ sessionId: "s2", state: "error", error: "boom" });
    expect(xml).toContain('session_id="se_s2"');
    expect(xml).toContain('state="failed"');
    expect(xml).toContain("<error>\nboom\n</error>");
  });

  it("reports only live detached processes in this child subtree that started during the job", () => {
    // Intent: receipts include active work attributable to this delegation, not unrelated or pre-existing processes.
    const job: SubagentJob = {
      id: "receipt-job",
      kind: "subagent",
      ownerSessionId: "parent",
      rootSessionId: "parent",
      startedAt: 100,
      summary: "receipt task",
      state: "ended",
      outcome: "completed",
      sessionId: "receipt-child",
      agentType: "worker",
      turns: 1,
      toolCount: 0,
    };
    const previous = jobRegistry.ownership("receipt-child");
    jobRegistry.add(job);
    jobRegistry.add({
      id: "receipt-grandchild-job",
      kind: "subagent",
      ownerSessionId: "receipt-child",
      rootSessionId: "parent",
      startedAt: 101,
      summary: "nested task",
      state: "ended",
      outcome: "completed",
      sessionId: "receipt-grandchild",
      agentType: "worker",
      turns: 1,
      toolCount: 0,
    });

    const addProcess = (id: string, ownerSessionId: string, startedAt: number) => jobRegistry.addDetached({
      id,
      ownerSessionId,
      rootSessionId: "parent",
      command: `${id}-command`,
      workdir: "/tmp/work",
      pid: startedAt,
      outputPath: `/tmp/${id}.log`,
      startedAt,
    }, id === "preexisting-child" ? previous : undefined);
    addProcess("preexisting-child", "receipt-child", 101);
    addProcess("live-child", "receipt-child", 101);
    addProcess("live-grandchild", "receipt-grandchild", 102);
    addProcess("unrelated-sibling", "other-child", 103);
    addProcess("already-finished", "receipt-grandchild", 104);
    jobRegistry.removeDetached("already-finished");

    const xml = formatRunResult(
      { sessionId: "receipt-child", state: "completed", report: "done" },
      "receipt task",
      job,
      ["first delivered steer", "second delivered steer"],
    );

    const detached = xml.match(/<detached>\n([\s\S]*?)\n<\/detached>/)?.[1];
    expect(detached).toBe([
      "- live-child PID 101: `live-child-command`. Output: /tmp/live-child.log",
      "- live-grandchild PID 102: `live-grandchild-command`. Output: /tmp/live-grandchild.log",
    ].join("\n"));
    for (const id of ["preexisting-child", "live-child", "live-grandchild", "unrelated-sibling"]) jobRegistry.removeDetached(id);
    expect(detached).not.toContain("preexisting-child");
    expect(detached).not.toContain("unrelated-sibling");
    expect(detached).not.toContain("already-finished");
    expect(xml.indexOf("first delivered steer")).toBeLessThan(xml.indexOf("second delivered steer"));
  });

  it("includes a bounded partial report in a failed task envelope", () => {
    // Intent: the parent needs useful interrupted output without allowing an unbounded failed
    // generation to consume its context; the full transcript remains resumable by session id.
    const xml = formatRunResult({
      sessionId: "s-partial",
      state: "error",
      error: "provider failed",
      partialReport: `useful prefix\n${"x".repeat(9_000)}\nshould be omitted`,
    });
    expect(xml).toContain("<error>\nprovider failed\n</error>");
    expect(xml).toContain("<partial_result>\nuseful prefix");
    expect(xml).toContain("... [partial report truncated at 4000 characters]");
    expect(xml).not.toContain("should be omitted");
    const partialBody = xml.match(/<partial_result>\n([\s\S]*?)\n<\/partial_result>/)?.[1] ?? "";
    expect(partialBody.length).toBeLessThanOrEqual(4_000);
    expect(partialBody.endsWith("... [partial report truncated at 4000 characters]")).toBe(true);
  });

  it("escapes task attributes and closing-tag payloads in reports and errors", () => {
    // Intent: child-controlled text and persisted session ids must never break out of the task XML
    // envelope, even when they contain a complete closing tag followed by injected markup.
    const completed = formatRunResult({
      sessionId: 's"><injected id="attr"',
      state: "completed",
      report: '\u001b[31mdone "quoted" \'single\'</result></task><injected>report\u0000',
    });
    expect(completed).toContain('session_id="se_s&quot;&gt;&lt;injected id=&quot;attr&quot;"');
    expect(completed).toContain('done "quoted" \'single\'&lt;/result&gt;&lt;/task&gt;&lt;injected&gt;report');
    expect(completed.split("<result>\n")[1]).not.toMatch(/&quot;|&apos;/);
    expect(completed).not.toMatch(/[\x00\x1b]/);
    expect((completed.match(/<\/result>/g) ?? [])).toHaveLength(1);
    expect((completed.match(/<\/task>/g) ?? [])).toHaveLength(1);

    const failed = formatRunResult({
      sessionId: "s-error",
      state: "error",
      error: "boom</error></task><injected>error",
      partialReport: "draft</partial_result></task><injected>partial",
    });
    expect(failed).toContain("boom&lt;/error&gt;&lt;/task&gt;&lt;injected&gt;error");
    expect(failed).toContain("draft&lt;/partial_result&gt;&lt;/task&gt;&lt;injected&gt;partial");
    expect((failed.match(/<\/error>/g) ?? [])).toHaveLength(1);
    expect((failed.match(/<\/partial_result>/g) ?? [])).toHaveLength(1);
  });
});

describe("subagentSessionDir", () => {
  it("uses a hashed cwd-derived directory name to avoid lexical path collisions", async () => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      expect(subagentSessionDir("/a-b/c")).not.toBe(subagentSessionDir("/a/b-c"));
      expect(subagentSessionDir("/tmp/foo:bar")).not.toBe(subagentSessionDir("/tmp/foo/bar"));
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });
});
