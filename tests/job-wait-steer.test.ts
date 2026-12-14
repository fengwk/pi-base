import { setImmediate as next } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { finishJob } from "../src/jobs/control.js";
import { hasActiveJobWait } from "../src/jobs/delivery.js";
import { newJobId } from "../src/jobs/ids.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { jobRegistry, type SubagentJob } from "../src/jobs/registry.js";
import { findJobWaitStep, parseJobWaitStep } from "../src/jobs/wait-result.js";
import { observePiSessions } from "../src/pi-session.js";
import { adaptChild } from "../src/subagent/adapter.js";
import { runSubagent } from "../src/subagent/runner.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { registerManagedJobHarness } from "./support/managed-jobs.js";
import { customEntries, setup, type Harness, type MultiToolStep } from "./support/offline-session.js";

observePiSessions();

const launch: MultiToolStep = { toolCalls: [{ name: "shell" }, { name: "shell" }] };
const waitOnFirst = (ids: string[]): MultiToolStep => ({
  toolCall: "job_wait",
  getArgs: () => ({ ids: [ids[0]!] }),
});

type SteerReply = { delivered: boolean; reason?: string; error?: string };
type SwitchFailure = () => Promise<{ ok: false; error: string; rollback: "confirmed" }>;
const failingSwitch: SwitchFailure = async () => ({ ok: false, rollback: "confirmed", error: "role unavailable" });

function requestText(h: Harness, index: number): string {
  return JSON.stringify(h.requests[index]!.messages);
}

function receiptIds(h: Harness, ids: readonly string[]): number[] {
  return customEntries(h.session, JOB_RESULT_MESSAGE)
    .flatMap((entry) => (entry.details as { endedJobIds?: string[] } | undefined)?.endedJobIds ?? [])
    .map((id) => ids.indexOf(id));
}

function reminderCount(h: Harness): number {
  return h.session.messages.filter(
    (message) => message.role === "custom" && message.customType === "pi-base-turn-budget",
  ).length;
}

function childFactory(h: Harness, switchAgent?: SwitchFailure) {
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

function startChild(h: Harness, opts: {
  maxTurns: number;
  switchAgent?: SwitchFailure;
  onStarted?: (job: SubagentJob) => void;
}) {
  const childId = h.session.sessionManager.getSessionId();
  const rootId = `root-${newJobId()}`;
  const run = runSubagent(rootContext(h, rootId), {
    agentType: "worker",
    prompt: "start",
    childDepth: 2,
    maxTurns: opts.maxTurns,
    onStarted: opts.onStarted,
  }, childFactory(h, opts.switchAgent));
  return { childId, rootId, run };
}

function completeJob(id: string, marker: string): void {
  finishJob(id, "completed", `<shell_result job_id="${id}" state="completed"><output>${marker}</output></shell_result>`);
}

describe("steer arbitration preserves a child job_wait selection until commit", () => {
  it.each([
    ["tool_execution_end", "auth"],
    ["tool_execution_end", "switch"],
    ["tool_execution_end", "withdraw"],
    ["turn_end", "auth"],
    ["turn_end", "switch"],
    ["turn_end", "withdraw"],
    ["turn_start", "withdraw"],
  ] as const)("keeps waiting after %s + %s, then wakes once on the target", async (phase, issue) => {
    // Intent: a steer queued before delivery handles turn_end must be arbitrated separately from
    // consuming the valid job_wait selection. Auth rejection, confirmed role-switch rollback, and
    // withdrawal preserve the wait, even if the next run is already entering its first request.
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
    const waitTurn = (results: readonly { toolName?: string }[]) =>
      results.some((result) => result.toolName === "job_wait");
    const h = await setup([
      launch,
      waitOnFirst(ids),
      { text: "REPORT" },
      { text: "EXTRA" },
    ], (api) => {
      if (phase === "tool_execution_end") {
        api.on("tool_execution_end", (event) => {
          if (event.toolName !== "job_wait") return;
          push();
          controller?.abort();
        });
      } else if (phase === "turn_start") {
        // Queue after finishTurn; abort the provisional reentry before prepareRequest can commit.
        api.on("agent_before_settle", (_event, ctx) => { if (hasActiveJobWait(ctx.sessionManager.getSessionId())) push(); });
        api.on("turn_start", () => { if (attempt) controller!.abort(); });
      } else {
        api.on("turn_end", (event) => { if (waitTurn(event.toolResults)) push(); });
      }
      registerManagedJobHarness(api, ids);
      if (phase === "turn_end" && controller) {
        // Runs after delivery has established the selection, while the queue entry still exists.
        api.on("turn_end", (event) => { if (waitTurn(event.toolResults)) controller.abort(); });
      }
    }, "tui");

    const { childId, rootId, run } = startChild(h, {
      maxTurns: 2,
      switchAgent: failingSwitch,
      onStarted: (started) => { job = started; },
    });

    await expect.poll(() => !!attempt).toBe(true);
    expect(await attempt!).toMatchObject({ delivered: false });
    await expect.poll(() => hasActiveJobWait(childId)).toBe(true);
    expect(h.requests).toHaveLength(2);
    expect(receiptIds(h, ids)).toEqual([]);
    expect(reminderCount(h)).toBe(0);

    completeJob(ids[1]!, "SAW_C");
    await next();
    await next();
    expect(h.requests).toHaveLength(2);
    expect(hasActiveJobWait(childId)).toBe(true);
    expect(receiptIds(h, ids)).not.toContain(0);

    completeJob(ids[0]!, "SAW_A");
    const result = await run;
    expect(result.state).toBe("completed");
    expect(h.requests).toHaveLength(3);
    expect(requestText(h, 2)).toContain("SAW_A");
    expect(requestText(h, 2)).toContain("SAW_C");
    expect(requestText(h, 2)).not.toContain("SWITCH");
    expect(hasActiveJobWait(childId)).toBe(false);
    expect(receiptIds(h, ids).sort()).toEqual([0, 1]);
    expect(reminderCount(h)).toBe(0);
    jobRegistry.removeForRoot(rootId);
  });

  it("lets a committed steer consume the selection once and keeps later receipts as normal wakes", async () => {
    // Intent: the success path is unchanged: a genuinely committed steer retires the wait exactly
    // once and later non-target/target receipts each wake normally.
    const ids: string[] = [];
    let job: SubagentJob | undefined;
    let attempt: Promise<SteerReply> | undefined;
    const h = await setup([
      launch,
      waitOnFirst(ids),
      { text: "AFTER_STEER" },
      { text: "AFTER_C" },
      { text: "AFTER_A" },
    ], (api) => {
      api.on("turn_end", (event) => {
        if (!attempt && event.toolResults.some((result) => result.toolName === "job_wait")) {
          attempt = getSteerQueue(job!.id)!.enqueue("SWITCH", undefined, 5);
        }
      });
      registerManagedJobHarness(api, ids);
    }, "tui");

    const { childId, rootId, run } = startChild(h, {
      maxTurns: 2,
      onStarted: (started) => { job = started; },
    });

    await expect.poll(() => !!attempt).toBe(true);
    expect(await attempt!).toMatchObject({ delivered: true });
    await expect.poll(() => h.requests.length).toBe(3);
    expect(requestText(h, 2)).toContain("SWITCH");
    expect(hasActiveJobWait(childId)).toBe(false);
    expect(receiptIds(h, ids)).toEqual([]);

    completeJob(ids[1]!, "SAW_C");
    await expect.poll(() => h.requests.length).toBe(4);
    expect(requestText(h, 3)).toContain("SAW_C");

    completeJob(ids[0]!, "SAW_A");
    const result = await run;
    expect(result.state).toBe("completed");
    expect(h.requests).toHaveLength(5);
    expect(requestText(h, 4)).toContain("SAW_A");
    expect(receiptIds(h, ids).sort()).toEqual([0, 1]);
    jobRegistry.removeForRoot(rootId);
  });

  it("releases the wait when the target terminates during the arbitration window", async () => {
    // Intent: terminal target completion is a real release, not input arbitration. A rejected
    // steer queued first must still let the target receipt wake the child exactly once.
    const ids: string[] = [];
    let job: SubagentJob | undefined;
    let attempt: Promise<SteerReply> | undefined;
    const h = await setup([
      launch,
      waitOnFirst(ids),
      { text: "AFTER_TARGET" },
      { text: "AFTER_C" },
    ], (api) => {
      api.on("turn_end", (event) => {
        if (attempt || !event.toolResults.some((result) => result.toolName === "job_wait")) return;
        attempt = getSteerQueue(job!.id)!.enqueue("SWITCH", "broken", 5);
        completeJob(ids[0]!, "SAW_A");
      });
      registerManagedJobHarness(api, ids);
    }, "tui");

    const { childId, rootId, run } = startChild(h, {
      maxTurns: 2,
      switchAgent: failingSwitch,
      onStarted: (started) => { job = started; },
    });

    await expect.poll(() => !!attempt).toBe(true);
    expect(await attempt!).toMatchObject({ delivered: false });
    await expect.poll(() => h.requests.length).toBe(3);
    expect(hasActiveJobWait(childId)).toBe(false);
    expect(requestText(h, 2)).toContain("SAW_A");
    expect(reminderCount(h)).toBe(0);

    completeJob(ids[1]!, "SAW_C");
    const result = await run;
    expect(result.state).toBe("completed");
    expect(h.requests).toHaveLength(4);
    expect(requestText(h, 3)).toContain("SAW_C");
    expect(receiptIds(h, ids).sort()).toEqual([0, 1]);
    jobRegistry.removeForRoot(rootId);
  });

  it.each(["duplicate", "different"] as const)(
    "treats a rewritten %s-target wait result as an invalid result after a fresh reminder",
    async (variant) => {
      // Intent: an overridden result must follow the same recovery as any invalid wait result:
      // no active wait, one recovery request, then normal receipt wakes. The reminder must be
      // newly triggered by the failed wait turn (maxTurns=2), never carried from the shell turn.
      const ids: string[] = [];
      const h = await setup([
        launch,
        waitOnFirst(ids),
        { text: "FINAL_AFTER_OVERRIDE" },
        { text: "AFTER_JOBS" },
      ], (api) => {
        api.on("tool_result", (event) => {
          if (event.toolName !== "job_wait") return;
          const waitFor = variant === "duplicate" ? [ids[0]!, ids[0]!] : [ids[1]!];
          return { content: event.content, details: { waitFor }, isError: false };
        });
        registerManagedJobHarness(api, ids);
      }, "tui");

      const { childId, rootId, run } = startChild(h, { maxTurns: 2 });

      await expect.poll(() => h.requests.length).toBe(3);
      expect(hasActiveJobWait(childId)).toBe(false);
      expect(requestText(h, 0)).not.toContain("turn budget");
      expect(requestText(h, 1)).not.toContain("turn budget");
      const recovery = requestText(h, 2);

      completeJob(ids[0]!, "SAW_A");
      completeJob(ids[1]!, "SAW_B");
      await expect.poll(() => h.requests.length).toBe(4);
      expect(requestText(h, 3)).toContain("SAW_A");
      expect(requestText(h, 3)).toContain("SAW_B");
      const result = await run;
      expect(result.state).toBe("completed");
      expect(result.report).toBe("AFTER_JOBS");
      expect(recovery).toContain("turn budget");
      expect(reminderCount(h)).toBe(1);
      jobRegistry.removeForRoot(rootId);
    },
  );
});

describe("shared job_wait step matching", () => {
  const call = { type: "toolCall" as const, id: "call-1", name: "job_wait", arguments: { ids: ["jb_1"] } };
  const assistant = (content: unknown[], stopReason = "toolUse") => ({ role: "assistant" as const, stopReason, content });
  const result = (details: unknown = { waitFor: ["jb_1"] }, extra: Record<string, unknown> = {}) => ({
    role: "toolResult" as const, toolCallId: "call-1", toolName: "job_wait", isError: false, details, ...extra,
  });

  it("accepts one matching non-error call with identical call/result target sets", () => {
    expect(parseJobWaitStep(assistant([{ type: "text", text: "waiting" }, call]), [result()]))
      .toEqual({ callId: "call-1", waitFor: ["jb_1"] });
    const twoTargets = { ...call, id: "call-2", arguments: { ids: ["jb_1", "jb_1", "jb_2"] } };
    expect(parseJobWaitStep(assistant([twoTargets]), [result({ waitFor: ["jb_1", "jb_2"] }, { toolCallId: "call-2" })]))
      .toEqual({ callId: "call-2", waitFor: ["jb_1", "jb_2"] });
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

  it("rejects call arguments that differ from the result targets", () => {
    // Intent: a matching call ID cannot legitimize targets substituted by a later hook.
    expect(parseJobWaitStep(assistant([call]), [result({ waitFor: ["jb_1", "jb_2"] })])).toBeUndefined();
    expect(parseJobWaitStep(assistant([call]), [result({ waitFor: ["jb_2"] })])).toBeUndefined();
  });

  it("recognizes only a run that ends in the wait step", () => {
    const user = { role: "user", content: "go" };
    expect(findJobWaitStep([user, assistant([call]), result()])).toEqual({ callId: "call-1", waitFor: ["jb_1"] });
    expect(findJobWaitStep([user, assistant([call]), result(undefined, { isError: true })])).toBeUndefined();
    expect(findJobWaitStep([user, assistant([call]), result(), { role: "user", content: "later" }])).toBeUndefined();
    expect(findJobWaitStep([user, assistant([call]), result(), assistant([{ type: "text", text: "done" }], "stop")])).toBeUndefined();
  });
});
