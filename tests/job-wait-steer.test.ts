import { Type } from "typebox";
import { setImmediate as next } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { finishJob, startJob, stopJobs } from "../src/jobs/control.js";
import { detachSession, hasActiveJobWait, hasPendingJobWake, pendingJobOutcomes } from "../src/jobs/delivery.js";
import { newJobId } from "../src/jobs/ids.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { registerJobsTools } from "../src/jobs/jobs-tool.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { jobRegistry, type SubagentJob } from "../src/jobs/registry.js";
import { findJobWaitStep, parseJobWaitStep } from "../src/jobs/wait-result.js";
import { observePiSessions } from "../src/pi-session.js";
import { adaptChild } from "../src/subagent/adapter.js";
import { runSubagent } from "../src/subagent/runner.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { cleanups, customEntries, setup, type Harness, type MultiToolStep } from "./support/offline-session.js";

observePiSessions();

const launch: MultiToolStep = { toolCalls: [{ name: "shell" }, { name: "shell" }] };
const waitOnFirst = (ids: string[]): MultiToolStep => ({
  toolCall: "job_wait",
  getArgs: () => ({ ids: [ids[0]!] }),
});

type SteerReply = { delivered: boolean; reason?: string; error?: string };

function registerChildHarness(api: ExtensionAPI, ids: string[]) {
  registerJobsTools(api);
  registerJobSupport(api);
  api.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    cleanups.unshift(() => {
      detachSession(id);
      jobRegistry.removeForRoot(id);
    });
  });
  api.registerTool({
    name: "shell",
    label: "shell",
    description: "Start a controlled background job.",
    parameters: Type.Object({}),
    async execute(_callId, _params, _signal, _onUpdate, ctx) {
      const owner = ctx.sessionManager.getSessionId();
      const id = newJobId();
      const job = { id, kind: "shell" as const, summary: `job-${ids.length}` };
      ids.push(id);
      startJob({
        ...job,
        state: "running",
        ownerSessionId: owner,
        rootSessionId: owner,
        startedAt: Date.now(),
        command: "test",
        pid: 101,
        workdir: ctx.cwd,
        outputPath: "test",
        deadlineAt: Date.now() + 100_000,
      }, { stop: async () => `stopped-${id}` });
      cleanups.unshift(async () => { await stopJobs([id], "model").catch(() => undefined); });
      return { content: [{ type: "text" as const, text: id }], details: { job } };
    },
  });
}

function state(h: Harness, ids: string[]) {
  const owner = h.session.sessionManager.getSessionId();
  return {
    req: h.requests.map((request) => [
      request.messages.at(-1)?.role,
      ...["SAW_A", "SAW_C", "SWITCH"].filter((text) => JSON.stringify(request.messages).includes(text)),
    ]),
    wait: hasActiveJobWait(owner),
    pending: [...pendingJobOutcomes(owner).keys()].map((id) => ids.indexOf(id)),
    wake: hasPendingJobWake(owner),
    records: customEntries(h.session, JOB_RESULT_MESSAGE)
      .flatMap((entry) => (entry.details as { endedJobIds?: string[] } | undefined)?.endedJobIds ?? [])
      .map((id) => ids.indexOf(id)),
  };
}

function requestText(h: Harness, index: number): string {
  return JSON.stringify(h.requests[index]!.messages);
}

function childFactory(h: Harness, switchAgent?: () => Promise<{ ok: false; error: string; rollback: "confirmed" }>) {
  return {
    spawn: async () => adaptChild(
      h.session,
      h.session.sessionManager.getCwd(),
      "worker",
      async () => {
        await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        h.session.dispose();
      },
      switchAgent,
    ),
    resume: async () => { throw new Error("unused"); },
  };
}

function rootContext(h: Harness, rootId: string) {
  return {
    cwd: h.session.sessionManager.getCwd(),
    sessionManager: {
      getSessionId: () => rootId,
      getEntries: () => [],
      getBranch: () => [],
    },
  } as never;
}

describe("arbitrated pre-turn_end steer preserves a child job_wait selection", () => {
  it.each(["auth", "switch", "withdraw"] as const)(
    "keeps waiting after a %s outcome before delivery turn_end, then wakes once on the target",
    async (issue) => {
      // Intent: a steer queued before delivery handles turn_end must be arbitrated separately from
      // consuming the valid job_wait selection. Auth rejection, confirmed role-switch rollback, and
      // withdrawal all preserve the wait, suppress the non-target receipt, and wake only on A.
      const ids: string[] = [];
      let job: SubagentJob | undefined;
      let attempt: Promise<SteerReply> | undefined;
      const controller = issue === "withdraw" ? new AbortController() : undefined;
      const push = () => {
        if (attempt) return;
        attempt = getSteerQueue(job!.id)!.enqueue(
          "SWITCH",
          issue === "switch" ? "broken" : undefined,
          5,
          controller?.signal,
          issue === "auth" ? () => { throw Error("permission changed"); } : undefined,
        );
      };
      const h = await setup([
        launch,
        waitOnFirst(ids),
        { text: "REPORT" },
        { text: "EXTRA" },
      ], (api) => {
        api.on("turn_end", (event) => {
          if (event.toolResults.some((result) => result.toolName === "job_wait")) push();
        });
        registerChildHarness(api, ids);
        if (controller) {
          // Runs after delivery has established the selection, while the queue entry still exists.
          api.on("turn_end", (event) => {
            if (event.toolResults.some((result) => result.toolName === "job_wait")) controller.abort();
          });
        }
      }, "tui");

      const rootId = `root-${newJobId()}`;
      const run = runSubagent(rootContext(h, rootId), {
        agentType: "worker",
        prompt: "start",
        childDepth: 2,
        maxTurns: 2,
        onStarted: (started) => { job = started; },
      }, childFactory(h, async () => ({ ok: false, rollback: "confirmed", error: "role unavailable" })));

      await expect.poll(() => !!attempt).toBe(true);
      const rejected = await attempt!;
      await next();
      expect(rejected).toMatchObject({ delivered: false });
      expect(state(h, ids)).toMatchObject({
        req: [["user"], ["toolResult"]],
        wait: true,
        pending: [],
        records: [],
      });

      finishJob(ids[1]!, "completed", `<shell_result job_id="${ids[1]}" state="completed"><output>SAW_C</output></shell_result>`);
      await next();
      await next();
      const afterC = state(h, ids);
      expect(afterC.req).toHaveLength(2);
      expect(afterC.wait).toBe(true);
      expect(afterC.wake).toBe(false);
      expect(afterC.records.filter((id) => id === 1).length).toBeLessThanOrEqual(1);
      expect(afterC.records).not.toContain(0);
      expect(h.session.messages.some((message) => message.role === "custom" && message.customType === "pi-base-turn-budget")).toBe(false);

      finishJob(ids[0]!, "completed", `<shell_result job_id="${ids[0]}" state="completed"><output>SAW_A</output></shell_result>`);
      const result = await run;
      expect(result.state).toBe("completed");
      expect(h.requests).toHaveLength(3);
      expect(requestText(h, 2)).toContain("SAW_A");
      expect(requestText(h, 2)).toContain("SAW_C");
      expect(state(h, ids)).toMatchObject({ wait: false });
      expect(state(h, ids).records.sort()).toEqual([0, 1]);
      jobRegistry.removeForRoot(rootId);
    },
  );

  it("keeps waiting when a role-switch steer is queued before the adapter ends the wait turn", async () => {
    // Intent: the arbitration window also starts before adapter.finishTurn. A failed switch there
    // must still preserve the wait and wake once on the target.
    const ids: string[] = [];
    let job: SubagentJob | undefined;
    let attempt: Promise<SteerReply> | undefined;
    const push = () => {
      if (attempt) return;
      attempt = getSteerQueue(job!.id)!.enqueue("SWITCH", "broken", 5);
    };
    const h = await setup([
      launch,
      waitOnFirst(ids),
      { text: "REPORT" },
      { text: "EXTRA" },
    ], (api) => {
      api.on("tool_execution_end", (event) => {
        if (event.toolName === "job_wait") push();
      });
      registerChildHarness(api, ids);
    }, "tui");

    const rootId = `root-${newJobId()}`;
    const run = runSubagent(rootContext(h, rootId), {
      agentType: "worker",
      prompt: "start",
      childDepth: 2,
      maxTurns: 2,
      onStarted: (started) => { job = started; },
    }, childFactory(h, async () => ({ ok: false, rollback: "confirmed", error: "role unavailable" })));

    await expect.poll(() => !!attempt).toBe(true);
    expect(await attempt!).toMatchObject({ delivered: false });
    await next();
    expect(state(h, ids)).toMatchObject({ req: [["user"], ["toolResult"]], wait: true });

    finishJob(ids[1]!, "completed", `<shell_result job_id="${ids[1]}" state="completed"><output>SAW_C</output></shell_result>`);
    await next();
    await next();
    expect(state(h, ids)).toMatchObject({ wait: true, wake: false });
    expect(h.requests).toHaveLength(2);

    finishJob(ids[0]!, "completed", `<shell_result job_id="${ids[0]}" state="completed"><output>SAW_A</output></shell_result>`);
    const result = await run;
    expect(result.state).toBe("completed");
    expect(h.requests).toHaveLength(3);
    expect(requestText(h, 2)).toContain("SAW_A");
    expect(requestText(h, 2)).toContain("SAW_C");
    jobRegistry.removeForRoot(rootId);
  });

  it("lets a committed steer consume the selection once and keeps later receipts as normal wakes", async () => {
    // Intent: the success path is unchanged: a genuinely committed steer retires the wait exactly once,
    // includes its input in the next request, and later non-target/target receipts each wake normally.
    const ids: string[] = [];
    let job: SubagentJob | undefined;
    let attempt: Promise<SteerReply> | undefined;
    const push = () => {
      if (attempt) return;
      attempt = getSteerQueue(job!.id)!.enqueue("SWITCH", undefined, 5);
    };
    const h = await setup([
      launch,
      waitOnFirst(ids),
      { text: "AFTER_STEER" },
      { text: "AFTER_C" },
      { text: "AFTER_A" },
    ], (api) => {
      api.on("turn_end", (event) => {
        if (event.toolResults.some((result) => result.toolName === "job_wait")) push();
      });
      registerChildHarness(api, ids);
    }, "tui");

    const rootId = `root-${newJobId()}`;
    const run = runSubagent(rootContext(h, rootId), {
      agentType: "worker",
      prompt: "start",
      childDepth: 2,
      maxTurns: 2,
      onStarted: (started) => { job = started; },
    }, childFactory(h));

    await expect.poll(() => !!attempt).toBe(true);
    expect(await attempt!).toMatchObject({ delivered: true });
    await expect.poll(() => h.requests.length).toBe(3);
    expect(requestText(h, 2)).toContain("SWITCH");
    expect(hasActiveJobWait(h.session.sessionManager.getSessionId())).toBe(false);

    finishJob(ids[1]!, "completed", `<shell_result job_id="${ids[1]}" state="completed"><output>SAW_C</output></shell_result>`);
    await expect.poll(() => h.requests.length).toBe(4);
    expect(requestText(h, 3)).toContain("SAW_C");

    finishJob(ids[0]!, "completed", `<shell_result job_id="${ids[0]}" state="completed"><output>SAW_A</output></shell_result>`);
    const result = await run;
    expect(result.state).toBe("completed");
    expect(h.requests).toHaveLength(5);
    expect(requestText(h, 4)).toContain("SAW_A");
    jobRegistry.removeForRoot(rootId);
  });

  it("releases the wait when the target terminates during the arbitration window", async () => {
    // Intent: terminal target completion is a real release, not input arbitration. A rejected
    // steer queued first must still let the target receipt wake the child exactly once.
    const ids: string[] = [];
    let job: SubagentJob | undefined;
    let attempt: Promise<SteerReply> | undefined;
    const push = () => {
      if (attempt) return;
      attempt = getSteerQueue(job!.id)!.enqueue("SWITCH", "broken", 5);
    };
    const h = await setup([
      launch,
      waitOnFirst(ids),
      { text: "AFTER_TARGET" },
      { text: "AFTER_C" },
    ], (api) => {
      api.on("turn_end", (event) => {
        if (!event.toolResults.some((result) => result.toolName === "job_wait") || attempt) return;
        push();
        finishJob(ids[0]!, "completed", `<shell_result job_id="${ids[0]}" state="completed"><output>SAW_A</output></shell_result>`);
      });
      registerChildHarness(api, ids);
    }, "tui");

    const rootId = `root-${newJobId()}`;
    const run = runSubagent(rootContext(h, rootId), {
      agentType: "worker",
      prompt: "start",
      childDepth: 2,
      maxTurns: 2,
      onStarted: (started) => { job = started; },
    }, childFactory(h, async () => ({ ok: false, rollback: "confirmed", error: "role unavailable" })));

    await expect.poll(() => !!attempt).toBe(true);
    expect(await attempt!).toMatchObject({ delivered: false });
    await expect.poll(() => h.requests.length).toBe(3);
    expect(hasActiveJobWait(h.session.sessionManager.getSessionId())).toBe(false);
    expect(requestText(h, 2)).toContain("SAW_A");
    expect(h.session.messages.some((message) => message.role === "custom" && message.customType === "pi-base-turn-budget")).toBe(false);

    finishJob(ids[1]!, "completed", `<shell_result job_id="${ids[1]}" state="completed"><output>SAW_C</output></shell_result>`);
    const result = await run;
    expect(result.state).toBe("completed");
    expect(h.requests).toHaveLength(4);
    expect(requestText(h, 3)).toContain("SAW_C");
    jobRegistry.removeForRoot(rootId);
  });

  it("does not treat an overridden wait result as a yielded wait in the child adapter", async () => {
    // Intent: adapter, delivery, and notify share one structural matcher; a rewritten duplicate-target
    // result is not a single valid wait, so delivery recovers and the soft budget reminder is not lost.
    const ids: string[] = [];
    const h = await setup([
      { toolCall: "shell" },
      waitOnFirst(ids),
      { text: "FINAL_AFTER_OVERRIDE" },
      { text: "AFTER_JOB" },
    ], (api) => {
      api.on("tool_result", (event) => {
        if (event.toolName !== "job_wait") return;
        return { content: event.content, details: { waitFor: [ids[0]!, ids[0]!] }, isError: false };
      });
      registerChildHarness(api, ids);
    }, "tui");

    const rootId = `root-${newJobId()}`;
    const childId = h.session.sessionManager.getSessionId();
    const run = runSubagent(rootContext(h, rootId), {
      agentType: "worker",
      prompt: "start",
      childDepth: 2,
      maxTurns: 1,
    }, childFactory(h));

    await expect.poll(() => h.requests.length).toBe(3);
    expect(hasActiveJobWait(childId)).toBe(false);
    expect(requestText(h, 2)).toContain("turn budget");
    expect(h.session.messages.filter((message) => message.role === "custom" && message.customType === "pi-base-turn-budget")).toHaveLength(1);

    finishJob(ids[0]!, "completed", `<shell_result job_id="${ids[0]}" state="completed"><output>SAW_JOB</output></shell_result>`);
    await expect.poll(() => h.requests.length).toBe(4);
    expect(requestText(h, 3)).toContain("SAW_JOB");
    const result = await run;
    expect(result.state).toBe("completed");
    expect(result.report).toBe("AFTER_JOB");
    jobRegistry.removeForRoot(rootId);
  });
});

describe("shared job_wait step matching", () => {
  const call = { type: "toolCall" as const, id: "call-1", name: "job_wait", arguments: { ids: ["jb_1"] } };
  const assistant = (content: unknown[], stopReason = "toolUse") => ({ role: "assistant" as const, stopReason, content });
  const result = (details: unknown = { waitFor: ["jb_1"] }, extra: Record<string, unknown> = {}) => ({
    role: "toolResult" as const, toolCallId: "call-1", toolName: "job_wait", isError: false, details, ...extra,
  });

  it("accepts one matching non-error call with unique non-empty targets", () => {
    expect(parseJobWaitStep(assistant([{ type: "text", text: "waiting" }, call]), [result()]))
      .toEqual({ callId: "call-1", waitFor: ["jb_1"] });
    expect(parseJobWaitStep(assistant([call]), [result({ waitFor: ["jb_1", "jb_2"] })]))
      .toEqual({ callId: "call-1", waitFor: ["jb_1", "jb_2"] });
  });

  it("rejects invalid or overridden tool results", () => {
    expect(parseJobWaitStep(assistant([call]), [result(undefined, { isError: true })])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call]), [result({})])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call]), [result({ waitFor: [] })])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call]), [result({ waitFor: ["jb_1", "jb_1"] })])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call]), [result({ waitFor: ["jb_1", 3] })])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call]), [result({ waitFor: ["jb_1"] }, { toolCallId: "other" })])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call, { ...call, id: "call-2" }]), [result()])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call]), [result(), result()])).toBeUndefined();
    expect(parseJobWaitStep(assistant([{ ...call, name: "job_list" }]), [result()])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call], "aborted"), [result()])).toBeUndefined();
  });

  it("recognizes only a run that ends in the wait step", () => {
    const user = { role: "user", content: "go" };
    expect(findJobWaitStep([user, assistant([call]), result()])).toEqual({ callId: "call-1", waitFor: ["jb_1"] });
    expect(findJobWaitStep([user, assistant([call]), result(undefined, { isError: true })])).toBeUndefined();
    expect(findJobWaitStep([user, assistant([call]), result(), { role: "user", content: "later" }])).toBeUndefined();
    expect(findJobWaitStep([user, assistant([call]), result(), assistant([{ type: "text", text: "done" }], "stop")])).toBeUndefined();
  });
});
