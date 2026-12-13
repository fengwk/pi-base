import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { finishJob, finishJobAfter, startJob, stopJobs } from "../src/jobs/control.js";
import { continueWithJobResults, detachSession, hasPendingJobWake, sendToSession } from "../src/jobs/delivery.js";
import { newJobId } from "../src/jobs/ids.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { registerJobsTool } from "../src/jobs/jobs-tool.js";
import { JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE, JOB_SNAPSHOT_ENTRY } from "../src/jobs/records.js";
import { observePiSessions } from "../src/pi-session.js";
import { DEPTH_ENTRY } from "../src/subagent/depth.js";
import { cleanups, customEntries, gate, setup, type Step } from "./support/offline-session.js";

observePiSessions();

async function fixture(steps: Step[], hooks?: (pi: ExtensionAPI) => void) {
  const ids: string[] = [];
  const h = await setup([{ toolCall: "shell" }, { text: "started" }, ...steps], (pi) => {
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
  }, "tui");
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
    registerJobsTool(pi);
    pi.registerTool({
      name: "cancelDuringTurn", label: "cancel", description: "cancel", parameters: Type.Object({}),
      async execute(_call, _params, _signal, _update, ctx) {
        finishJob(h.id, "timed_out", "TIMEOUT RECEIPT");
        const result = await ctx.executeTool("jobs", { action: "cancel", ids: [h.id] });
        return result.result;
      },
    });
  });
  await h.session.prompt("cancel");
  expect(JSON.stringify(h.requests.at(-1)?.messages.slice(-2))).toContain("timed out before cancellation. Its result is delivered separately.");
  expect(h.results()).toMatchObject([{ content: expect.stringContaining("TIMEOUT RECEIPT") }]);
});

it("reports an unconfirmed stop as an error both before and after receipt delivery", async () => {
  // Intent: a racing or repeated cancel must neither hide the cleanup failure nor claim a second stop.
  const ids: string[] = [];
  const cancel = { toolCall: "jobs", args: { action: "cancel", ids } };
  const h = await fixture([cancel, { text: "noted" }, cancel, { text: "done" }], registerJobsTool);
  ids.push(h.id);
  h.pi.on("tool_call", async event => {
    if (event.toolName !== "jobs") return;
    const job = jobRegistry.get(h.id);
    if (!job) return;
    finishJobAfter(h.id, "timed_out", async () => { throw Error("cleanup failed"); });
    await job.ending!.done;
  });
  await h.session.prompt("cancel");
  await h.session.prompt("cancel again");
  const replies = h.session.messages.filter(m => m.role === "toolResult" && m.toolName === "jobs");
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
