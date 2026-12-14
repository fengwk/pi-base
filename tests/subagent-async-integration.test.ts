import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startDetachedShell, stopDetached } from "../src/jobs/shell-jobs.js";
import { stopJobs } from "../src/jobs/control.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { adaptChild } from "../src/subagent/adapter.js";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { detachSession } from "../src/jobs/delivery.js";
import { observePiSessions } from "../src/pi-session.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { jobRegistry, type SubagentJob } from "../src/jobs/registry.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { registerSubagentTaskTool } from "../src/subagent/task-tool.js";
import { getLiveSubagentView, runSubagent, type SubagentSessionFactory } from "../src/subagent/runner.js";
import { cleanups, customEntries, draft, gate, setup } from "./support/offline-session.js";

observePiSessions();

function context(session: AgentSession): ExtensionContext {
  return {
    cwd: "/offline",
    mode: "tui",
    sessionManager: session.sessionManager,
    isIdle: () => session.isIdle,
  } as unknown as ExtensionContext;
}

function recordDispatch(owner: AgentSession, job: SubagentJob): void {
  // Receipt delivery validates that a matching task tool-result start record is on the branch.
  owner.sessionManager.appendMessage({
    role: "toolResult", toolCallId: `dispatch-${job.id}`, toolName: "task", isError: false,
    content: [{ type: "text", text: "dispatched" }], timestamp: Date.now(),
    details: { job: { id: job.id, kind: job.kind, summary: job.summary, sessionId: job.sessionId, agentType: job.agentType } },
  } as never);
}

function factory(
  session: AgentSession,
  agentType: string,
  onSwitchAgent?: (agentType: string) => void,
): SubagentSessionFactory {
  return {
    spawn: async () => adaptChild(session, "/offline", agentType, async () => undefined, async type => {
      onSwitchAgent?.(type);
      return async () => onSwitchAgent?.(agentType);
    }),
    resume: async () => { throw new Error("resume is not used by this test"); },
  };
}

function registerDelivery(pi: Parameters<typeof registerJobSupport>[0]): void {
  registerJobSupport(pi);
  pi.on("session_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    cleanups.unshift(() => {
      detachSession(sessionId);
      jobRegistry.removeForRoot(sessionId);
    });
  });
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  let value: T | undefined;
  await expect.poll(() => {
    value = read();
    return value !== undefined;
  }).toBe(true);
  return value!;
}

describe("offline real-session async subagent integration", () => {
  it.each(["withdraw", "duplicate", "write failure", "switch", "budget"])("commits after tool results: %s", async mode => {
    // Intent: the real file and next request must agree even when a later extension stalls the boundary.
    const reached = gate(), release = gate();
    cleanups.push(release.open);
    const parent = await setup([]);
    let role = "WORKER-ROLE";
    const child = await setup([{ toolCall: "noop" }, { text: "finished" }], pi => {
      registerDelivery(pi);
      pi.on("before_agent_start", event => { event.systemPromptOptions.customPrompt = role; });
      pi.on("turn_end", async event => { if (!event.turnIndex) { reached.open(); await release.wait; } });
    }, "print", { persistedSession: true });
    let job!: SubagentJob;
    const run = runSubagent(context(parent.session), {
      prompt: "task", childDepth: 1, agentType: "worker", maxTurns: 1, onStarted: j => { job = j; },
    }, factory(child.session, "worker", () => { role = "NEW-ROLE"; }));
    await reached.wait;
    const sm = child.session.sessionManager;
    const controller = new AbortController();
    const queue = getSteerQueue(job.id)!;
    if (mode === "write failure") vi.spyOn(sm, "appendCustomMessageEntry").mockImplementationOnce(() => { throw Error("disk full"); });
    const refresh = vi.fn();
    const unsubscribe = getLiveSubagentView(job.sessionId)!.subscribeRefresh!(refresh);
    const inputs = Array.from({ length: mode === "duplicate" ? 2 : mode === "budget" ? 0 : 1 }, () =>
      queue.enqueue("UNIQUE-INPUT", mode === "switch" ? "other" : undefined, undefined, controller.signal));
    if (mode === "withdraw") controller.abort();
    release.open();
    const result = await run;
    unsubscribe();
    expect(refresh).toHaveBeenCalledTimes(mode === "write failure" ? 0 : 1);
    const count = mode === "duplicate" ? 2 : mode === "switch" ? 1 : 0;
    expect((await Promise.all(inputs)).filter(i => i.delivered)).toHaveLength(count);
    const history = SessionManager.open(sm.getSessionFile()!).getBranch();
    expect(JSON.stringify(history).split("UNIQUE-INPUT")).toHaveLength(count + 1);
    expect(result.block!.split("<steer>")).toHaveLength(count + 1);
    if (mode === "write failure") return expect(result.state).toBe("error");
    expect(child.requests).toHaveLength(2);
    const request = JSON.stringify(child.requests[1]);
    expect(request.split("UNIQUE-INPUT")).toHaveLength(count + 1);
    expect(request.includes("delegated task turn budget")).toBe(!count);
    if (count) expect(request.indexOf("noop ok")).toBeLessThan(request.indexOf("UNIQUE-INPUT"));
    if (mode === "switch") {
      expect(request.indexOf("NEW-ROLE")).toBeGreaterThan(0);
      expect(request.indexOf("NEW-ROLE")).toBeLessThan(request.indexOf("UNIQUE-INPUT"));
    }
  });

  it("continues through multiple tool steps after switching roles", async () => {
    // Intent: Pi snapshots prepareRequest once per loop. Only the first request can consume the steer.
    const parent = await setup([]);
    const first = gate();
    cleanups.push(first.open);
    const child = await setup([{ text: "old", wait: first.wait }, { toolCall: "noop" }, { toolCall: "noop" }, { text: "final" }], registerDelivery, "print");
    let started: SubagentJob | undefined;
    const run = runSubagent(context(parent.session), {
      agentType: "worker", prompt: "initial", childDepth: 2, onStarted: job => { started = job; },
    }, factory(child.session, "worker"));
    const job = await waitFor(() => started);
    const delivered = getSteerQueue(job.id)!.enqueue("SWITCH-ONCE", "other");
    first.open();
    expect((await delivered).delivered).toBe(true);
    expect(await run).toMatchObject({ state: "completed", report: "final" });
    expect(child.requests.map(request => JSON.stringify(request).split("SWITCH-ONCE").length - 1)).toEqual([0, 1, 1, 1]);
    expect(customEntries(child.session, "pi-base-job-steer")).toHaveLength(1);
  });

  it("restarts a soft budget from the last committed input and preserves an explicit steer update", async () => {
    // Intent: the first steer updates the budget from 1 to 2, a following steer without maxTurns keeps 2,
    // and two new turns run before issuing a reminder.
    const reached = gate(), release = gate();
    cleanups.push(release.open);
    const parent = await setup([]);
    const child = await setup([{ toolCall: "noop" }, { toolCall: "noop" }, { toolCall: "noop" }, { text: "report" }], pi => {
      registerDelivery(pi);
      pi.on("turn_end", async event => { if (!event.turnIndex) { reached.open(); await release.wait; } });
    }, "print", { persistedSession: true });
    let job!: SubagentJob;
    const run = runSubagent(context(parent.session), { agentType: "worker", prompt: "start", childDepth: 1, maxTurns: 1, onStarted: j => { job = j; } }, factory(child.session, "worker"));
    await reached.wait;
    const queue = getSteerQueue(job.id)!;
    const pending = [queue.enqueue("one", undefined, 2), queue.enqueue("two", undefined)];
    release.open();
    const result = await run;
    expect((await Promise.all(pending)).every(reply => reply.delivered)).toBe(true);
    expect(child.requests.map(r => JSON.stringify(r).includes("delegated task turn budget"))).toEqual([false, false, false, true]);
    expect(result.block!.split("<steer>")).toHaveLength(3);
    expect(result.block).not.toContain("turn budget");
  });

  it.each(["stop", "refresh error"])("retains a committed steer on immediate %s", async mode => {
    // Intent: after append, neither abort nor failed context refresh can revoke or repeat a delivered entry.
    const first = gate();
    cleanups.push(first.open);
    const parent = await setup([]);
    const child = await setup([{ text: "before", wait: first.wait }, { block: true }], registerDelivery, "print", { persistedSession: true });
    let started: SubagentJob | undefined;
    const run = runSubagent(context(parent.session), { agentType: "worker", prompt: "start", childDepth: 1, onStarted: j => { started = j; } }, factory(child.session, "worker"));
    const job = await waitFor(() => started);
    cleanups.push(async () => { await stopJobs([job.id], "model"); });
    if (mode === "refresh error") vi.spyOn(child.session, "refreshContext").mockImplementationOnce(() => { throw Error("refresh failed"); });
    const input = getSteerQueue(job.id)!.enqueue("COMMITTED", undefined);
    first.open();
    expect((await input).delivered).toBe(true);
    if (mode === "stop") await stopJobs([job.id], "model");
    const outcome = await run;
    expect(outcome.state).toBe(mode === "stop" ? "cancelled" : "error");
    expect(outcome.block!.split("COMMITTED")).toHaveLength(2);
    expect(JSON.stringify(SessionManager.open(child.session.sessionManager.getSessionFile()!).getBranch()).split("COMMITTED")).toHaveLength(2);
  });

  it("does not start on a historical user entry or a handled prompt", async () => {
    // Intent: trigger the production adapter against a previously persisted conversation, without adding a user entry.
    const parent = await setup([]);
    const child = await setup([{ text: "old report" }], pi => {
      registerDelivery(pi);
      pi.on("input", event => event.text === "handled" ? { action: "handled" } : undefined);
    }, "print", { persistedSession: true });
    await child.session.prompt("old task");
    const started = vi.fn();
    const result = await runSubagent(context(parent.session), { prompt: "handled", childDepth: 1, agentType: "worker", onStarted: started }, factory(child.session, "worker"));
    expect(result.state).toBe("error");
    expect(result.block).not.toContain("old report");
    expect(started).not.toHaveBeenCalled();
    expect(child.requests).toHaveLength(1);
  });

  it("rejects a forced old-role continuation", async () => {
    // Intent: another extension cannot use an old Run to service a pending switch.
    const release = gate();
    cleanups.push(release.open);
    const parent = await setup([]);
    const child = await setup([{ text: "before", wait: release.wait }], pi => {
      registerDelivery(pi);
      let once = true;
      pi.on("agent_before_settle", () => { if (once) { once = false; return { entries: [draft("other", "forced")], continue: true }; } });
    }, "print", { persistedSession: true });
    let started: SubagentJob | undefined;
    const run = runSubagent(context(parent.session), { prompt: "start", childDepth: 1, agentType: "worker", onStarted: j => { started = j; } }, factory(child.session, "worker"));
    const job = await waitFor(() => started);
    const reply = getSteerQueue(job.id)!.enqueue("NO-OLD-RUN", "other");
    release.open();
    expect(await run).toMatchObject({ state: "error", error: expect.stringContaining("old role") });
    expect((await reply).delivered).toBe(false);
    expect(child.requests).toHaveLength(1);
    expect(JSON.stringify(child.session.sessionManager.getBranch())).not.toContain("NO-OLD-RUN");
  });

  it("rolls back a withdrawn role at first request", async () => {
    // Intent: neither a placeholder nor a withdrawn steer may reach disk or the provider.
    const first = gate(), reached = gate(), release = gate();
    cleanups.push(first.open, release.open);
    let role = "worker";
    const parent = await setup([]);
    const child = await setup([{ text: "original", wait: first.wait }], pi => {
      registerDelivery(pi);
      pi.on("turn_start", async () => { if (role === "other") { reached.open(); await release.wait; } });
    }, "print", { persistedSession: true });
    let job: SubagentJob | undefined;
    const run = runSubagent(context(parent.session), { prompt: "start", childDepth: 1, agentType: "worker", onStarted: j => { job = j; } },
      factory(child.session, role, type => { role = type; }));
    const current = await waitFor(() => job);
    const controller = new AbortController();
    const reply = getSteerQueue(current.id)!.enqueue("SECRET-INPUT", "other", 1, controller.signal);
    first.open();
    await reached.wait;
    controller.abort();
    try { expect((await reply).delivered).toBe(false); } finally { release.open(); }
    const outcome = await run;
    expect(outcome.block).not.toContain("SECRET-INPUT");
    expect(outcome).toMatchObject({ state: "completed", report: "original" });
    expect(child.requests).toHaveLength(1);
    expect(role).toBe("worker");
    const entries = SessionManager.open(child.session.sessionManager.getSessionFile()!).getBranch();
    expect(entries.filter(e => e.type === "custom_message")).toEqual([]);
    expect(JSON.stringify(entries)).not.toContain("SECRET-INPUT");
  });

  it("dispatches before the child finishes, then completes the same job", async () => {
    // Intent: the real child prompt can remain in flight while dispatch is acknowledged and its job is observable as running.
    const release = gate();
    const parent = await setup([], registerDelivery, "tui");
    const child = await setup([{ text: "child finished", wait: release.wait }], registerDelivery, "print");
    let started: SubagentJob | undefined;
    const run = runSubagent(context(parent.session), {
      agentType: "worker", prompt: "do the gated work", childDepth: 1,
      onStarted: (job) => { started = job; recordDispatch(parent.session, job); },
    }, factory(child.session, "worker"));

    const job = await waitFor(() => started);
    await expect.poll(() => child.requests.length).toBe(1);
    expect(jobRegistry.get(job.id)?.state).toBe("running");
    expect(child.session.isIdle).toBe(false);

    release.open();
    await expect.poll(() => job.state).toBe("ended");
    const result = await run;
    expect(result.state).toBe("completed");
    expect(result.report).toBe("child finished");
    expect(result.block).toContain(`<subagent_result job_id="${job.id}"`);
  });

  it("refuses unbound SDK task before reserving or spawning a subagent", async () => {
    // Intent: Require receipt binding before a direct task reserves a slot or spawns a subagent.
    const spawn = vi.fn(async () => { throw Error("unexpected spawn"); });
    const reserve = vi.spyOn(jobRegistry, "reserve");
    try {
      const h = await setup([{ toolCall: "task", args: { subagent_type: "worker", prompt: "test" } }, { text: "done" }], pi => {
        registerDelivery(pi);
        registerSubagentTaskTool(pi, {
          factory: { spawn, resume: spawn }, refreshAgentCatalog: () => {},
          getActiveAgentSubagents: () => ["worker"], hasAgent: name => name === "worker",
          getMaxConcurrency: () => 2, getMaxTotalConcurrency: () => undefined,
          getIdleTimeoutMs: () => undefined, getMaxTurns: () => 10,
        });
      }, "rpc", { skipBind: true });
      await h.session.prompt("try task");
      const reply = h.requests[1]!.messages.find(message => message.role === "toolResult");
      expect(reply).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining("bindExtensions") })] });
      expect(reserve).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      reserve.mockRestore();
    }
  });

  it("keeps an accepted task running after a parent interrupt and saves its report quietly", async () => {
    // Intent: exercise the real task signal, dispatch record, child request and parent's next model input.
    const release = gate();
    cleanups.push(release.open);
    const child = await setup([{ text: "CHILD REPORT", wait: release.wait }], pi => {
      registerDelivery(pi);
      pi.on("turn_start", (_event, ctx) => { ctx.signal?.addEventListener("abort", release.open, { once: true }); });
    }, "print");
    const parent = await setup([
      { toolCall: "task", args: { subagent_type: "worker", prompt: "work independently" } },
      { block: true }, { text: "read report" },
    ], pi => {
      registerDelivery(pi);
      registerSubagentTaskTool(pi, {
        factory: factory(child.session, "worker"), refreshAgentCatalog: () => {},
        getActiveAgentSubagents: () => ["worker"], hasAgent: name => name === "worker",
        getMaxConcurrency: () => 2, getMaxTotalConcurrency: () => undefined,
        getIdleTimeoutMs: () => undefined, getMaxTurns: () => 10,
      });
    }, "rpc");
    const run = parent.session.prompt("dispatch");
    await expect.poll(() => parent.requests.length).toBe(2);
    const job = jobRegistry.currentSubagentJob(child.session.sessionManager.getSessionId())!;
    await parent.session.abort();
    await run;
    expect(job.state).toBe("running");
    expect(child.session.isStreaming).toBe(true);
    release.open();
    await expect.poll(() => job.outcome).toBe("completed");
    await parent.session.waitForIdle();
    expect(parent.requests).toHaveLength(2);
    expect(customEntries(parent.session, "pi-base-job-result")).toMatchObject([{ details: { endedJobIds: [job.id] } }]);
    await parent.session.prompt("read it", { source: "rpc" });
    expect(JSON.stringify(parent.requests[2]).split("CHILD REPORT")).toHaveLength(2);
  });

  it.each([
    { maxTurns: undefined, expectedBudget: 5 },
    { maxTurns: 3, expectedBudget: 3 },
    { maxTurns: 6, expectedBudget: 6 },
  ])("preserves or updates the turn budget on steer (max_turns=$maxTurns)", async ({ maxTurns, expectedBudget }) => {
    // Intent: omitting max_turns on steer keeps the five-turn dispatch budget (not the default 2);
    // specifying max_turns on steer replaces the budget with the requested value.
    const reached = gate(), release = gate();
    cleanups.push(release.open);
    const child = await setup([
      ...Array.from({ length: expectedBudget + 1 }, () => ({ toolCall: "noop" })), { text: "phase report" },
    ], pi => {
      registerDelivery(pi);
      pi.on("turn_end", async event => { if (!event.turnIndex) { reached.open(); await release.wait; } });
    }, "print");
    const sessionId = child.session.sessionManager.getSessionId();
    const getMaxTurns = vi.fn(() => 2);
    const parent = await setup([
      { toolCall: "task", args: { subagent_type: "worker", prompt: "start", max_turns: 5 } },
      { toolCall: "task", args: { session_id: sessionId, prompt: "steer input", ...(maxTurns === undefined ? {} : { max_turns: maxTurns }) } },
      { text: "done" },
    ], pi => {
      registerDelivery(pi);
      registerSubagentTaskTool(pi, {
        factory: factory(child.session, "worker"), refreshAgentCatalog: () => {},
        getActiveAgentSubagents: () => ["worker"], hasAgent: name => name === "worker",
        getMaxConcurrency: () => 2, getMaxTotalConcurrency: () => undefined,
        getIdleTimeoutMs: () => undefined, getMaxTurns,
      });
    }, "rpc");
    const run = parent.session.prompt("dispatch and steer");
    await reached.wait;
    const job = jobRegistry.currentSubagentJob(sessionId)!;
    await waitFor(() => getSteerQueue(job.id)?.peek());
    release.open();
    await run;
    await expect.poll(() => job.outcome).toBe("completed");
    expect(getMaxTurns).not.toHaveBeenCalled();
    expect(customEntries(child.session, "pi-base-job-steer")).toHaveLength(1);
    expect(child.requests.map(request => JSON.stringify(request).includes("delegated task turn budget")))
      .toEqual([...Array.from({ length: expectedBudget + 1 }, () => false), true]);
  });

  it("delivers a steer at the real child turn boundary and records it in the receipt", async () => {
    // Intent: a queued steer must be persisted at Pi's next step boundary and listed in the final receipt.
    const release = gate();
    const parent = await setup([], registerDelivery, "tui");
    const child = await setup([
      { text: "first step", wait: release.wait },
      { text: "after steer" },
    ], registerDelivery, "print");
    let started: SubagentJob | undefined;
    const run = runSubagent(context(parent.session), {
      agentType: "worker", prompt: "original task", childDepth: 1,
      onStarted: (job) => { started = job; recordDispatch(parent.session, job); },
    }, factory(child.session, "worker"));
    const job = await waitFor(() => started);
    await expect.poll(() => child.requests.length).toBe(1);

    const delivered = getSteerQueue(job.id)!.enqueue("focus on the edge case", undefined);
    release.open();
    const steerReply = await delivered;
    expect(steerReply.delivered).toBe(true);
    expect(steerReply).toMatchObject({ action: { jobId: job.id } });
    expect(customEntries(child.session, "pi-base-job-steer")).toHaveLength(1);
    await expect.poll(() => child.requests.length).toBe(2);
    const secondRequest = JSON.stringify(child.requests[1]);
    expect(secondRequest).toContain("focus on the edge case");

    const result = await run;
    expect(result.state).toBe("completed");
    expect(result.block).toContain("<steer>\nfocus on the edge case\n</steer>");
    expect(result.block).toContain("<result>\nafter steer\n</result>");
  });

  it("switches agent at a real child step boundary and continues the same job with new instructions", async () => {
    // Intent: a type-switch steer finishes the active step, changes the child role before the next request, and keeps the same job alive.
    const releaseInitialStep = gate();
    const releaseSwitchedStep = gate();
    let instructions = "WORKER ROLE INSTRUCTIONS";
    const parent = await setup([], registerDelivery, "tui");
    const child = await setup([
      { text: "initial step completed", wait: releaseInitialStep.wait },
      { text: "specialist completed", wait: releaseSwitchedStep.wait },
    ], (pi) => {
      registerDelivery(pi);
      pi.on("before_agent_start", () => ({ systemPrompt: instructions }));
    }, "print");
    let started: SubagentJob | undefined;
    const run = runSubagent(context(parent.session), {
      agentType: "worker", prompt: "original task", childDepth: 1,
      onStarted: (job) => { started = job; recordDispatch(parent.session, job); },
    }, factory(child.session, "worker", (type) => {
      if (type === "specialist") instructions = "SPECIALIST ROLE INSTRUCTIONS";
    }));
    const job = await waitFor(() => started);
    await expect.poll(() => child.requests.length).toBe(1);
    expect(JSON.stringify(child.requests[0])).toContain("WORKER ROLE INSTRUCTIONS");

    const delivered = getSteerQueue(job.id)!.enqueue("handle the specialist review", "specialist");
    releaseInitialStep.open();
    const steerReply = await delivered;
    expect(steerReply.delivered).toBe(true);
    expect(steerReply).toMatchObject({ action: { jobId: job.id } });
    try {
      await expect.poll(() => child.requests.length).toBe(2);
      expect(JSON.stringify(child.requests[1])).toContain("SPECIALIST ROLE INSTRUCTIONS");
      expect(JSON.stringify(child.requests[1])).toContain("handle the specialist review");
      expect(JSON.stringify(child.requests[1])).toContain("initial step completed");
      expect(jobRegistry.get(job.id)).toMatchObject({ state: "running", agentType: "specialist" });
    } finally {
      releaseSwitchedStep.open();
    }
    const result = await run;
    expect(job.state).toBe("ended");
    expect(job.outcome).toBe("completed");
    expect(result.block).toContain("<steer>\nhandle the specialist review\n</steer>");
    expect(result.block).toContain("<result>\nspecialist completed\n</result>");
  });

  it("steers a held child and recursively stops it with active and opening descendants", async () => {
    // Intent: a real hold must release for either input or stop, without bypassing C's receipt or the late factory fence.
    const first = gate(), opening = gate();
    cleanups.push(first.open, opening.open);
    const a = await setup([]);
    const b = await setup([{ text: "waiting", wait: first.wait }, { text: "still waiting" }], registerDelivery, "print", { persistedSession: true });
    const c = await setup([{ block: true }], registerDelivery, "print");
    let parent: SubagentJob | undefined, leaf: SubagentJob | undefined;
    const run = runSubagent(context(a.session), { prompt: "task", childDepth: 1, agentType: "B", onStarted: j => { parent = j; } }, factory(b.session, "B"));
    const job = await waitFor(() => parent);
    cleanups.push(async () => { await stopJobs([job.id], "model"); });
    const nested = runSubagent(context(b.session), { prompt: "task", childDepth: 2, agentType: "C",
      onStarted: j => { leaf = j; recordDispatch(b.session, j); } }, factory(c.session, "C"));
    const child = await waitFor(() => leaf);
    // Intent: a nested synchronous child has no Job but its real service belongs to B's launch chain.
    const cwd = b.session.sessionManager.getCwd();
    let service: { id: string; pid: number } | undefined;
    vi.stubEnv("TMPDIR", cwd);
    try {
      const sync = await runSubagent(context(b.session), { prompt: "service", agentType: "helper", childDepth: 2 }, {
        ...factory(c.session, "C"), spawn: async () => ({
          sessionId: "sync-service", abort: vi.fn(), dispose: vi.fn(), collect: () => ({ toolCount: 0 }),
          async prompt(_, enter) {
            enter();
            const launched = await startDetachedShell({ command: "sleep 30", cwd, shellPath: "/bin/sh",
              ownerSessionId: "sync-service", rootSessionId: job.rootSessionId });
            service = launched.details?.job;
            if (service) {
              const { id } = service;
              cleanups.push(() => stopDetached(id));
            }
          },
        }),
      });
      expect(sync.state).toBe("completed");
      expect(service).toBeDefined();
    } finally { vi.unstubAllEnvs(); }
    const dispose = vi.fn(), prompt = vi.fn();
    const late = runSubagent(context(b.session), { sessionId: "late", prompt: "task", agentType: "C", childDepth: 2 }, {
      ...factory(c.session, "C"), resume: async () => {
        await opening.wait;
        return { sessionId: "late", abort: vi.fn(), dispose, prompt, collect: () => ({ toolCount: 0 }) };
      },
    });
    first.open();
    await expect.poll(() => jobRegistry.isWaiting(job.sessionId)).toBe(true);
    const queue = getSteerQueue(job.id)!;
    expect((await queue.enqueue("while waiting", undefined)).delivered).toBe(true);
    await expect.poll(() => b.requests.length === 2 && jobRegistry.isWaiting(job.sessionId)).toBe(true);
    expect(JSON.stringify(b.requests[1])).toContain("while waiting");
    const stopped = await stopJobs([job.id], "model");
    expect(stopped).toEqual([child.id, job.id]);
    expect((await nested).state).toBe("cancelled");
    const cancelled = await run;
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.block).toContain(service!.id);
    expect(jobRegistry.detachedVisibleTo(job.ownerSessionId).map(p => p.id)).toContain(service!.id);
    expect(() => process.kill(service!.pid, 0)).not.toThrow();
    expect((await late).state).toBe("cancelled");
    expect(jobRegistry.busy("late")).toBeDefined();
    opening.open();
    await jobRegistry.busy("late");
    expect(dispose).toHaveBeenCalledOnce();
    expect(prompt).not.toHaveBeenCalled();
    const restored = SessionManager.open(b.session.sessionManager.getSessionFile()!).getBranch();
    expect(restored.filter(entry => entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE)).toMatchObject([{
      content: expect.stringContaining("Original trigger: the model requested cancellation."),
      details: { reason: "owner_stopped", origin: "model", endedJobIds: [child.id] },
    }]);
    expect(b.requests).toHaveLength(2);
  });

  it.each(["withdrawal", "confirmed role rollback"])("processes an already committed receipt after steer %s", async mode => {
    // Intent: a queued steer suppresses delivery's continuation, but rejection must not strand the receipt.
    const rollback = mode === "confirmed role rollback";
    const first = gate(), reached = gate(), release = gate();
    cleanups.push(first.open, release.open);
    const a = await setup([]);
    const b = await setup([{ text: "early", wait: first.wait }, { text: "after receipt" }], pi => {
      registerDelivery(pi);
      pi.on("turn_end", async event => { if (!event.turnIndex) { reached.open(); await release.wait; } });
    }, "print");
    const c = await setup([{ text: "RECEIPT-ONLY" }], registerDelivery, "print");
    const switchAgent = vi.fn(async () => ({ ok: false, rollback: "confirmed", error: "role unavailable" } as const));
    const childFactory = factory(b.session, "B");
    let job: SubagentJob | undefined;
    const run = runSubagent(context(a.session), { prompt: "task", agentType: "B", childDepth: 1, onStarted: j => { job = j; } }, {
      ...childFactory, spawn: async params => ({ ...await childFactory.spawn(params), switchAgent }),
    });
    const current = await waitFor(() => job);
    await runSubagent(context(b.session), { prompt: "child", agentType: "C", childDepth: 2, onStarted: j => recordDispatch(b.session, j) }, factory(c.session, "C"));
    const abort = new AbortController();
    const pending = getSteerQueue(current.id)!.enqueue("REJECTED-STEER", rollback ? "broken" : undefined, 1, abort.signal);
    first.open();
    await reached.wait;
    if (!rollback) abort.abort();
    release.open();
    expect(await pending).toMatchObject(rollback
      ? { delivered: false, reason: "failed", error: expect.stringContaining("role unavailable") }
      : { delivered: false });
    expect(switchAgent).toHaveBeenCalledTimes(rollback ? 1 : 0);
    expect(await run).toMatchObject({ state: "completed", report: "after receipt" });
    expect(b.requests).toHaveLength(2);
    expect(JSON.stringify(b.requests[1])).not.toContain("REJECTED-STEER");
    expect(JSON.stringify(b.requests[1]).split("RECEIPT-ONLY")).toHaveLength(2);
  });

  it.each([false, true])("handles a late receipt after Pi settle (steer=%s)", async steer => {
    // Intent: a late C completion is logical work; use one full Run, ordered receipt then steer, and no placeholder.
    const reached = gate(), release = gate();
    cleanups.push(release.open);
    const a = await setup([]);
    const b = await setup([{ text: "early" }, { text: "late" }], pi => {
      registerDelivery(pi);
      pi.on("agent_settled", async () => { reached.open(); await release.wait; });
    }, "print", { persistedSession: true });
    const c = await setup([{ text: "C-RESULT" }], registerDelivery, "print");
    let job!: SubagentJob;
    const run = runSubagent(context(a.session), { prompt: "task", agentType: "B", childDepth: 1, onStarted: j => { job = j; } }, factory(b.session, "B"));
    await reached.wait;
    await runSubagent(context(b.session), { prompt: "child", agentType: "C", childDepth: 2, onStarted: j => recordDispatch(b.session, j) }, factory(c.session, "C"));
    const pending = steer ? getSteerQueue(job.id)!.enqueue("LATE-STEER", undefined) : undefined;
    release.open();
    const result = await run;
    expect(result).toMatchObject({ report: "late" });
    expect(b.requests).toHaveLength(2);
    const text = JSON.stringify(b.requests[1]);
    expect(text.split("C-RESULT")).toHaveLength(2);
    if (pending) {
      expect((await pending).delivered).toBe(true);
      expect(text.indexOf("C-RESULT")).toBeLessThan(text.indexOf("LATE-STEER"));
    }
    expect(JSON.stringify(SessionManager.open(b.session.sessionManager.getSessionFile()!).getBranch())).not.toContain("pi-base-trigger");
  });

  it("delivers C's receipt into B before B's receipt reaches A", async () => {
    // Intent: child C's receipt must wake B's held print run, and B must finish before its receipt reaches A.
    const releaseB = gate();
    const releaseC = gate();
    const a = await setup([], registerDelivery, "print");
    const b = await setup([
      { text: "B first step", wait: releaseB.wait },
      { text: "B completed after C" },
    ], registerDelivery, "print");
    const c = await setup([{ text: "C completed", wait: releaseC.wait }], registerDelivery, "print");
    let bJob: SubagentJob | undefined;
    const runB = runSubagent(context(a.session), {
      agentType: "agent-B", prompt: "A asks B", childDepth: 1,
      onStarted: (job) => { bJob = job; recordDispatch(a.session, job); },
    }, factory(b.session, "agent-B"));
    const jobB = await waitFor(() => bJob);
    await expect.poll(() => b.requests.length).toBe(1);

    let cJob: SubagentJob | undefined;
    const runC = runSubagent(context(b.session), {
      agentType: "agent-C", prompt: "B asks C", childDepth: 2,
      onStarted: (job) => { cJob = job; recordDispatch(b.session, job); },
    }, factory(c.session, "agent-C"));
    const jobC = await waitFor(() => cJob);
    await expect.poll(() => c.requests.length).toBe(1);
    expect(jobRegistry.get(jobB.id)?.state).toBe("running");
    expect(jobRegistry.get(jobC.id)?.state).toBe("running");

    releaseB.open();
    await expect.poll(() => jobRegistry.isWaiting(jobB.sessionId)).toBe(true);
    releaseC.open();
    const resultC = await runC;
    expect(resultC.block).toContain("<result>\nC completed\n</result>");

    const resultB = await runB;
    expect(b.requests).toHaveLength(2);
    expect(JSON.stringify(b.requests[1])).toContain("C completed");
    expect(customEntries(b.session, "pi-base-job-result").map(({ details }) => details))
      .toEqual([expect.objectContaining({ endedJobIds: [jobC.id] })]);
    expect(resultB.block).toContain("<result>\nB completed after C\n</result>");
    expect(customEntries(a.session, "pi-base-job-result").map(({ details }) => details))
      .toEqual([expect.objectContaining({ endedJobIds: [jobB.id] })]);
    const bReceipts = customEntries(b.session, "pi-base-job-result");
    expect(bReceipts).toHaveLength(1);
    expect(JSON.stringify(bReceipts[0])).toContain("C completed");
    expect(jobC.outcome).toBe("completed");
    expect(jobB.outcome).toBe("completed");
  });

  it("resets soft-budget reminder state on committed steer so the next reminder is first, not repeated", async () => {
    // Intent: E3 after a first reminder has fired, a committed steer without maxTurns resets the count and reminder state
    // while keeping the active budget, and a withdrawn steer carrying maxTurns=50 leaves both budget and reminder state untouched.
    const reachedTurn2 = gate(), releaseTurn2 = gate();
    cleanups.push(releaseTurn2.open);
    const parent = await setup([]);
    const child = await setup([
      { toolCall: "noop" }, // turn 1 -> budget 1 reached -> FIRST reminder appended
      { toolCall: "noop" }, // turn 2 -> committed steer resets the count and clears reminded
      { toolCall: "noop" }, // turn 3 -> count=1/1 -> FIRST reminder again (NOT repeated)
      { text: "done" },
    ], pi => {
      registerDelivery(pi);
      pi.on("turn_end", async event => {
        if (event.turnIndex === 1) {
          reachedTurn2.open();
          await releaseTurn2.wait;
        }
      });
    }, "print", { persistedSession: true });
    let job!: SubagentJob;
    const run = runSubagent(context(parent.session), {
      agentType: "worker", prompt: "start", childDepth: 1, maxTurns: 1, onStarted: j => { job = j; },
    }, factory(child.session, "worker"));
    await reachedTurn2.wait;
    const queue = getSteerQueue(job.id)!;
    const withdrawnController = new AbortController();
    const withdrawn = queue.enqueue("WITHDRAWN-STEER", undefined, 50, withdrawnController.signal);
    withdrawnController.abort();
    expect((await withdrawn).delivered).toBe(false);
    const committed = queue.enqueue("COMMITTED-STEER", undefined);
    releaseTurn2.open();
    expect((await committed).delivered).toBe(true);
    expect(await run).toMatchObject({ state: "completed", report: "done" });
    const budgetEntries = customEntries(child.session, "pi-base-turn-budget");
    expect(budgetEntries).toHaveLength(2);
    expect(budgetEntries[0]?.content).toMatch(/^<system_reminder>\n[\s\S]*\n<\/system_reminder>$/);
    expect(budgetEntries[1]?.content).toMatch(/^<system_reminder>\n[\s\S]*\n<\/system_reminder>$/);
    expect(JSON.stringify(budgetEntries[0])).not.toContain("repeated reminder");
    expect(JSON.stringify(budgetEntries[1])).not.toContain("repeated reminder");
  });
});
