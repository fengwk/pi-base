import { describe, expect, it } from "vitest";
import type { AgentSession, AgentSessionEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { detachSession } from "../src/jobs/delivery.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { jobTable, type SubagentJob } from "../src/jobs/registry.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { runSubagent, type SubagentSession, type SubagentSessionFactory } from "../src/subagent/runner.js";
import { cleanups, customEntries, gate, setup } from "./support/offline-session.js";

function context(session: AgentSession): ExtensionContext {
  return {
    cwd: "/offline",
    mode: "tui",
    sessionManager: session.sessionManager,
    isIdle: () => session.isIdle,
  } as unknown as ExtensionContext;
}

function adapt(
  session: AgentSession,
  agentType: string,
  onSwitchAgent: (agentType: string) => void = () => undefined,
): SubagentSession {
  let shouldEnd: (() => boolean) | undefined;
  const finishTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (input, signal) => {
    const end = shouldEnd?.();
    const decision = await finishTurn?.call(session.agent, input, signal);
    return end || shouldEnd?.() ? { action: "end" } : decision || undefined;
  };
  return {
    sessionId: session.sessionManager.getSessionId(),
    agentType,
    setStepEnd: (check) => { shouldEnd = check; },
    switchAgent: async (type) => { onSwitchAgent(type); },
    async prompt(text, onEntered) {
      let entered = false;
      const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        if (!entered && event.type === "message_end" && event.message.role === "user") {
          entered = true;
          onEntered();
        }
      });
      try {
        await session.prompt(text);
      } finally {
        unsubscribe();
      }
    },
    collect() {
      const last = session.messages.at(-1);
      const report = last?.role === "assistant"
        ? last.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")
        : undefined;
      return { report, toolCount: 0 };
    },
    subscribe: (listener) => session.subscribe(listener),
    abort: () => session.abort(),
    dispose: () => undefined,
  };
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
    spawn: async () => adapt(session, agentType, onSwitchAgent),
    resume: async () => { throw new Error("resume is not used by this test"); },
  };
}

function registerDelivery(pi: Parameters<typeof registerJobSupport>[0]): void {
  registerJobSupport(pi);
  pi.on("session_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    cleanups.unshift(() => {
      detachSession(sessionId);
      jobTable.removeForRoot(sessionId);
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
    expect(jobTable.get(job.id)?.state).toBe("running");
    expect(child.session.isIdle).toBe(false);

    release.open();
    await expect.poll(() => jobTable.get(job.id)?.state).toBe("ended");
    const result = await run;
    expect(result.state).toBe("completed");
    expect(result.report).toBe("child finished");
    expect(result.block).toContain(`<subagent_result job_id="${job.id}"`);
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

    const delivered = getSteerQueue(job.id)!.enqueue("focus on the edge case", undefined, 2);
    release.open();
    const steerReply = await delivered;
    expect(steerReply.delivered).toBe(true);
    expect(steerReply.text).toContain(`Steered job ${job.id}`);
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

    const delivered = getSteerQueue(job.id)!.enqueue("handle the specialist review", "specialist", 2);
    releaseInitialStep.open();
    const steerReply = await delivered;
    expect(steerReply.delivered).toBe(true);
    expect(steerReply.text).toContain(`Steered job ${job.id}`);
    try {
      await expect.poll(() => child.requests.length).toBe(2);
      expect(JSON.stringify(child.requests[1])).toContain("SPECIALIST ROLE INSTRUCTIONS");
      expect(JSON.stringify(child.requests[1])).toContain("handle the specialist review");
      expect(JSON.stringify(child.requests[1])).toContain("initial step completed");
      expect(jobTable.get(job.id)).toMatchObject({ state: "running", agentType: "specialist" });
    } finally {
      releaseSwitchedStep.open();
    }
    const result = await run;
    expect(jobTable.get(job.id)?.id).toBe(job.id);
    expect(jobTable.get(job.id)?.outcome).toBe("completed");
    expect(result.block).toContain("<steer>\nhandle the specialist review\n</steer>");
    expect(result.block).toContain("<result>\nspecialist completed\n</result>");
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
    expect(jobTable.get(jobB.id)?.state).toBe("running");
    expect(jobTable.get(jobC.id)?.state).toBe("running");

    releaseB.open();
    await expect.poll(() => jobTable.isWaiting(jobB.sessionId)).toBe(true);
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
    expect(jobTable.get(jobC.id)?.outcome).toBe("completed");
    expect(jobTable.get(jobB.id)?.outcome).toBe("completed");
  });
});
