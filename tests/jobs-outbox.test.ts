import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { finishJob, finishJobAfter, startJob, stopJobs } from "../src/jobs/control.js";
import { continueWithJobResults, detachSession, hasPendingJobWake, isJobWakePaused, pauseJobWake, pendingJobOutcomes, sendToSession } from "../src/jobs/delivery.js";
import { newJobId } from "../src/jobs/ids.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { registerJobsTools } from "../src/jobs/jobs-tool.js";
import { JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE, JOB_SNAPSHOT_ENTRY } from "../src/jobs/records.js";
import { observePiSessions } from "../src/pi-session.js";
import { DEPTH_ENTRY } from "../src/subagent/depth.js";
import { cleanups, customEntries, gate, setup, type Step } from "./support/offline-session.js";

observePiSessions();

async function fixture(
  steps: Step[],
  hooks?: (pi: ExtensionAPI) => void,
  mode: ExtensionContext["mode"] = "tui",
  pre?: (pi: ExtensionAPI) => void,
) {
  const ids: string[] = [];
  const h = await setup([{ toolCall: "shell" }, { text: "started" }, ...steps], (pi) => {
    pre?.(pi);
    registerJobSupport(pi);
    hooks?.(pi);
    pi.registerTool({
      name: "shell", label: "shell", description: "Start", parameters: Type.Object({}),
      async execute(_call, _params, _signal, _update, ctx) {
        const id = newJobId(), ownerSessionId = ctx.sessionManager.getSessionId();
        ids.push(id);
        const record = { id, kind: "shell" as const, summary: id };
        startJob({ ...record, ownerSessionId, rootSessionId: ownerSessionId, state: "running", startedAt: ids.length,
          command: id, workdir: ctx.cwd, outputPath: "test", pid: 12, deadlineAt: 0 }, { stop: async () => `STOP ${id}` });
        return { content: [{ type: "text", text: id }], details: { job: record } };
      },
    });
  }, mode);
  const owner = h.session.sessionManager.getSessionId();
  cleanups.push(async () => { detachSession(owner); await stopJobs(ids, "model"); });
  await h.session.prompt("start");
  return { ...h, owner, ids, id: ids[0], results: () => customEntries(h.session, JOB_RESULT_MESSAGE) };
}

it.each(["success", "abort", "failure", "prompt"])("delivers across manual compact: %s", async (scenario) => {
  // Intent: even without a session_compact event the first post-compact request sees the receipt exactly once.
  const reached = gate(), release = gate(), idle = gate();
  cleanups.push(release.open, idle.open);
  const h = await fixture([{ text: "summary" }, { text: "response" }], (pi) => {
    pi.on("session_before_compact", async () => { reached.open(); await release.wait; });
  });
  const wait = h.session.waitForIdle.bind(h.session);
  const compact = h.session.compact();
  await reached.wait;
  const spy = vi.spyOn(h.session, "waitForIdle").mockImplementation(async () => { await wait(); await idle.wait; });
  if (scenario === "failure") vi.spyOn(h.session.sessionManager, "appendCompaction").mockImplementationOnce(() => { throw Error("write failed"); });
  finishJob(h.id, "completed", "DURING COMPACT");
  sendToSession(h.owner, { text: "quiet", customType: "test", endedJobIds: [] }, { wake: false });
  if (scenario === "abort") h.session.abortCompaction();
  release.open();
  // Pi 1.2 propagates the signal's DOMException from summary generation instead of translating it.
  if (scenario === "abort" && VERSION === "1.2.0") await expect(compact).rejects.toMatchObject({ name: "AbortError" });
  else if (scenario === "abort") await expect(compact).rejects.toThrow(/cancelled/);
  else if (scenario === "failure") await expect(compact).rejects.toThrow("write failed");
  else await compact;
  if (scenario === "prompt") await h.session.prompt("beat idle");
  idle.open();
  expect(spy).toHaveBeenCalledTimes(1);
  await spy.mock.results[0].value;
  await wait();
  expect(h.results()).toHaveLength(1);
  expect(h.session.sessionManager.getBranch().some(e => e.type === "custom" && e.customType === JOB_SNAPSHOT_ENTRY)).toBe(false);
  if (scenario === "prompt") {
    expect(h.requests).toHaveLength(4);
    expect(JSON.stringify(h.requests.at(-1)?.messages.at(-1))).toContain("beat idle");
  }
  expect(JSON.stringify(h.requests.at(-1))).toContain("DURING COMPACT");
  expect(h.requests.filter(r => JSON.stringify(r).includes("DURING COMPACT"))).toHaveLength(1);
  expect(isJobWakePaused(h.owner)).toBe(false);
});

it("pauses immediately on stop-all and records mixed natural, cancelled and late batches once without waking", async () => {
  // Intent: unlike single x or Esc on a panel, X pauses root wake synchronously; an in-flight non-job
  // turn may finish normally, while queued/mixed/late receipts never start a wake Run before fresh input.
  const blocker = gate();
  cleanups.push(blocker.open);
  const h = await fixture([
    { toolCall: "shell" }, { text: "two" },
    { wait: blocker.wait, text: "blocking X done" }, { text: "manual reply" },
  ]);
  await h.session.prompt("second");
  expect(h.ids).toHaveLength(2);
  expect(h.requests).toHaveLength(4);

  const xRun = h.session.sendCustomMessage({ customType: "other-ext", content: "BLOCKING X", display: false }, { triggerTurn: true });
  await expect.poll(() => h.requests.length).toBe(5);
  expect(finishJob(h.ids[0], "completed", "MIXED NATURAL A")).toBe(true);
  pauseJobWake(h.owner);
  await stopJobs([h.ids[1]], "user", "jobs_panel");
  sendToSession(h.owner, { customType: JOB_RESULT_MESSAGE, text: "MIXED LATE B", endedJobIds: [] }, { wake: true });

  expect(isJobWakePaused(h.owner)).toBe(true);
  expect(hasPendingJobWake(h.owner)).toBe(false);
  expect(h.requests).toHaveLength(5);
  blocker.open();
  await Promise.all([xRun, h.session.waitForIdle()]);

  expect(h.requests).toHaveLength(5);
  const endedIds = h.results().flatMap((entry) =>
    ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
  expect(endedIds.sort()).toEqual([h.ids[0], h.ids[1]].sort());
  expect(h.results().filter(entry => JSON.stringify(entry).includes("MIXED LATE B"))).toHaveLength(1);
  expect(pendingJobOutcomes(h.owner).size).toBe(0);

  await h.session.prompt("manual");
  expect(isJobWakePaused(h.owner)).toBe(false);
  expect(h.requests).toHaveLength(6);
  const request = JSON.stringify(h.requests[5]);
  expect(request).toContain("manual");
  expect(request).toContain("MIXED NATURAL A");
  expect(request).toContain("MIXED LATE B");
  expect(request.match(/MIXED LATE B/g)).toHaveLength(1);
});

it.each(["queued", "settling"])("defers a %s wake across the interrupt at the start of manual compact", async phase => {
  // Intent: Pi reports an aborted Run before it emits compaction_start. Do not lose or prematurely wake its receipt.
  const h = await fixture([{ block: true }, { text: "summary" }, { text: "after compact" }]);
  const run = h.session.prompt("still working");
  await expect.poll(() => h.requests.length).toBe(3);
  if (phase === "queued") finishJob(h.id, "completed", "ABORT GAP");
  else h.pi.on("agent_settled", event => { if (event.aborted) finishJob(h.id, "completed", "ABORT GAP"); });
  await h.session.compact();
  await run;
  await h.session.waitForIdle();
  expect(h.requests).toHaveLength(5);
  expect(JSON.stringify(h.requests[3])).not.toContain("ABORT GAP");
  expect(JSON.stringify(h.requests[4])).toContain("ABORT GAP");
  expect(h.results()).toMatchObject([{ details: { jobs: [{ outcome: "completed" }] } }]);
});

it.each(["pending", "settled"])("does not undo a prior %s interrupt on a later compact", async phase => {
  // Intent: compact itself neither arms nor disarms automatic delivery, even if abort hasn't settled.
  const h = await fixture([{ block: true }, { text: "summary" }, { text: "next" }]);
  const run = h.session.prompt("interrupt");
  await expect.poll(() => h.requests.length).toBe(3);
  const abort = h.session.abort();
  if (phase === "settled") await abort;
  await Promise.all([h.session.compact(), run, abort]);
  expect(finishJob(h.id, "timed_out", "QUIET TIMEOUT")).toBe(true);
  await h.session.waitForIdle();
  expect(h.requests).toHaveLength(4);
  await h.session.prompt("read it");
  expect(JSON.stringify(h.requests[4])).toContain("QUIET TIMEOUT");
});

it.each(["cancel", "abort", "replace"])("does not lose or leak results on navigation: %s", async (scenario) => {
  // Intent: cancellation has no session_tree; an old idle callback must not read a replacement binding.
  const reached = gate(), release = gate();
  cleanups.push(release.open);
  const h = await fixture([{ text: "next" }, { text: "summary" }, { text: "done" }], (pi) => {
    pi.on("session_before_tree", async () => { reached.open(); await release.wait; return { cancel: scenario !== "abort" }; });
  });
  const target = h.session.sessionManager.getLeafId()!;
  await h.session.prompt("more");
  const spy = vi.spyOn(h.session, "waitForIdle");
  const nav = h.session.navigateTree(target, { summarize: scenario === "abort" });
  await reached.wait;
  finishJob(h.id, "completed", "NAVIGATION");
  if (scenario === "abort") h.session.abortBranchSummary();
  if (scenario === "replace") await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
  release.open();
  if (scenario === "abort" && VERSION === "1.2.0") await expect(nav).rejects.toMatchObject({ name: "AbortError" });
  else expect((await nav).cancelled).toBe(true);
  expect(spy).toHaveBeenCalledTimes(1);
  await spy.mock.results[0].value;
  await h.session.waitForIdle();
  expect(h.results()).toHaveLength(scenario === "replace" ? 0 : 1);
  expect(hasPendingJobWake(h.owner)).toBe(false);
});

it("rebuilds combined results and reconciles pending IDs on the selected branch", async () => {
  // Intent: only the retained job ends here; returning to the old path yields one lost reminder.
  const reached = gate(), release = gate();
  cleanups.push(release.open);
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "resume" }, { text: "back" }], (pi) => {
    pi.on("session_before_tree", async () => { reached.open(); await release.wait; });
  });
  const target = h.session.sessionManager.getLeafId()!;
  await h.session.prompt("second");
  const old = h.session.sessionManager.getLeafId()!;
  const spy = vi.spyOn(h.session, "waitForIdle");
  const nav = h.session.navigateTree(target);
  await reached.wait;
  await stopJobs(h.ids, "user", "jobs_panel");
  release.open();
  await nav;
  await spy.mock.results[0].value;
  expect(h.results()).toMatchObject([{ details: { endedJobIds: [h.id], jobs: [{ id: h.id }] } }]);
  expect(JSON.stringify(h.results())).not.toContain(h.ids[1]);
  await h.session.prompt("resume");
  expect(customEntries(h.session, JOB_REMINDER_MESSAGE)).toHaveLength(0);
  await h.session.navigateTree(old);
  await h.session.prompt("back");
  expect(customEntries(h.session, JOB_REMINDER_MESSAGE)).toMatchObject([{ details: { endedJobIds: h.ids } }]);
});

it("coalesces an additional result after the settlement handler into the deferred wake", async () => {
  // Intent: the first wake is scheduled but not yet running; another receipt must join its first request.
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "continue" }]);
  const pending: boolean[] = [];
  h.pi.on("agent_settled", () => {
    if (pending.length) return;
    finishJob(h.id, "completed", "FIRST LATE");
    pending.push(hasPendingJobWake(h.owner));
    finishJob(h.ids[1], "completed", "SECOND LATE");
  });
  await h.session.prompt("second");
  expect(pending).toEqual([true]);
  expect(h.requests).toHaveLength(5);
  expect(h.results()).toHaveLength(2);
  expect(JSON.stringify(h.requests[4].messages.slice(-2))).toContain("FIRST LATE");
  expect(JSON.stringify(h.requests[4].messages.slice(-2))).toContain("SECOND LATE");
  expect(hasPendingJobWake(h.owner)).toBe(false);
});

it("recognizes an ended job before its receipt reaches the next boundary", async () => {
  // Intent: a model can race the last exit during a tool call. Never report the queued result as unknown.
  const h = await fixture([{ toolCall: "cancelDuringTurn" }, { text: "done" }], pi => {
    registerJobsTools(pi);
    pi.registerTool({
      name: "cancelDuringTurn", label: "cancel", description: "cancel", parameters: Type.Object({}),
      async execute(_call, _params, _signal, _update, ctx) {
        finishJob(h.id, "timed_out", "TIMEOUT RECEIPT");
        const result = await ctx.executeTool("job_cancel", { ids: [h.id] });
        return result.result;
      },
    });
  });
  await h.session.prompt("cancel");
  expect(JSON.stringify(h.requests.at(-1)?.messages.slice(-2))).toContain("timed out before cancellation. Its result is pending delivery.");
  expect(h.results()).toMatchObject([{ content: expect.stringContaining("TIMEOUT RECEIPT") }]);
});

it("reports an unconfirmed stop as an error both before and after receipt delivery", async () => {
  // Intent: a racing or repeated cancel must neither hide the cleanup failure nor claim a second stop.
  const ids: string[] = [];
  const cancel = { toolCall: "job_cancel", args: { ids } };
  const h = await fixture([cancel, { text: "noted" }, cancel, { text: "done" }], registerJobsTools);
  ids.push(h.id);
  h.pi.on("tool_call", async event => {
    if (event.toolName !== "job_cancel") return;
    const job = jobRegistry.get(h.id);
    if (!job) return;
    finishJobAfter(h.id, "timed_out", async () => { throw Error("cleanup failed"); });
    await job.ending!.done;
  });
  await h.session.prompt("cancel");
  await h.session.prompt("cancel again");
  const replies = h.session.messages.filter(m => m.role === "toolResult" && m.toolName === "job_cancel");
  expect(replies).toMatchObject(["A receipt is pending.", "No further result is expected."].map(delivery => ({
    content: [{ text: `- ${h.id}: stop unconfirmed. ${delivery}` }], isError: true, details: { endedJobIds: [] },
  })));
  expect(h.results()).toHaveLength(1);
});

it("retries a replaced draft and ignores a duplicate after commit", async () => {
  // Intent: a later handler can drop drafts; only actual branch records count as confirmation.
  const h = await fixture([{ text: "next" }, { text: "answer" }]);
  let once = true;
  h.pi.on("turn_end", () => { if (once) finishJob(h.id, "completed", "RETRY"); });
  h.pi.on("agent_before_settle", () => {
    if (!once) return;
    once = false;
    return { entries: [], continue: false };
  });
  await h.session.prompt("next");
  expect(h.results()).toHaveLength(1);
  sendToSession(h.owner, { text: "duplicate", customType: JOB_RESULT_MESSAGE, endedJobIds: [h.id] }, { wake: true });
  await h.session.waitForIdle();
  expect(h.results()).toHaveLength(1);
  expect(h.requests).toHaveLength(4);
});

it.each(["close", "abort"])("suppresses a natural winner during %s cleanup", async (scenario) => {
  // Intent: an earlier completion claim keeps its result but cannot restart the outgoing or aborted session.
  const release = gate();
  cleanups.push(release.open);
  const h = await fixture([{ block: true }]);
  const run = scenario === "abort" ? h.session.prompt("interrupt") : undefined;
  if (run) await expect.poll(() => h.requests.length).toBe(3);
  finishJobAfter(h.id, "completed", async () => { await release.wait; return "LATE WINNER"; });
  const ending = jobRegistry.get(h.id)!.ending!.done;
  const stopping = run ? h.session.abort() : h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
  if (run) await expect.poll(() => h.session.isIdle).toBe(true);
  release.open();
  await Promise.all([run, stopping, ending]);
  expect(h.results()).toMatchObject([{ content: expect.stringContaining("LATE WINNER") }]);
  expect(h.requests).toHaveLength(run ? 3 : 2);
});

it("does not treat child dispose as process exit", async () => {
  // Intent: the child must request confirmed cleanup, not propagate the root-only quit optimization.
  const h = await fixture([]);
  h.session.sessionManager.appendCustomEntry(DEPTH_ENTRY, { depth: 2 });
  await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  expect(h.results()).toMatchObject([{ details: { reason: "owner_stopped" } }]);
});

it("keeps a failed idle wake until the next safe startup", async () => {
  // Intent: a failed trigger is not a commit; retry it once as context on the next user Run.
  const h = await fixture([{ text: "done" }]);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  vi.spyOn(h.session, "sendCustomMessage").mockRejectedValueOnce(Error("send failed"));
  finishJob(h.id, "completed", "RETAINED");
  await Promise.resolve();
  expect(error).toHaveBeenCalledWith(expect.stringContaining("send failed"));
  expect(h.results()).toHaveLength(0);
  expect(hasPendingJobWake(h.owner)).toBe(true);
  await h.session.prompt("retry");
  expect(h.results()).toHaveLength(1);
  expect(JSON.stringify(h.requests[2].messages.slice(-2))).toContain("RETAINED");
  expect(hasPendingJobWake(h.owner)).toBe(false);
});

it("retries interrupted job results as quiet appends, not as wakes", async () => {
  // Intent: retry a failed quiet write while idle, not inside Pi's next user Run preparation.
  const h = await fixture([{ block: true }, { text: "retry" }]);
  const run = h.session.prompt("interrupt");
  await expect.poll(() => h.requests.length).toBe(3);
  await h.session.abort();
  await run;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const append = vi.spyOn(h.session.sessionManager, "appendCustomMessageEntry").mockImplementationOnce(() => { throw Error("temporary write failure"); });
  finishJob(h.id, "failed", "QUIET RETRY");
  await h.session.waitForIdle();
  expect(append).toHaveBeenCalledTimes(2);
  expect(h.results()).toHaveLength(1);
  expect(h.requests).toHaveLength(3);
  await h.session.prompt("read result");
  expect(JSON.stringify(h.requests[3]).split("QUIET RETRY")).toHaveLength(2);
  expect(error).not.toHaveBeenCalled();
});

it("reports repeated quiet write failure, without an automatic run or duplicate", async () => {
  // Intent: rejected SDK appends are retried at a safe boundary, not in an unbounded wake loop.
  const h = await fixture([{ text: "retry" }]);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const append = vi.spyOn(h.session.sessionManager, "appendCustomMessageEntry").mockImplementation(() => { throw Error("disk full"); });
  await stopJobs([h.id], "user", "jobs_panel");
  await h.session.prompt("retry");
  expect(error).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  expect(append).toHaveBeenCalledTimes(2);
  expect(h.results()).toHaveLength(0);
  expect(h.requests).toHaveLength(3);
  expect(hasPendingJobWake(h.owner)).toBe(false);
});

it("hands a late child wake to the runner", async () => {
  // Intent: late results must not race steer by starting the old role from agent_settled.
  const h = await fixture([{ text: "child reply" }]);
  h.session.sessionManager.appendCustomEntry(DEPTH_ENTRY, { depth: 2 });
  await h.session.extensionRunner.emit({ type: "session_start", reason: "startup" });
  finishJob(h.id, "completed", "LATE CHILD");
  expect(h.session.isIdle).toBe(true);
  expect(hasPendingJobWake(h.owner)).toBe(true);
  expect(await continueWithJobResults(h.owner)).toBe(true);
  expect(await continueWithJobResults(h.owner)).toBe(false);
  expect(h.requests).toHaveLength(3);
  expect(h.results()).toHaveLength(1);
});

it("recovers when a deferred agent_settled wake fails before before_agent_start so later results wake without user input", async () => {
  // Intent: H3 repro — a deferred wake that fails during _prepareRun before before_agent_start must release
  // wakePending when the outer _emitAgentSettled() rejects, letting a subsequent job wake normally with each ID once.
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "handled both" }]);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const injected = new Error("deferred prepare failed");
  let failOnce = true;
  let settledOnce = false;
  const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
  const originalCheck = sessionInternal._checkCompaction;
  vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (settledOnce && failOnce) {
      failOnce = false;
      throw injected;
    }
    return originalCheck.apply(this, args);
  });
  h.pi.on("agent_settled", () => {
    if (settledOnce) return;
    settledOnce = true;
    finishJob(h.id, "completed", "FIRST DEFERRED");
  });

  await expect(h.session.prompt("second")).rejects.toBe(injected);
  expect(h.session.isIdle).toBe(true);
  expect(h.results()).toHaveLength(0);
  expect(h.requests).toHaveLength(4);

  // Second job completes while idle with NO user input: must wake and deliver both receipts once each.
  expect(finishJob(h.ids[1], "completed", "SECOND AFTER FAILURE")).toBe(true);
  await expect.poll(() => h.requests.length).toBe(5);
  await h.session.waitForIdle();

  expect(h.results()).toHaveLength(2);
  const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
  expect(endedIds).toEqual([h.id, h.ids[1]]);
  const lastReq = JSON.stringify(h.requests[4]);
  expect(lastReq).toContain("FIRST DEFERRED");
  expect(lastReq).toContain("SECOND AFTER FAILURE");
  expect(hasPendingJobWake(h.owner)).toBe(false);
});

it("keeps deferred wake pending across an earlier deferred extension action and its nested settlement without duplicating", async () => {
  // Intent: an earlier extension's deferred action fires before_agent_start, resolves waitForIdle(),
  // and completes an inner _emitAgentSettled(); none of those may clear or duplicate our still-queued wake.
  const pendingAtStart: boolean[] = [];
  const pendingAtSettle: boolean[] = [];
  let armed = false;
  let triggered = false;
  let extStarts = 0;
  const h = await fixture([{ text: "initial" }, { text: "earlier ext" }, { text: "job wake" }], (pi) => {
    pi.on("agent_settled", () => {
      if (!armed) return;
      if (!triggered) {
        triggered = true;
        // Queued BEFORE our receipt in Pi's deferred settled actions.
        void h.session.sendCustomMessage({ customType: "other-ext", content: "EARLIER EXT", display: false }, { triggerTurn: true });
        finishJob(h.id, "completed", "DEFERRED AFTER EXT");
        return;
      }
      pendingAtSettle.push(hasPendingJobWake(h.owner));
    });
    pi.on("before_agent_start", () => {
      if (!triggered) return;
      extStarts += 1;
      pendingAtStart.push(hasPendingJobWake(h.owner));
    });
  });

  armed = true;
  await h.session.prompt("go");
  await h.session.waitForIdle();

  expect(extStarts).toBe(2);
  // First start is the unrelated extension action: our wake must still be tracked as pending.
  expect(pendingAtStart[0]).toBe(true);
  // Inner settlement after the earlier extension finishes still precedes our queued wake; final settlement clears it.
  expect(pendingAtSettle).toEqual([true, false]);
  expect(h.requests).toHaveLength(5);
  expect(h.results()).toHaveLength(1);
  expect(JSON.stringify(h.requests[4])).toContain("DEFERRED AFTER EXT");
  expect(hasPendingJobWake(h.owner)).toBe(false);
});

it("releases wakePending when an earlier deferred action rejects and skips our queued wake", async () => {
  // Intent: if an earlier deferred action fails, Pi aborts the deferred loop without invoking our wake;
  // outer _emitAgentSettled() rejection must release wakePending so later results still wake without user input.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const earlierFailure = new Error("earlier deferred action failed");
  let armed = false;
  let queued = false;
  let failEarlier = false;
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "recovered" }], (pi) => {
    pi.on("agent_settled", () => {
      if (!armed || queued || h.ids.length < 2) return;
      queued = true;
      failEarlier = true;
      void h.session.sendCustomMessage({ customType: "other-ext", content: "FAILING EXT", display: false }, { triggerTurn: true });
      finishJob(h.id, "completed", "SKIPPED WAKE");
    });
  });
  const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
  const originalCheck = sessionInternal._checkCompaction;
  vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (failEarlier) {
      failEarlier = false;
      throw earlierFailure;
    }
    return originalCheck.apply(this, args);
  });

  armed = true;
  await expect(h.session.prompt("second")).rejects.toBe(earlierFailure);
  expect(h.session.isIdle).toBe(true);
  expect(h.results()).toHaveLength(0);

  expect(finishJob(h.ids[1], "completed", "NEXT RESULT")).toBe(true);
  await expect.poll(() => h.requests.length).toBe(5);
  await h.session.waitForIdle();

  expect(h.results()).toHaveLength(2);
  const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
  expect(endedIds).toEqual([h.id, h.ids[1]]);
  expect(hasPendingJobWake(h.owner)).toBe(false);
});

it("does not duplicate a receipt when failure occurs after the receipt is already committed", async () => {
  // Intent: once the receipt is committed to the branch, a later deferred action failure must not re-send or duplicate it.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const laterFailure = new Error("after commit failure");
  let queued = false;
  let failNext = false;
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "first handled" }, { text: "second handled" }]);
  h.pi.on("agent_settled", () => {
    if (queued || h.ids.length < 2) return;
    queued = true;
    finishJob(h.id, "completed", "COMMITTED FIRST");
    // Queue a failing deferred action AFTER our wake.
    void h.session.sendCustomMessage({ customType: "after-ext", content: "AFTER", display: false }, { triggerTurn: true });
  });
  const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
  const originalCheck = sessionInternal._checkCompaction;
  vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (failNext) {
      failNext = false;
      throw laterFailure;
    }
    const result = await originalCheck.apply(this, args);
    if (queued && h.results().length === 0) failNext = true;
    return result;
  });

  await expect(h.session.prompt("second")).rejects.toBe(laterFailure);
  expect(h.results()).toHaveLength(1);
  expect(hasPendingJobWake(h.owner)).toBe(false);

  expect(finishJob(h.ids[1], "completed", "SECOND JOB")).toBe(true);
  await expect.poll(() => h.requests.length).toBe(6);
  await h.session.waitForIdle();

  const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
  expect(endedIds).toEqual([h.id, h.ids[1]]);
});

it("flushes an uncommitted receipt quietly on shutdown after both draft replacement and deferred wake failure", async () => {
  // Intent: even if a draft was replaced and the subsequent deferred wake failed before commit,
  // shutdown still persists the receipt quietly once before detaching.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const injected = new Error("startup failed");
  let replacedOnce = true;
  let failOnce = false;
  const h = await fixture([{ text: "next" }]);
  h.pi.on("turn_end", () => {
    if (replacedOnce) finishJob(h.id, "completed", "PERSIST ON SHUTDOWN");
  });
  h.pi.on("agent_before_settle", () => {
    if (!replacedOnce) return;
    replacedOnce = false;
    failOnce = true;
    return { entries: [], continue: false };
  });
  const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
  const originalCheck = sessionInternal._checkCompaction;
  vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (failOnce) {
      failOnce = false;
      throw injected;
    }
    return originalCheck.apply(this, args);
  });

  await expect(h.session.prompt("next")).rejects.toBe(injected);
  expect(h.results()).toHaveLength(0);

  await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  expect(h.results()).toEqual([
    expect.objectContaining({
      content: expect.stringContaining("PERSIST ON SHUTDOWN"),
      details: expect.objectContaining({ endedJobIds: [h.id] }),
    }),
  ]);
});

it("handles user preemption, branch switch, and manual compact cleanly after a deferred wake failure", async () => {
  // Intent: after a deferred wake fails before commit, a user prompt delivers the retained receipt once,
  // branch navigation away from its start drops it, and manual compact writes quietly without spin-waking.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });

  // 1. User preemption delivers the retained receipt once.
  {
    const h = await fixture([{ text: "next" }, { text: "preempted" }]);
    let failOnce = false;
    let settled = false;
    const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
    const orig = sessionInternal._checkCompaction;
    vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (failOnce) { failOnce = false; throw new Error("prep fail 1"); }
      return orig.apply(this, args);
    });
    h.pi.on("agent_settled", () => {
      if (settled) return;
      settled = true;
      failOnce = true;
      finishJob(h.id, "completed", "USER PREEMPT RECEIPT");
    });
    await expect(h.session.prompt("next")).rejects.toThrow("prep fail 1");
    expect(h.results()).toHaveLength(0);
    await h.session.prompt("user preempt");
    expect(h.results()).toHaveLength(1);
    expect(JSON.stringify(h.requests.at(-1))).toContain("USER PREEMPT RECEIPT");
    expect(hasPendingJobWake(h.owner)).toBe(false);
  }

  // 2. Branch switch before the job start drops the retained receipt.
  {
    const h = await fixture([{ text: "next" }]);
    const rootEntry = h.session.sessionManager.getBranch()[0]!;
    let failOnce = false;
    let settled = false;
    const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
    const orig = sessionInternal._checkCompaction;
    vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (failOnce) { failOnce = false; throw new Error("prep fail 2"); }
      return orig.apply(this, args);
    });
    h.pi.on("agent_settled", () => {
      if (settled) return;
      settled = true;
      failOnce = true;
      finishJob(h.id, "completed", "BRANCH DROPPED");
    });
    await expect(h.session.prompt("next")).rejects.toThrow("prep fail 2");
    expect(hasPendingJobWake(h.owner)).toBe(true);
    await h.session.navigateTree(rootEntry.id, { summarize: false });
    await h.session.prompt("on root");
    expect(h.results()).toHaveLength(0);
    expect(hasPendingJobWake(h.owner)).toBe(false);
  }

  // 3. Manual compact with a failed wake does not spin-wake.
  {
    const h = await fixture([{ text: "next" }, { text: "summary" }, { text: "summary2" }]);
    let failOnce = false;
    let settled = false;
    const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
    const orig = sessionInternal._checkCompaction;
    vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (failOnce) { failOnce = false; throw new Error("prep fail 3"); }
      return orig.apply(this, args);
    });
    h.pi.on("agent_settled", () => {
      if (settled) return;
      settled = true;
      failOnce = true;
      finishJob(h.id, "completed", "NO SPIN COMPACT");
    });
    await expect(h.session.prompt("next")).rejects.toThrow("prep fail 3");
    const reqBeforeCompact = h.requests.length;
    await h.session.compact();
    await h.session.waitForIdle();
    // Only compaction summary call(s) occurred; no extra wake run for the failed receipt.
    expect(h.requests.slice(reqBeforeCompact).every((req) => !JSON.stringify(req).includes("NO SPIN COMPACT"))).toBe(true);
  }
});

it("degrades safely without duplicating when the host does not expose _emitAgentSettled", async () => {
  // Intent: on an unsupported Pi host without _emitAgentSettled, synchronous deferred wake still
  // commits once and does not prematurely clear wakePending when sendCustomMessage resolves immediately.
  const h = await fixture([{ text: "initial" }, { text: "woken" }]);
  const proto = Object.getPrototypeOf(h.session) as { _emitAgentSettled?: unknown };
  const saved = proto._emitAgentSettled;
  try {
    // Re-run session_start while _emitAgentSettled is hidden so observeAgentSettled returns undefined.
    proto._emitAgentSettled = undefined;
    await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
  } finally {
    proto._emitAgentSettled = saved;
  }
  let fired = false;
  h.pi.on("agent_settled", () => {
    if (fired) return;
    fired = true;
    finishJob(h.id, "completed", "DEGRADED HOST RECEIPT");
  });

  await h.session.prompt("go");
  await h.session.waitForIdle();

  expect(h.results()).toHaveLength(1);
  expect(JSON.stringify(h.requests.at(-1))).toContain("DEGRADED HOST RECEIPT");
  expect(hasPendingJobWake(h.owner)).toBe(false);
});

it.each(["tui", "rpc"] as const)("reschedules a receipt arriving before a deferred agent_settled wake fails (%s)", async (mode) => {
  // Intent: P0-3 repro — when job B finishes before job A's deferred settlement wake fails, releasing
  // wakePending must reschedule B so A and B both commit and reach the model once with no extra turns.
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "handled both" }], undefined, mode);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const injected = new Error("deferred prepare failed with B queued");
  let failOnce = true;
  let settledOnce = false;
  const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
  const originalCheck = sessionInternal._checkCompaction;
  vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (settledOnce && failOnce) {
      failOnce = false;
      expect(finishJob(h.ids[1], "completed", "SECOND BEFORE FAILURE")).toBe(true);
      throw injected;
    }
    return originalCheck.apply(this, args);
  });
  h.pi.on("agent_settled", () => {
    if (settledOnce || h.ids.length < 2) return;
    settledOnce = true;
    expect(finishJob(h.id, "completed", "FIRST DEFERRED FAIL")).toBe(true);
  });

  await expect(h.session.prompt("second")).rejects.toBe(injected);
  await expect.poll(() => h.requests.length).toBe(5);
  await h.session.waitForIdle();

  expect(error).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenCalledWith(expect.stringContaining("deferred prepare failed with B queued"));
  expect(jobRegistry.owned(h.owner)).toHaveLength(0);
  expect(h.session.isIdle).toBe(true);
  expect(pendingJobOutcomes(h.owner).size).toBe(0);
  expect(hasPendingJobWake(h.owner)).toBe(false);
  expect(h.results()).toHaveLength(2);
  const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
  expect(endedIds).toEqual([h.id, h.ids[1]]);
  const lastReq = JSON.stringify(h.requests[4]);
  expect(lastReq).toContain("FIRST DEFERRED FAIL");
  expect(lastReq).toContain("SECOND BEFORE FAILURE");
  expect(h.requests).toHaveLength(5);
});

it("reschedules a receipt arriving before an earlier deferred action rejects and skips our queued wake", async () => {
  // Intent: when an earlier deferred extension action fails after B completes, releasing wakePending
  // for our skipped wake A must schedule B without waiting for user input.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const earlierFailure = new Error("earlier deferred failure with B queued");
  let armed = false;
  let queued = false;
  let failEarlier = false;
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "recovered both" }], (pi) => {
    pi.on("agent_settled", () => {
      if (!armed || queued || h.ids.length < 2) return;
      queued = true;
      failEarlier = true;
      void h.session.sendCustomMessage({ customType: "other-ext", content: "FAILING EXT", display: false }, { triggerTurn: true });
      expect(finishJob(h.id, "completed", "SKIPPED WAKE A")).toBe(true);
    });
  });
  const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
  const originalCheck = sessionInternal._checkCompaction;
  vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (failEarlier) {
      failEarlier = false;
      expect(finishJob(h.ids[1], "completed", "ARRIVED BEFORE EARLIER FAILURE")).toBe(true);
      throw earlierFailure;
    }
    return originalCheck.apply(this, args);
  });

  armed = true;
  await expect(h.session.prompt("second")).rejects.toBe(earlierFailure);
  await expect.poll(() => h.requests.length).toBe(5);
  await h.session.waitForIdle();

  expect(jobRegistry.owned(h.owner)).toHaveLength(0);
  expect(h.session.isIdle).toBe(true);
  expect(pendingJobOutcomes(h.owner).size).toBe(0);
  expect(hasPendingJobWake(h.owner)).toBe(false);
  const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
  expect(endedIds).toEqual([h.id, h.ids[1]]);
  const lastReq = JSON.stringify(h.requests[4]);
  expect(lastReq).toContain("SKIPPED WAKE A");
  expect(lastReq).toContain("ARRIVED BEFORE EARLIER FAILURE");
  expect(h.requests).toHaveLength(5);
});

it("reschedules a receipt arriving before a direct idle wake fails without spinning when the retry also fails", async () => {
  // Intent: direct idle send failures must also reschedule B if B arrived while A's wake was pending,
  // and must never spin-retry if B's wake also fails or when only a failed wake / quiet receipt remains.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });

  // 1. Direct idle wake failure with B arriving before A fails -> single recovery turn delivers both.
  {
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "direct recovered" }]);
    await h.session.prompt("second");
    const entered = gate();
    const release = gate();
    cleanups.push(release.open);
    const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
    const originalCheck = sessionInternal._checkCompaction;
    let failOnce = true;
    vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (failOnce) {
        failOnce = false;
        entered.open();
        await release.wait;
        throw new Error("direct idle prepare failed");
      }
      return originalCheck.apply(this, args);
    });

    expect(finishJob(h.id, "completed", "DIRECT FAIL A")).toBe(true);
    await entered.wait;
    expect(finishJob(h.ids[1], "completed", "DIRECT ARRIVED B")).toBe(true);
    release.open();

    await expect.poll(() => h.requests.length).toBe(5);
    await h.session.waitForIdle();

    expect(error).toHaveBeenCalledWith(expect.stringContaining("direct idle prepare failed"));
    expect(jobRegistry.owned(h.owner)).toHaveLength(0);
    expect(h.session.isIdle).toBe(true);
    expect(pendingJobOutcomes(h.owner).size).toBe(0);
    expect(hasPendingJobWake(h.owner)).toBe(false);
    const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
    expect(endedIds).toEqual([h.id, h.ids[1]]);
    const lastReq = JSON.stringify(h.requests[4]);
    expect(lastReq).toContain("DIRECT FAIL A");
    expect(lastReq).toContain("DIRECT ARRIVED B");
  }

  // 2. If B's rescheduled wake also fails, stop immediately without spinning.
  {
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }]);
    await h.session.prompt("second");
    const entered = gate();
    const release = gate();
    cleanups.push(release.open);
    const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
    let failures = 0;
    const checkSpy = vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async () => {
      failures++;
      if (failures === 1) {
        entered.open();
        await release.wait;
      }
      throw new Error(`direct failure #${failures}`);
    });

    expect(finishJob(h.id, "completed", "SPIN CHECK A")).toBe(true);
    await entered.wait;
    expect(finishJob(h.ids[1], "completed", "SPIN CHECK B")).toBe(true);
    release.open();

    await expect.poll(() => failures).toBe(2);
    await h.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 25));

    // A attempted once, B attempted once (A committed quietly when B attempted); B stays pending without spinning.
    expect(checkSpy).toHaveBeenCalledTimes(2);
    expect(h.requests).toHaveLength(4);
    expect(h.results()).toHaveLength(1);
    expect(pendingJobOutcomes(h.owner).size).toBe(1);
    expect(hasPendingJobWake(h.owner)).toBe(true);
  }

  // 3. Single failed wake with only a quiet receipt (no new wake receipt) must neither spin nor silently flush A.
  {
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }]);
    await h.session.prompt("second");
    const entered = gate();
    const release = gate();
    cleanups.push(release.open);
    const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
    let failOnce = true;
    const checkSpy = vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async () => {
      if (failOnce) {
        failOnce = false;
        entered.open();
        await release.wait;
        throw new Error("single wake failed");
      }
      return false;
    });

    expect(finishJob(h.id, "completed", "QUIET COMPANION A")).toBe(true);
    await entered.wait;
    const stoppingB = stopJobs([h.ids[1]], "user", "jobs_panel");
    await stoppingB;
    release.open();

    await h.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(h.requests).toHaveLength(4);
    expect(h.results()).toHaveLength(0);
    expect(hasPendingJobWake(h.owner)).toBe(true);
  }
});

it("does not reschedule or report when closing while a wake fails with a queued new receipt", async () => {
  // Intent: once session_shutdown marks the binding closing, onWakeFinished must not start a new run
  // or report a failure; shutdown's final quiet flush persists both A and B once each.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  const holdStop = gate();
  cleanups.push(holdStop.open);
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "unexpected" }]);
  await h.session.prompt("second");
  // Add a third running job whose stop holds shutdown open until after onWakeFinished settles,
  // guaranteeing onWakeFinished observes sessions.get(id) === b && b.closing === true.
  const blockerId = newJobId();
  startJob(
    { id: blockerId, kind: "shell", state: "running", ownerSessionId: h.owner, rootSessionId: h.owner,
      startedAt: 99, summary: "blocker", command: "hold", workdir: ".", outputPath: "test", pid: 13, deadlineAt: 0 },
    { stop: async () => { await holdStop.wait; return "STOP blocker"; } },
  );
  const entered = gate();
  const release = gate();
  cleanups.push(release.open);
  const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
  vi.spyOn(sessionInternal, "_checkCompaction").mockImplementationOnce(async () => {
    entered.open();
    await release.wait;
    throw new Error("failed during shutdown");
  });

  expect(finishJob(h.id, "completed", "CLOSING A")).toBe(true);
  await entered.wait;
  expect(finishJob(h.ids[1], "completed", "CLOSING B")).toBe(true);

  const shutdown = h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  release.open();
  await h.session.waitForIdle();
  await new Promise((resolve) => setTimeout(resolve, 25));

  // While closing, onWakeFinished must neither report the failure nor reschedule B.
  expect(error).not.toHaveBeenCalled();
  expect(h.requests).toHaveLength(4);
  expect(h.results()).toHaveLength(0);

  holdStop.open();
  await shutdown;

  expect(error).not.toHaveBeenCalled();
  expect(h.requests).toHaveLength(4);
  expect(jobRegistry.owned(h.owner)).toHaveLength(0);
  expect(pendingJobOutcomes(h.owner).size).toBe(0);
  const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
  expect(endedIds).toEqual([h.id, h.ids[1]]);
});

it("suppresses a queued deferred wake before _startRun when an earlier deferred action aborts and commits A and B quietly", async () => {
  // Intent: once user abort pauses automatic wakes during an earlier deferred Run, a queued deferred
  // wake A must NEVER enter _startRun/_checkCompaction; both A and any subsequently arriving B must
  // be persisted quietly with zero extra turns until a user prompt resumes automatic wakes.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });
  let armed = false;
  let queued = false;
  let checkCompactionAfterAbort = 0;
  const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { block: true }, { text: "user resumed" }], (pi) => {
    pi.on("agent_settled", () => {
      if (!armed || queued || h.ids.length < 2) return;
      queued = true;
      void h.session.sendCustomMessage({ customType: "other-ext", content: "BLOCKING EXT", display: false }, { triggerTurn: true });
      expect(finishJob(h.id, "completed", "PAUSED WAKE A")).toBe(true);
    });
  });
  const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
  const originalCheck = sessionInternal._checkCompaction;
  let abortedStarted = false;
  vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (abortedStarted) checkCompactionAfterAbort++;
    return originalCheck.apply(this, args);
  });

  armed = true;
  const run = h.session.prompt("second");
  // Wait for the earlier deferred extension action (request #5, index 4) to block.
  await expect.poll(() => h.requests.length).toBe(5);
  abortedStarted = true;
  await Promise.all([h.session.abort(), run]);
  expect(finishJob(h.ids[1], "completed", "PAUSED ARRIVED B")).toBe(true);
  await h.session.waitForIdle();

  expect(checkCompactionAfterAbort).toBe(0);
  expect(error).not.toHaveBeenCalled();
  expect(isJobWakePaused(h.owner)).toBe(true);
  expect(jobRegistry.owned(h.owner)).toHaveLength(0);
  expect(h.session.isIdle).toBe(true);
  expect(pendingJobOutcomes(h.owner).size).toBe(0);
  expect(hasPendingJobWake(h.owner)).toBe(false);
  expect(h.requests).toHaveLength(5);
  const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
  expect(endedIds).toEqual([h.id, h.ids[1]]);

  await h.session.prompt("resume after pause");
  expect(isJobWakePaused(h.owner)).toBe(false);
  const resumedReq = JSON.stringify(h.requests[5]);
  expect(resumedReq).toContain("PAUSED WAKE A");
  expect(resumedReq).toContain("PAUSED ARRIVED B");
});

const LATE_WAKE_MATRIX = (["tui", "rpc"] as const).flatMap((mode) =>
  (["idle", "deferred"] as const).flatMap((start) =>
    (["check", "loadout", "prompt", "none"] as const).map((fault) => ({ mode, start, fault })),
  ),
);

it.each(LATE_WAKE_MATRIX)(
  "delivers both receipts without stranding model processing across startup failure windows ($mode / $start / $fault)",
  async ({ mode, start, fault }) => {
    // Intent: P0-3 Round 3 — when B arrives before A's before_agent_start and is silently flushed,
    // a late failure in _preparePromptAndToolLoadout or agent.prompt must still trigger one recovery wake
    // so both A and B are processed by the model once without duplicating B.
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "handled both" }], undefined, mode);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => { error.mockRestore(); });
    const failure = new Error(`startup failure at ${fault}`);
    let fired = false;
    const fire = () => {
      if (fired || h.ids.length < 2) return;
      fired = true;
      const internal = h.session as unknown as {
        _checkCompaction: (...args: unknown[]) => Promise<boolean>;
        _preparePromptAndToolLoadout: (...args: unknown[]) => unknown;
      };
      if (fault === "check") vi.spyOn(internal, "_checkCompaction").mockRejectedValueOnce(failure);
      if (fault === "loadout") vi.spyOn(internal, "_preparePromptAndToolLoadout").mockImplementationOnce(() => { throw failure; });
      if (fault === "prompt") vi.spyOn(h.session.agent, "prompt").mockRejectedValueOnce(failure);
      expect(finishJob(h.ids[0], "completed", "FIRST-LATE-OUTCOME")).toBe(true);
      expect(finishJob(h.ids[1], "completed", "SECOND-LATE-OUTCOME")).toBe(true);
    };
    if (start === "deferred") h.pi.on("agent_settled", fire);

    const run = h.session.prompt("second");
    if (start === "deferred" && fault !== "none") await expect(run).rejects.toBe(failure);
    else await run;
    if (start === "idle") fire();

    await expect.poll(() => h.requests.length).toBe(5);
    await h.session.waitForIdle();

    expect(jobRegistry.owned(h.owner)).toHaveLength(0);
    expect(h.session.isIdle).toBe(true);
    expect(pendingJobOutcomes(h.owner).size).toBe(0);
    expect(hasPendingJobWake(h.owner)).toBe(false);
    const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
    expect([...endedIds].sort()).toEqual([h.ids[0], h.ids[1]].sort());
    expect(endedIds).toHaveLength(2);
    const processed = JSON.stringify(h.requests[4]);
    expect(processed).toContain("FIRST-LATE-OUTCOME");
    expect(processed).toContain("SECOND-LATE-OUTCOME");
    expect(h.requests).toHaveLength(5);
  },
);

it("guards late piggybacked-wake retries against spinning, quiet-only companions, and already-processed earlier runs", async () => {
  // Intent: P0-3 Round 3 guards — (1) a failing retry after B piggybacked must stop without spinning,
  // (2) a lone wake A failing at loadout without B must not self-retry, (3) a quiet-only B flushed in
  // before_agent_start must not fund a retry, and (4) if an earlier deferred Run X entered agent_start
  // and processed B before A later failed, A must not falsely re-wake on B's behalf.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });

  // 1) Retry also fails at _preparePromptAndToolLoadout -> attempts exactly twice, no spin, B written once.
  {
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }]);
    await h.session.prompt("second");
    const internal = h.session as unknown as { _preparePromptAndToolLoadout: (...args: unknown[]) => unknown };
    let attempts = 0;
    const spy = vi.spyOn(internal, "_preparePromptAndToolLoadout").mockImplementation(() => {
      attempts++;
      throw new Error(`loadout always fails #${attempts}`);
    });
    expect(finishJob(h.ids[0], "completed", "RETRY-SPIN-A")).toBe(true);
    expect(finishJob(h.ids[1], "completed", "RETRY-SPIN-B")).toBe(true);
    await expect.poll(() => attempts).toBe(2);
    await h.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(spy).toHaveBeenCalledTimes(2);
    expect(h.requests).toHaveLength(4);
    expect(h.results()).toHaveLength(1);
    expect(h.results().flatMap((e) => (e.details as { endedJobIds?: string[] })?.endedJobIds ?? [])).toEqual([h.ids[1]]);
    expect(pendingJobOutcomes(h.owner).size).toBe(1);
    expect(hasPendingJobWake(h.owner)).toBe(true);
  }

  // 2) Single wake A failing at loadout with no B (and with a quiet-only B) must not self-retry.
  {
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }]);
    await h.session.prompt("second");
    const internal = h.session as unknown as { _preparePromptAndToolLoadout: (...args: unknown[]) => unknown };
    const spy = vi.spyOn(internal, "_preparePromptAndToolLoadout").mockImplementationOnce(() => {
      throw new Error("lone loadout fail");
    });
    const entered = gate();
    const release = gate();
    cleanups.push(release.open);
    const checkInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
    const origCheck = checkInternal._checkCompaction;
    let paused = false;
    vi.spyOn(checkInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (!paused) {
        paused = true;
        entered.open();
        await release.wait;
      }
      return origCheck.apply(this, args);
    });
    expect(finishJob(h.ids[0], "completed", "QUIET-ONLY-A")).toBe(true);
    await entered.wait;
    await stopJobs([h.ids[1]], "user", "jobs_panel");
    release.open();

    await expect.poll(() => spy.mock.calls.length).toBe(1);
    await h.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(h.requests).toHaveLength(4);
    expect(hasPendingJobWake(h.owner)).toBe(true);
  }

  // 3) Earlier deferred Run X consumes piggybacked B and enters agent_start, then A fails at loadout -> no false retry.
  {
    let armed = false;
    let queued = false;
    let failOnA = false;
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "other ext handled B" }], (pi) => {
      pi.on("agent_settled", () => {
        if (!armed || queued || h.ids.length < 2) return;
        queued = true;
        void h.session.sendCustomMessage({ customType: "other-ext", content: "OTHER EXT RUN", display: false }, { triggerTurn: true });
        expect(finishJob(h.ids[0], "completed", "DEFERRED-LATER-A")).toBe(true);
        expect(finishJob(h.ids[1], "completed", "HANDLED-BY-OTHER-EXT-B")).toBe(true);
      });
    });
    const internal = h.session as unknown as { _preparePromptAndToolLoadout: (...args: unknown[]) => unknown };
    const origLoadout = internal._preparePromptAndToolLoadout;
    const failure = new Error("A loadout failed after X already ran");
    let loadoutCalls = 0;
    vi.spyOn(internal, "_preparePromptAndToolLoadout").mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (queued) {
        loadoutCalls++;
        if (loadoutCalls === 2) {
          failOnA = true;
          throw failure;
        }
      }
      return origLoadout.apply(this, args);
    });

    armed = true;
    await expect(h.session.prompt("second")).rejects.toBe(failure);
    await h.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(failOnA).toBe(true);
    expect(loadoutCalls).toBe(2);
    // Request #5 (index 4) was other-ext Run X, which ALREADY received B.
    expect(h.requests).toHaveLength(5);
    expect(JSON.stringify(h.requests[4])).toContain("HANDLED-BY-OTHER-EXT-B");
    expect(JSON.stringify(h.requests[4])).not.toContain("DEFERRED-LATER-A");
    expect(h.results()).toHaveLength(1);
    expect(hasPendingJobWake(h.owner)).toBe(true);
  }
});

const MIXED_BATCH_MATRIX = (["tui", "rpc"] as const).flatMap((mode) =>
  (["wake-last", "quiet-last"] as const).flatMap((order) =>
    (["loadout", "prompt", "none"] as const).map((point) => ({ mode, order, point })),
  ),
);

it.each(MIXED_BATCH_MATRIX)(
  "recovers late-failing mixed wake+quiet batch regardless of carrier order ($mode / $order / $point)",
  async ({ mode, order, point }) => {
    // Intent: P0-B — when a mixed batch (natural A + user-stopped B) uses quiet B as the triggerTurn
    // carrier, and natural C is silently flushed before a late failure in _preparePromptAndToolLoadout
    // or agent.prompt, B must still carry one recovery wake so A, B, and C reach the model once each.
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { toolCall: "shell" }, { text: "three" }, { text: "handled" }], undefined, mode);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => { error.mockRestore(); });
    await h.session.prompt("second");
    const injected = new Error(`mixed late failure at ${point}`);
    let batched = false;
    let extra = false;
    h.pi.on("agent_before_settle", async () => {
      if (batched || h.ids.length !== 3) return;
      batched = true;
      if (order === "quiet-last") expect(finishJob(h.ids[0], "completed", "MIXED-WAKE-FIRST")).toBe(true);
      await stopJobs([h.ids[1]], "user", "jobs_panel");
      if (order === "wake-last") expect(finishJob(h.ids[0], "completed", "MIXED-WAKE-FIRST")).toBe(true);
    });
    h.pi.on("agent_settled", () => {
      if (!batched || extra) return;
      extra = true;
      const internal = h.session as unknown as { _preparePromptAndToolLoadout: (...args: unknown[]) => unknown };
      if (point === "loadout") vi.spyOn(internal, "_preparePromptAndToolLoadout").mockImplementationOnce(() => { throw injected; });
      if (point === "prompt") vi.spyOn(h.session.agent, "prompt").mockRejectedValueOnce(injected);
      expect(finishJob(h.ids[2], "completed", "MIXED-WAKE-LATE")).toBe(true);
    });

    const run = h.session.prompt("third");
    if (point === "none") await run;
    else await expect(run).rejects.toBe(injected);

    await expect.poll(() => h.requests.length).toBe(7);
    await h.session.waitForIdle();

    expect(jobRegistry.owned(h.owner)).toHaveLength(0);
    expect(h.session.isIdle).toBe(true);
    expect(pendingJobOutcomes(h.owner).size).toBe(0);
    expect(hasPendingJobWake(h.owner)).toBe(false);
    const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
    expect([...endedIds].sort()).toEqual([h.ids[0], h.ids[1], h.ids[2]].sort());
    expect(endedIds).toHaveLength(3);
    const finalReq = JSON.stringify(h.requests[6]);
    expect(finalReq).toContain("MIXED-WAKE-FIRST");
    expect(finalReq).toContain("MIXED-WAKE-LATE");
    expect(h.requests).toHaveLength(7);
  },
);

it("keeps mixed quiet-carrier failures bounded (no spin without C, no wake for pure quiet, recovers if prepareRequest fails after agent_start)", async () => {
  // Intent: P0-B controls — (1) quiet-last carrier failing without C stops after 1 attempt with
  // hasPendingJobWake=true and no spin, (2) pure quiet user stops never trigger a model turn, and
  // (3) if an earlier deferred Run X fails in prepareRequest (after agent_start, before assistant
  // message_start), piggybacked C still funds one recovery wake.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => { error.mockRestore(); });

  // 1) Mixed [A(wake), B(quiet)] fails once at loadout with NO C -> stops cleanly, no spin.
  {
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }]);
    const injected = new Error("mixed no-C loadout fail");
    let batched = false;
    let loadoutCalls = 0;
    h.pi.on("agent_before_settle", async () => {
      if (batched || h.ids.length !== 2) return;
      batched = true;
      expect(finishJob(h.ids[0], "completed", "MIXED-NO-C-A")).toBe(true);
      await stopJobs([h.ids[1]], "user", "jobs_panel");
    });
    const internal = h.session as unknown as { _preparePromptAndToolLoadout: (...args: unknown[]) => unknown };
    const origLoadout = internal._preparePromptAndToolLoadout;
    vi.spyOn(internal, "_preparePromptAndToolLoadout").mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (batched) {
        loadoutCalls++;
        throw injected;
      }
      return origLoadout.apply(this, args);
    });
    await expect(h.session.prompt("second")).rejects.toBe(injected);
    await h.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(loadoutCalls).toBe(1);
    expect(h.requests).toHaveLength(4);
    expect(h.results()).toHaveLength(1);
    expect(hasPendingJobWake(h.owner)).toBe(true);
  }

  // 2) Pure quiet batch (only user-stopped jobs) never wakes the model.
  {
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }]);
    await h.session.prompt("second");
    await stopJobs([h.ids[0], h.ids[1]], "user", "jobs_panel");
    await h.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(h.requests).toHaveLength(4);
    const stoppedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
    expect([...stoppedIds].sort()).toEqual([h.ids[0], h.ids[1]].sort());
    expect(hasPendingJobWake(h.owner)).toBe(false);
  }

  // 3) Earlier deferred Run X fails in prepareRequest (after agent_start, before assistant message_start)
  // after piggybacking B, and then A fails at loadout -> B was never sent to the provider, so
  // agent_start alone must not clear piggybackedWake and recovery wake still runs once.
  {
    let armed = false;
    let queued = false;
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { text: "recovered after prepareRequest fail" }], (pi) => {
      pi.on("agent_settled", () => {
        if (!armed || queued || h.ids.length < 2) return;
        queued = true;
        void h.session.sendCustomMessage({ customType: "other-ext", content: "PREPARE-FAIL EXT", display: false }, { triggerTurn: true });
        expect(finishJob(h.ids[0], "completed", "PREPARE-FAIL-A")).toBe(true);
        expect(finishJob(h.ids[1], "completed", "PREPARE-FAIL-B")).toBe(true);
      });
    });
    const origPrepare = h.session.agent.prepareRequest;
    const prepareErr = new Error("prepareRequest rejected after agent_start");
    let failedPrepareOnce = false;
    h.session.agent.prepareRequest = (req, signal) => {
      if (queued && !failedPrepareOnce) {
        failedPrepareOnce = true;
        throw prepareErr;
      }
      return origPrepare?.call(h.session.agent, req, signal);
    };
    cleanups.push(() => { h.session.agent.prepareRequest = origPrepare; });
    const internal = h.session as unknown as { _preparePromptAndToolLoadout: (...args: unknown[]) => unknown };
    const origLoadout = internal._preparePromptAndToolLoadout;
    const loadoutErr = new Error("A loadout failed after X failed in prepareRequest");
    let failedLoadoutOnce = false;
    vi.spyOn(internal, "_preparePromptAndToolLoadout").mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (failedPrepareOnce && !failedLoadoutOnce) {
        failedLoadoutOnce = true;
        throw loadoutErr;
      }
      return origLoadout.apply(this, args);
    });

    armed = true;
    await expect(h.session.prompt("second")).rejects.toBe(loadoutErr);
    await expect.poll(() => h.requests.length).toBe(5);
    await h.session.waitForIdle();

    expect(failedPrepareOnce).toBe(true);
    expect(failedLoadoutOnce).toBe(true);
    const reqText = JSON.stringify(h.requests[4]);
    expect(reqText).toContain("PREPARE-FAIL-A");
    expect(reqText).toContain("PREPARE-FAIL-B");
    expect(hasPendingJobWake(h.owner)).toBe(false);
  }
});

const DEFERRED_ABORT_SINGLE_MATRIX = (["tui", "rpc"] as const).flatMap((mode) =>
  (["user", "custom"] as const).flatMap((extension) =>
    (["natural", "quiet", "late"] as const).map((result) => ({ mode, extension, result })),
  ),
);

it.each(DEFERRED_ABORT_SINGLE_MATRIX)(
  "commits an already-queued deferred job wake quietly without starting a Run after an earlier deferred Run aborts ($mode / $extension / $result)",
  async ({ mode, extension, result }) => {
    // Intent: P0-1 Round 5 — when an earlier deferred extension Run X aborts (setting wakePaused),
    // an already-queued deferred Job wake Y must NOT enter _startRun; it commits quietly once and
    // stays paused until a subsequent user message delivers.
    const h = await fixture(
      [{ text: "finish first user run" }, { block: true }, { text: "unexpected wake or manual" }, { text: "manual" }],
      undefined,
      mode,
    );
    let queued = false;
    h.pi.on("agent_settled", async () => {
      if (queued) return;
      queued = true;
      if (extension === "user") h.pi.sendUserMessage("OTHER-X");
      else h.pi.sendMessage({ customType: "other-ext", content: "OTHER-X", display: false }, { triggerTurn: true });
      if (result === "natural") expect(finishJob(h.id, "completed", "DEFERRED-SINGLE-RECEIPT")).toBe(true);
      if (result === "quiet") await stopJobs([h.id], "user", "jobs_panel");
    });

    const run = h.session.prompt("second");
    await expect.poll(() => h.requests.length).toBe(4);
    expect(JSON.stringify(h.requests[3])).toContain("OTHER-X");
    await Promise.all([run, h.session.abort()]);
    await h.session.waitForIdle();
    if (result === "late") expect(finishJob(h.id, "completed", "DEFERRED-SINGLE-RECEIPT")).toBe(true);
    await h.session.waitForIdle();

    expect(isJobWakePaused(h.owner)).toBe(true);
    expect(h.requests).toHaveLength(4);
    expect(h.results()).toHaveLength(1);
    expect(pendingJobOutcomes(h.owner).size).toBe(0);
    expect(hasPendingJobWake(h.owner)).toBe(false);

    await h.session.prompt("manual reset");
    expect(isJobWakePaused(h.owner)).toBe(false);
    expect(h.requests).toHaveLength(5);
    expect(h.results()).toHaveLength(1);
    if (result !== "quiet") {
      expect(JSON.stringify(h.requests[4])).toContain("DEFERRED-SINGLE-RECEIPT");
    }
  },
);

const DEFERRED_ABORT_BATCH_MATRIX = (["tui", "rpc"] as const).flatMap((mode) =>
  (["wake-last", "quiet-last", "natural-only"] as const).flatMap((order) =>
    ([true, false] as const).map((abort) => ({ mode, order, abort })),
  ),
);

it.each(DEFERRED_ABORT_BATCH_MATRIX)(
  "honors abort pause for queued mixed/natural batches without breaking non-aborted wakes ($mode / $order / abort=$abort)",
  async ({ mode, order, abort }) => {
    // Intent: P0-1 Round 5 — across wake-last, quiet-last, and natural-only batches queued behind an
    // earlier extension Run X, aborting X suppresses Y and commits all receipts quietly once (including
    // subsequent arrivals), while a non-aborted X still lets deferred Y run normally.
    let armed = false;
    let queued = false;
    let batched = false;
    const h = await fixture(
      [
        { toolCall: "shell" }, { text: "second" },
        { toolCall: "shell" }, { text: "third" },
        abort ? { block: true } : { text: "other ext" },
        { text: "wake or manual" },
        { text: "manual" },
      ],
      undefined,
      mode,
      (pi) => {
        pi.on("agent_settled", () => {
          if (!armed || queued || !batched) return;
          queued = true;
          void h.session.sendCustomMessage(
            { customType: "other-ext", content: "OTHER-X", display: false },
            { triggerTurn: true },
          );
        });
      },
    );
    await h.session.prompt("second");
    h.pi.on("agent_before_settle", async () => {
      if (!armed || batched || h.ids.length !== 3) return;
      batched = true;
      if (order === "quiet-last") expect(finishJob(h.ids[0], "completed", "BATCH-NATURAL-A")).toBe(true);
      if (order === "natural-only") expect(finishJob(h.ids[1], "completed", "BATCH-NATURAL-B")).toBe(true);
      else await stopJobs([h.ids[1]], "user", "jobs_panel");
      if (order !== "quiet-last") expect(finishJob(h.ids[0], "completed", "BATCH-NATURAL-A")).toBe(true);
    });

    armed = true;
    const run = h.session.prompt("third");
    if (abort) {
      await expect.poll(() => h.requests.length).toBe(7);
      await Promise.all([h.session.abort(), run]);
    } else {
      await run;
    }
    await h.session.waitForIdle();

    const recorded = () => h.results().flatMap((entry) =>
      ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []).map((id) => h.ids.indexOf(id)),
    ).sort();
    expect(recorded()).toEqual([0, 1]);
    expect(isJobWakePaused(h.owner)).toBe(abort);
    expect(pendingJobOutcomes(h.owner).size).toBe(0);
    expect(hasPendingJobWake(h.owner)).toBe(false);
    expect(h.requests).toHaveLength(abort ? 7 : 8);

    expect(finishJob(h.ids[2], "completed", "BATCH-LATE-C")).toBe(true);
    await h.session.waitForIdle();
    expect(recorded()).toEqual([0, 1, 2]);
    expect(h.requests).toHaveLength(abort ? 7 : 9);

    await h.session.prompt("manual");
    expect(isJobWakePaused(h.owner)).toBe(false);
    expect(h.requests).toHaveLength(abort ? 8 : 10);
    expect(recorded()).toEqual([0, 1, 2]);
  },
);

it("commits receipts arriving during an aborted earlier Run alongside the suppressed deferred wake, and drops stale deferred wakes on branch switch or shutdown", async () => {
  // Intent: P0-1 Round 5 boundary controls — (1) a second job finishing during aborted Run X is
  // also flushed quietly when Y is suppressed; (2) a deferred wake invalidated by branch switch or
  // shutdown is dropped cleanly without starting a stale Run.
  // 1) Job B completes during aborted Run X before deferred wake A fires.
  {
    let armed = false;
    let queued = false;
    const h = await fixture([{ toolCall: "shell" }, { text: "two" }, { block: true }, { text: "resumed" }], (pi) => {
      pi.on("agent_settled", () => {
        if (!armed || queued || h.ids.length < 2) return;
        queued = true;
        void h.session.sendCustomMessage(
          { customType: "other-ext", content: "BLOCKING-X", display: false },
          { triggerTurn: true },
        );
        expect(finishJob(h.ids[0], "completed", "SUPPRESSED-A")).toBe(true);
      });
    });
    armed = true;
    const run = h.session.prompt("second");
    await expect.poll(() => h.requests.length).toBe(5);
    expect(finishJob(h.ids[1], "completed", "ARRIVED-DURING-X-B")).toBe(true);
    await Promise.all([h.session.abort(), run]);
    await h.session.waitForIdle();

    expect(isJobWakePaused(h.owner)).toBe(true);
    expect(h.requests).toHaveLength(5);
    expect(pendingJobOutcomes(h.owner).size).toBe(0);
    expect(hasPendingJobWake(h.owner)).toBe(false);
    const endedIds = h.results().flatMap((entry) => ((entry.details as { endedJobIds?: string[] })?.endedJobIds ?? []));
    expect([...endedIds].sort()).toEqual([h.ids[0], h.ids[1]].sort());

    await h.session.prompt("resume");
    expect(isJobWakePaused(h.owner)).toBe(false);
    expect(JSON.stringify(h.requests[5])).toContain("SUPPRESSED-A");
    expect(JSON.stringify(h.requests[5])).toContain("ARRIVED-DURING-X-B");
  }

  // 2) Shutdown/detach occurring before deferred wake fires drops the stale wake without starting a Run.
  {
    let armed = false;
    let queued = false;
    const h = await fixture([{ text: "first" }, { text: "other" }, { text: "should-not-run" }], (pi) => {
      pi.on("agent_settled", () => {
        if (!armed || queued) return;
        queued = true;
        void h.session.sendCustomMessage(
          { customType: "other-ext", content: "CLOSING-X", display: false },
          { triggerTurn: true },
        );
        expect(finishJob(h.id, "completed", "SHUTDOWN-RECEIPT")).toBe(true);
      });
      pi.on("before_agent_start", (event) => {
        if (event.messageType === "custom" && event.message.customType === "other-ext") {
          detachSession(h.owner);
        }
      });
    });
    armed = true;
    await h.session.prompt("second");
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(4);
    expect(h.results()).toHaveLength(0);
  }

  // 3) Branch switch before deferred wake fires drops the stale wake without leaking onto the other branch.
  {
    let armed = false;
    let queued = false;
    const h = await fixture([{ text: "other" }, { text: "should-not-run" }], (pi) => {
      pi.on("agent_settled", () => {
        if (!armed || queued) return;
        queued = true;
        void h.session.sendCustomMessage(
          { customType: "other-ext", content: "NAV-X", display: false },
          { triggerTurn: true },
        );
        expect(finishJob(h.id, "completed", "STALE-BRANCH-RECEIPT")).toBe(true);
      });
    });
    const rootEntryId = h.session.sessionManager.getEntries()[0]!.id;
    let switched = false;
    h.pi.on("agent_settled", () => {
      if (!queued || switched) return;
      switched = true;
      h.session.sessionManager.branch(rootEntryId);
    });
    armed = true;
    await h.session.prompt("second");
    await h.session.waitForIdle();
    expect(switched).toBe(true);
    expect(h.requests).toHaveLength(4);
    expect(h.results()).toHaveLength(0);
  }

  // 4) Manual compact interrupting an earlier deferred Run defers the queued Job wake cleanly until compact finishes.
  {
    let armed = false;
    let queued = false;
    const h = await fixture([{ text: "second" }, { block: true }, { text: "summary" }, { text: "post-compact-wake" }], (pi) => {
      pi.on("agent_settled", () => {
        if (!armed || queued) return;
        queued = true;
        void h.session.sendCustomMessage(
          { customType: "other-ext", content: "COMPACT-X", display: false },
          { triggerTurn: true },
        );
        expect(finishJob(h.id, "completed", "DEFERRED-AFTER-COMPACT")).toBe(true);
      });
    });
    armed = true;
    const run = h.session.prompt("second");
    await expect.poll(() => h.requests.length).toBe(4);
    await h.session.compact();
    await run;
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(6);
    expect(JSON.stringify(h.requests[4])).not.toContain("DEFERRED-AFTER-COMPACT");
    expect(JSON.stringify(h.requests[5])).toContain("DEFERRED-AFTER-COMPACT");
    expect(h.results()).toHaveLength(1);
    expect(isJobWakePaused(h.owner)).toBe(false);
  }

  // 5) Untracked deferred wake (endedJobIds: []) also survives manual compact interrupting an earlier Run.
  {
    let armed = false;
    let queued = false;
    const h = await fixture([{ text: "second" }, { block: true }, { text: "summary" }, { text: "untracked-after-compact" }], (pi) => {
      pi.on("agent_settled", () => {
        if (!armed || queued) return;
        queued = true;
        void h.session.sendCustomMessage(
          { customType: "other-ext", content: "COMPACT-UNTRACKED-X", display: false },
          { triggerTurn: true },
        );
        sendToSession(
          h.owner,
          { customType: JOB_RESULT_MESSAGE, text: "UNTRACKED-DEFERRED-COMPACT", endedJobIds: [] },
          { wake: true },
        );
      });
    });
    armed = true;
    const run = h.session.prompt("second");
    await expect.poll(() => h.requests.length).toBe(4);
    await h.session.compact();
    await run;
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(6);
    expect(JSON.stringify(h.requests[4])).not.toContain("UNTRACKED-DEFERRED-COMPACT");
    expect(JSON.stringify(h.requests[5])).toContain("UNTRACKED-DEFERRED-COMPACT");
  }
});
