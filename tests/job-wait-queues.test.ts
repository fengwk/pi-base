import { setImmediate as nextTask } from "node:timers/promises";
import { expect, it } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { finishJob } from "../src/jobs/control.js";
import { hasActiveJobWait, hasPendingJobWake, pendingJobOutcomes } from "../src/jobs/delivery.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { observePiSessions, setBeforeWorkingRequestHook } from "../src/pi-session.js";
import { registerManagedJobHarness } from "./support/managed-jobs.js";
import { customEntries, setup, type Harness, type MultiToolStep } from "./support/offline-session.js";

observePiSessions();

const launch = { toolCalls: [{ name: "shell" }, { name: "shell" }] };
const waitFor = (ids: string[], index = 0) => ({ toolCall: "job_wait", getArgs: () => ({ ids: [ids[index]] }) });
const text = (h: Harness, request: number) => JSON.stringify(h.requests[request - 1]?.messages);

for (const mode of ["tui", "rpc"] as const) {
  it.each(["user", "custom", "previous target"])(`changes selection before a deferred wake (${mode}, %s)`, async source => {
    // Intent: C's deferred callback belongs to the old selection or default policy, not the new wait on A.
    const ids: string[] = [];
    const first: MultiToolStep = source === "previous target" ? waitFor(ids, 1) : { text: "launched" };
    const h = await setup([launch, first, waitFor(ids), { text: "reviewed both" }], pi => {
      registerManagedJobHarness(pi, ids);
      let queued = false;
      pi.on("agent_settled", async () => {
        if (queued) return;
        queued = true;
        if (source === "custom") {
          await h.session.sendCustomMessage({ customType: "note", display: true, content: "choose A" }, { triggerTurn: true });
        } else await h.session.prompt("choose A");
        finishJob(ids[1], "completed", "C-FINISHED");
      });
    }, mode);
    const owner = h.session.sessionManager.getSessionId();
    await h.session.prompt("launch");
    expect(h.requests).toHaveLength(3);
    expect(hasActiveJobWait(owner)).toBe(true);
    expect(hasPendingJobWake(owner)).toBe(false);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toMatchObject([{ details: { endedJobIds: [ids[1]] } }]);
    finishJob(ids[0], "completed", "A-FINISHED");
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(4);
    expect(text(h, 4).match(/[AC]-FINISHED/g)).toEqual(["C-FINISHED", "A-FINISHED"]);
    expect(pendingJobOutcomes(owner).size).toBe(0);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(2);
  });
}

it("retains a matching wake queued behind a stale carrier", async () => {
  // Intent: invalidating the prior carrier must not delay a new target already at the same boundary.
  const ids: string[] = [];
  const h = await setup([launch, { text: "running" }, waitFor(ids), { text: "reviewed" }], pi => {
    registerManagedJobHarness(pi, ids);
    pi.on("agent_settled", async () => {
      if (h.requests.length !== 2) return;
      await h.session.prompt("choose A");
      finishJob(ids[1], "completed", "OLD-C");
    });
    pi.on("tool_execution_end", event => {
      if (event.toolName === "job_wait") finishJob(ids[0], "completed", "NEW-A");
    });
  }, "tui");
  await h.session.prompt("launch");
  expect(h.requests).toHaveLength(4);
  expect(text(h, 4).match(/OLD-C|NEW-A/g)).toEqual(["OLD-C", "NEW-A"]);
  expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(2);
});

it.each(["print", "json", "tui", "rpc"] as const)("drains a follow-up from agent_end on the very next %s request", async mode => {
  // Intent: after the native queue poll, even if the target released the hold, no bare wait continuation may run.
  const ids: string[] = [];
  const finite = mode === "print" || mode === "json";
  const h = await setup([launch, waitFor(ids), { text: "answered" }], pi => {
    registerManagedJobHarness(pi, ids);
    pi.on("agent_end", async () => {
      if (h.requests.length === 2) await h.session.followUp("LATE-FOLLOW");
    });
  }, mode);
  const owner = h.session.sessionManager.getSessionId();
  const agent = h.session.agent as unknown as { createLoopConfig?: unknown };
  const loopConfig = agent.createLoopConfig;
  const run = h.session.prompt("launch");
  if (finite) {
    await expect.poll(() => jobRegistry.isWaiting(owner)).toBe(true);
    finishJob(ids[1], "completed", "QUIET-C");
    finishJob(ids[0], "completed", "TARGET-A");
  }
  await run;
  expect(text(h, 3).match(/LATE-FOLLOW/g)).toEqual(["LATE-FOLLOW"]);
  if (finite) expect(text(h, 3).match(/QUIET-C|TARGET-A|LATE-FOLLOW/g)).toEqual(["QUIET-C", "TARGET-A", "LATE-FOLLOW"]);
  expect(h.requests).toHaveLength(3);
  expect(h.session.pendingMessageCount).toBe(0);
  expect(agent.createLoopConfig).toBe(loopConfig);
  expect(hasActiveJobWait(owner)).toBe(false);
});

it("honors a queue clear and an input arriving as late as agent_before_settle", async () => {
  // Intent: neither an undelivered input nor a stale continuation may consume a later selection.
  const ids: string[] = [];
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const h = await setup([launch, waitFor(ids), waitFor(ids), { text: "answered" }], pi => {
    registerManagedJobHarness(pi, ids);
    pi.on("agent_end", async () => {
      if (h.requests.length !== 2) return;
      await h.session.followUp("RETRACTED");
      h.session.clearQueue();
    });
    pi.on("agent_before_settle", async () => {
      if (h.requests.length === 3) await h.session.followUp("AT-SETTLE", [{ type: "image", data: pixel, mimeType: "image/png" }]);
    });
  }, "rpc");
  const owner = h.session.sessionManager.getSessionId();
  await h.session.prompt("launch");
  expect(h.requests).toHaveLength(2);
  expect(hasActiveJobWait(owner)).toBe(true);
  await h.session.prompt("wait again");
  expect(h.requests).toHaveLength(4);
  expect(text(h, 4).match(/RETRACTED|AT-SETTLE/g)).toEqual(["AT-SETTLE"]);
  expect(h.session.messages.at(-2)).toMatchObject({ role: "user", content: [
    { type: "text", text: "AT-SETTLE" }, { type: "image", mimeType: "image/png" },
  ] });
  expect(hasActiveJobWait(owner)).toBe(false);
});

it.each(["one-at-a-time", "all"] as const)("preserves native follow-up mode %s and steer precedence", async mode => {
  // Intent: Pi, not the extension, selects the exact messages and commits them once; steer still takes priority.
  const ids: string[] = [];
  const h = await setup([launch, waitFor(ids), { text: "answer" }, { text: "answer" }, { text: "answer" }], pi => {
    registerManagedJobHarness(pi, ids);
    pi.on("agent_end", async () => {
      if (h.requests.length !== 2) return;
      await h.session.followUp("FOLLOW-ONE");
      await h.session.followUp("FOLLOW-TWO");
      await h.session.steer("STEER-FIRST");
    });
  }, "tui");
  h.session.agent.followUpMode = mode;
  await h.session.prompt("go");
  expect(text(h, 3)).toContain("STEER-FIRST");
  expect(text(h, 3)).not.toContain("FOLLOW-ONE");
  expect(h.requests).toHaveLength(mode === "all" ? 4 : 5);
  expect(text(h, h.requests.length).match(/FOLLOW-ONE|FOLLOW-TWO/g)).toEqual(["FOLLOW-ONE", "FOLLOW-TWO"]);
});

it.each(["steer", "followUp"] as const)("notices custom %s in the agent-core queue during a finite hold", async deliverAs => {
  // Intent: a real custom trigger bypasses Pi's session queue_update; quiet and nextTurn messages must not wake us.
  const ids: string[] = [];
  const h = await setup([launch, waitFor(ids), { text: "custom answer" }, { text: "finished" }],
    pi => registerManagedJobHarness(pi, ids), deliverAs === "steer" ? "print" : "json");
  const owner = h.session.sessionManager.getSessionId();
  const run = h.session.prompt("launch");
  await expect.poll(() => jobRegistry.isWaiting(owner)).toBe(true);
  finishJob(ids[1], "completed", "QUIET-C");
  const note = { customType: "note", content: "QUIET-NOTE", display: true };
  await h.session.sendCustomMessage(note, { triggerTurn: false });
  await h.session.sendCustomMessage({ ...note, content: "NEXT-RUN" }, { deliverAs: "nextTurn" });
  await nextTask();
  expect(hasActiveJobWait(owner)).toBe(true);
  expect(h.requests).toHaveLength(2);
  await h.session.sendCustomMessage({ ...note, content: "TRIGGERED" }, { deliverAs, triggerTurn: true });
  await nextTask();
  const beforeTarget = h.requests.length;
  finishJob(ids[0], "completed", "TARGET-A");
  await run;
  expect(beforeTarget).toBe(3);
  expect(text(h, 3).match(/QUIET-C|TRIGGERED|TARGET-A|NEXT-RUN/g)).toEqual(["QUIET-C", "TRIGGERED"]);
  expect(text(h, 4)).toContain("TARGET-A");
  expect(h.requests).toHaveLength(4);
});

it("restores a working request hook on unbind and does not revive a stale hook beneath another wrapper", async () => {
  // Intent: the host hook belongs only to an attached delivery, not every observed Pi session.
  let ctx!: ExtensionContext;
  const h = await setup([{ text: "ok" }], pi => {
    pi.on("session_start", (_event, context) => { ctx = context; });
  });
  const { agent } = h.session;
  const original = agent.prepareRequest;
  const off = setBeforeWorkingRequestHook(ctx, () => false);
  expect(agent.prepareRequest).not.toBe(original);
  off();
  expect(agent.prepareRequest).toBe(original);
  let stale = 0;
  const remove = setBeforeWorkingRequestHook(ctx, () => { stale++; return false; });
  const wrapped = agent.prepareRequest!;
  const foreign: typeof wrapped = (request, signal) => wrapped.call(agent, request, signal);
  agent.prepareRequest = foreign;
  remove();
  const last = setBeforeWorkingRequestHook(ctx, () => false);
  remove();
  await h.session.prompt("hello");
  expect(stale).toBe(0);
  last();
  expect(agent.prepareRequest).toBe(foreign);
});
