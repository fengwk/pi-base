import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { join } from "node:path";
import { rm, writeFile } from "node:fs/promises";
import { setImmediate as nextTask } from "node:timers/promises";
import { AgentSessionRuntime, createAgentSession, createAgentSessionFromServices, createAgentSessionServices, runPrintMode, SessionManager, type AgentBeforeSettleEvent, type ExtensionAPI, type ExtensionContext, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import piBaseExtension from "../index.js";
import { beginJobShutdown, setPendingInput, continueWithJobResults, detachSession, hasPendingJobWake, isJobWakePaused, pauseJobWake, pendingJobOutcomes, registerJobDelivery, sendToSession, wakeSession } from "../src/jobs/delivery.js";
import { finishJob, startJob, stopJobs, stopSelectedJobs, type JobControl } from "../src/jobs/control.js";
import { newJobId } from "../src/jobs/ids.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { jobRegistry, type ShellJob, type StopReason } from "../src/jobs/registry.js";
import { observePiSessions, setBeforeWorkingRequestHook } from "../src/pi-session.js";
import { DEPTH_ENTRY } from "../src/subagent/depth.js";
import { cleanups, customEntries, draft, gate, lastMessages, setup, type Harness, type Step } from "./support/offline-session.js";

observePiSessions();

function registerDeliveryProbe(pi: ExtensionAPI): void {
  registerJobSupport(pi);
  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    cleanups.unshift(() => {
      detachSession(id);
      jobRegistry.removeForRoot(id);
    });
  });
}

function receipt(sessionId: string, text: string, wake = true): void {
  sendToSession(sessionId, { text, customType: JOB_RESULT_MESSAGE, endedJobIds: [] }, { wake });
}

function jobTool(
  pi: ExtensionAPI,
  run: (job: ShellJob) => void | Promise<void> = () => {},
  stop: JobControl["stop"] = async () => "STOPPED TEST JOB",
) {
  let job: ShellJob | undefined;
  const stopReasons: StopReason[] = [];
  pi.registerTool({
    name: "shell", label: "Start job", description: "Records a test job.", parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const id = newJobId();
      const sessionId = ctx.sessionManager.getSessionId();
      job = { id, kind: "shell", state: "running", ownerSessionId: sessionId, rootSessionId: sessionId,
        startedAt: 0, summary: "test job", command: "test", workdir: ctx.cwd, pid: 1, outputPath: "", deadlineAt: 0 };
      startJob(job, { stop: async (reason) => { stopReasons.push(reason); return stop(reason); } });
      const current = job;
      cleanups.unshift(async () => { await stopJobs([id], "model"); });
      await run(current);
      return { content: [{ type: "text", text: "Job registered" }], details: { job: { id, kind: "shell", summary: job.summary } } };
    },
  });
  return { get job() { return job!; }, stopReasons };
}

const jobSteps: Step[] = [{ toolCall: "shell" }, { text: "First answer" }, { text: "Handled receipt" }];

function sessionId(h: Harness): string {
  return h.session.sessionManager.getSessionId();
}

describe("background job delivery with a real Pi session", () => {
  it("queues a receipt during tool execution and persists it after the tool result", async () => {
    // Intent: even a job that finishes before its start tool returns is delivered at turn_end, after its start record.
    const entered = gate();
    const release = gate();
    cleanups.push(release.open);
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(jobSteps.slice(0, 2), (pi) => {
      registerDeliveryProbe(pi);
      tool = jobTool(pi, async () => { entered.open(); await release.wait; });
    });
    const run = h.session.prompt("go");
    await entered.wait;
    expect(finishJob(tool.job.id, "completed", "FINISHED DURING TOOL")).toBe(true);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(0);
    release.open();
    await run;
    const [result, input] = lastMessages(h.requests[1]!, 2);
    expect(result?.role).toBe("toolResult");
    expect(input?.text).toContain("FINISHED DURING TOOL");
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ endedJobIds: [tool.job.id] }) }),
    ]);
  });

  it("does not reconcile away a receipt whose tool start Entry is still uncommitted on pause", async () => {
    // Counterexample: finish inside a running tool (start toolResult not on branch yet), then pause
    // mid-stream. pauseJobWake must not call reconcile(); the safe boundary later writes it once.
    const entered = gate(), release = gate();
    cleanups.push(release.open);
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(jobSteps.slice(0, 2), (pi) => {
      registerDeliveryProbe(pi);
      tool = jobTool(pi, async () => {
        entered.open();
        await release.wait;
      });
    }, "tui");
    const id = sessionId(h);
    const run = h.session.prompt("go");
    await entered.wait;
    expect(finishJob(tool.job.id, "completed", "EARLY RECEIPT SURVIVES PAUSE")).toBe(true);
    pauseJobWake(id);
    expect(isJobWakePaused(id)).toBe(true);
    expect(pendingJobOutcomes(id).has(tool.job.id)).toBe(true);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(0);

    release.open();
    await run;
    expect(isJobWakePaused(id)).toBe(true);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
      expect.objectContaining({ content: expect.stringContaining("EARLY RECEIPT SURVIVES PAUSE") }),
    ]);
    expect(h.requests).toHaveLength(2); // the normal post-tool turn saw the quiet receipt; no wake Run
    expect(JSON.stringify(h.requests[1])).toContain("EARLY RECEIPT SURVIVES PAUSE");
  });

  it("persists a quiet receipt at final turn_end without another request", async () => {
    // Intent: a non-wake receipt is committed at turn_end without extending a finished run.
    const h = await setup([{ text: "done" }], (pi) => {
      pi.on("turn_end", (_event, ctx) => { receipt(ctx.sessionManager.getSessionId(), "QUIET TURN RECEIPT", false); });
      registerDeliveryProbe(pi);
      pi.on("turn_end", (event) => {
        expect(event.entries).toContainEqual(expect.objectContaining({ content: "QUIET TURN RECEIPT" }));
        expect(event.continue).toBe(false);
      });
    });
    await h.session.prompt("go");
    expect(h.requests).toHaveLength(1);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
      expect.objectContaining({ content: "QUIET TURN RECEIPT" }),
    ]);
  });

  it("wakes an idle TUI session only for a wake receipt", async () => {
    // Intent: idle delivery distinguishes append from wake and drops receipts for missing starts or detached sessions.
    const h = await setup([{ text: "first" }, { text: "woken" }], registerDeliveryProbe, "tui");
    await h.session.prompt("go");
    sendToSession(sessionId(h), {
      text: "INVALID START", customType: JOB_RESULT_MESSAGE, endedJobIds: [newJobId()],
    }, { wake: true });
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(0);
    expect(h.session.isIdle).toBe(true);
    receipt(sessionId(h), "IDLE QUIET", false);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(1);
    expect(h.session.isIdle).toBe(true);
    receipt(sessionId(h), "IDLE WAKE");
    await expect.poll(() => h.requests.length).toBe(2);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(lastMessages(h.requests[1]!, 2).map(({ text }) => text)).toEqual([
      expect.stringContaining("IDLE QUIET"), expect.stringContaining("IDLE WAKE"),
    ]);
    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    receipt(sessionId(h), "SHUT DOWN", false);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(2);
  });

  it("holds print settlement until a natural receipt", async () => {
    // Intent: waiting is visible and a wake continues the same run.
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(jobSteps, (pi) => { registerDeliveryProbe(pi); tool = jobTool(pi); });
    const id = sessionId(h);
    const run = h.session.prompt("go");
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    expect(h.session.isIdle).toBe(false);
    expect(h.requests).toHaveLength(2);
    expect(finishJob(tool.job.id, "completed", "HOLD RECEIPT")).toBe(true);
    await run;
    expect(h.requests).toHaveLength(3);
    expect(lastMessages(h.requests[2]!, 1)[0]?.text).toContain("HOLD RECEIPT");
    expect(jobRegistry.isWaiting(id)).toBe(false);
  });

  it("persists an already drained quiet receipt when the holding session detaches", async () => {
    // Intent: detaching releases the hold without losing input already drained at before-settle.
    const h = await setup(jobSteps, (pi) => {
      jobTool(pi);
      pi.on("agent_before_settle", (_event, ctx) => {
        receipt(ctx.sessionManager.getSessionId(), "QUIET HELD RECEIPT", false);
      });
      registerDeliveryProbe(pi);
    });
    const id = sessionId(h);
    const run = h.session.prompt("go");
    // The hold flag is set only after the first drain; the receipt is not committed yet.
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(0);
    detachSession(id);
    await run;
    expect(h.requests).toHaveLength(2);
    expect(jobRegistry.isWaiting(id)).toBe(false);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
      expect.objectContaining({ content: "QUIET HELD RECEIPT" }),
    ]);
  });

  it("releases the owner's hold when its last user stop handler rejects", async () => {
    // Intent: a rejected user stop ends the job with unknown outcome and quiet unconfirmed receipt, releasing the hold.
    const failure = new Error("stop failed");
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(jobSteps, (pi) => {
      registerDeliveryProbe(pi);
      tool = jobTool(pi, undefined, async () => { throw failure; });
    });
    const id = sessionId(h);
    const run = h.session.prompt("go");
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    await expect(stopJobs([tool.job.id], "user", "jobs_panel")).rejects.toThrow("stop failed");
    expect(tool.job).toMatchObject({ state: "ended", outcome: "unknown" });
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(false);
    await run;
    expect(h.requests).toHaveLength(2);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toMatchObject([{
      content: expect.stringContaining('state="unknown"'),
      details: expect.objectContaining({ reason: "user", jobs: [expect.objectContaining({ outcome: "unknown", cleanup: "unconfirmed" })] }),
    }]);
  });

  it("re-evaluates a waiting session on wakeSession and releases without a request when vetoed", async () => {
    // Intent: a pending type switch does not consume input or launch an extra request in the old run.
    const h = await setup(jobSteps, (pi) => { registerDeliveryProbe(pi); jobTool(pi); });
    const id = sessionId(h);
    let veto = false;
    cleanups.push(setPendingInput(id, () => veto));
    const run = h.session.prompt("go");
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    veto = true;
    receipt(id, "WITH INPUT");
    wakeSession(id);
    await run;
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toMatchObject([{ content: "WITH INPUT" }]);
    expect(await continueWithJobResults(id)).toBe(false);
    expect(jobRegistry.isWaiting(id)).toBe(false);
    expect(h.requests).toHaveLength(2);
  });

  it("releases a stopping subagent's hold and writes its child receipt without another request", async () => {
    // Intent: an owner stop avoids the Pi abort deadlock and leaves a persisted child receipt for resume.
    const h = await setup(jobSteps, (pi) => { registerDeliveryProbe(pi); jobTool(pi); });
    const id = sessionId(h);
    const parent = newJobId();
    startJob({ id: parent, sessionId: id, kind: "subagent", state: "running", ownerSessionId: "parent",
      rootSessionId: id, startedAt: 0, summary: "test agent", agentType: "probe", turns: 0, toolCount: 0 },
    { stop: async () => {
      await h.session.abort();
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({ details: expect.objectContaining({ reason: "owner_stopped" }) }),
      ]);
      return "agent stopped";
    } });
    cleanups.unshift(async () => { if (jobRegistry.get(parent)?.state === "running") finishJob(parent, "failed", "cleanup"); });
    const run = h.session.prompt("go");
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    await stopJobs([parent], "user", "jobs_panel");
    await run;
    expect(h.requests).toHaveLength(2);
    expect(jobRegistry.isWaiting(id)).toBe(false);
  });

  it("releases a print hold for Pi queued input", async () => {
    // Intent: native follow-ups must not wait for the last job before reaching the model.
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(jobSteps, pi => { registerDeliveryProbe(pi); tool = jobTool(pi); }, "print");
    const run = h.session.prompt("start");
    await expect.poll(() => jobRegistry.isWaiting(sessionId(h))).toBe(true);
    await h.session.followUp("native follow-up");
    await expect.poll(() => h.requests.length).toBe(3);
    expect(JSON.stringify(h.requests[2].messages.at(-1))).toContain("native follow-up");
    await stopJobs([tool.job.id], "model");
    await run;
  });

  it.each([
    { mode: "print", deliverAs: "steer", child: false },
    { mode: "json", deliverAs: "followUp", child: false },
    { mode: "rpc", deliverAs: "steer", child: true },
  ] as const)("releases a $mode natural hold for a custom $deliverAs (child=$child)", async ({ mode, deliverAs, child }) => {
    // Intent: a streaming custom trigger bypasses queue_update but must reach the model before the job ends.
    let tool!: ReturnType<typeof jobTool>;
    const steps = deliverAs === "followUp" ? [...jobSteps, { text: "Handled follow-up" }] : jobSteps;
    const h = await setup(steps, pi => { registerDeliveryProbe(pi); tool = jobTool(pi); }, mode);
    if (child) h.session.sessionManager.appendCustomEntry(DEPTH_ENTRY, { depth: 2 });
    const id = sessionId(h);
    const run = h.session.prompt("start");
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    receipt(id, "QUIET RECEIPT", false);
    const note = { customType: "note", content: "QUIET-NOTE", display: true };
    await h.session.sendCustomMessage(note, { triggerTurn: false });
    await h.session.sendCustomMessage({ ...note, content: "NEXT-RUN" }, { deliverAs: "nextTurn" });
    await nextTask();
    expect(jobRegistry.isWaiting(id)).toBe(true);
    expect(h.requests).toHaveLength(2);

    await h.session.sendCustomMessage({ ...note, content: "TRIGGERED" }, { deliverAs, triggerTurn: true });
    const text = (index: number) => JSON.stringify(h.requests[index].messages);
    const triggeredRequest = () => h.requests.findIndex(r => JSON.stringify(r.messages).includes("TRIGGERED"));
    await expect.poll(triggeredRequest).toBeGreaterThanOrEqual(2);
    const index = triggeredRequest();
    // Pi can answer the newly committed quiet messages first, then drain its follow-up queue.
    if (deliverAs === "followUp" && index === 3) {
      expect(text(2).match(/QUIET RECEIPT|QUIET-NOTE|TRIGGERED|NEXT-RUN/g)).toEqual(["QUIET RECEIPT", "QUIET-NOTE"]);
    } else expect(index).toBe(2);
    expect(text(index).match(/QUIET RECEIPT|QUIET-NOTE|TRIGGERED|NEXT-RUN/g)).toEqual([
      "QUIET RECEIPT", "QUIET-NOTE", "TRIGGERED",
    ]);
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    await stopJobs([tool.job.id], "model");
    await run;
    expect(jobRegistry.isWaiting(id)).toBe(false);
    expect(h.requests).toHaveLength(index + 1);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toMatchObject([{ content: "QUIET RECEIPT" }]);
  });

  it.each(["one-at-a-time", "all"] as const)("preserves native late follow-up mode %s and steer precedence", async mode => {
    // Intent: Pi still drains late input using its native order and queue mode after an ordinary answer.
    const h = await setup([{ text: "first" }, { text: "answer" }, { text: "answer" }, { text: "answer" }], pi => {
      registerDeliveryProbe(pi);
      pi.on("agent_end", async () => {
        if (h.requests.length !== 1) return;
        await h.session.followUp("FOLLOW-ONE");
        await h.session.followUp("FOLLOW-TWO");
        await h.session.steer("STEER-FIRST");
      });
    }, "tui");
    h.session.agent.followUpMode = mode;
    await h.session.prompt("go");
    const first = JSON.stringify(h.requests[1].messages);
    expect(first).toContain("STEER-FIRST");
    expect(first).not.toContain("FOLLOW-ONE");
    expect(h.requests).toHaveLength(mode === "all" ? 3 : 4);
    expect(JSON.stringify(h.requests.at(-1)?.messages).match(/FOLLOW-ONE|FOLLOW-TWO/g)).toEqual(["FOLLOW-ONE", "FOLLOW-TWO"]);
    expect(h.session.pendingMessageCount).toBe(0);
  });

  it("honors a queue clear and an image follow-up arriving at settlement", async () => {
    // Intent: withdrawn input never reaches the model; newer late input keeps its image and is delivered once.
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const h = await setup([{ text: "first" }, { text: "second" }, { text: "answered" }], pi => {
      registerDeliveryProbe(pi);
      pi.on("agent_end", async () => {
        if (h.requests.length !== 1) return;
        await h.session.followUp("RETRACTED");
        h.session.clearQueue();
      });
      pi.on("agent_before_settle", async () => {
        if (h.requests.length === 2) await h.session.followUp("AT-SETTLE", [{ type: "image", data: pixel, mimeType: "image/png" }]);
      });
    }, "rpc");
    await h.session.prompt("first");
    expect(h.requests).toHaveLength(1);
    await h.session.prompt("second");
    expect(h.requests).toHaveLength(3);
    expect(JSON.stringify(h.requests[2].messages).match(/RETRACTED|AT-SETTLE/g)).toEqual(["AT-SETTLE"]);
    expect(h.session.messages.at(-2)).toMatchObject({ role: "user", content: [
      { type: "text", text: "AT-SETTLE" }, { type: "image", mimeType: "image/png" },
    ] });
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

  it("holds a child without installing root signal listeners", async () => {
    // Intent: the child can use a finite transport under a TUI root without owning process shutdown.
    const listeners = process.listenerCount("SIGTERM");
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(jobSteps, pi => { registerDeliveryProbe(pi); tool = jobTool(pi); }, "print");
    h.session.sessionManager.appendCustomEntry(DEPTH_ENTRY, { depth: 2 });
    const run = h.session.prompt("start");
    await expect.poll(() => jobRegistry.isWaiting(sessionId(h))).toBe(true);
    expect(process.listenerCount("SIGTERM")).toBe(listeners);
    finishJob(tool.job.id, "completed", "CHILD RECEIPT");
    await run;
    expect(h.requests).toHaveLength(3);
  });

  it("does not wake from earlier or later handlers on aborted settlement", async () => {
    // Intent: Pi exposes idle before invoking the first settlement handler, even on abort.
    const h = await setup([{ block: true }, { text: "unexpected" }], pi => {
      pi.on("agent_settled", (event, ctx) => { if (event.aborted) receipt(ctx.sessionManager.getSessionId(), "EARLY"); });
      registerDeliveryProbe(pi);
      pi.on("agent_settled", (event, ctx) => { if (event.aborted) receipt(ctx.sessionManager.getSessionId(), "LATE"); });
    }, "tui");
    const run = h.session.prompt("start");
    await expect.poll(() => h.requests.length).toBe(1);
    await h.session.abort();
    await run;
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(2);
    expect(h.requests).toHaveLength(1);
  });

  it("stays quiet through handled input, a discarded queue and unrelated custom runs", async () => {
    // Intent: only a user message that actually enters the conversation re-arms the next automatic wake.
    const h = await setup([{ block: true }, { text: "custom" }, { text: "reply" }, { text: "woken" }], pi => {
      registerDeliveryProbe(pi);
      pi.on("input", e => e.text === "handled" ? { action: "handled" } : undefined);
    }, "rpc");
    const id = sessionId(h);
    const run = h.session.prompt("interrupt", { source: "rpc" });
    await expect.poll(() => h.requests.length).toBe(1);
    await h.session.abort();
    await run;
    await h.session.prompt("handled", { source: "rpc" });
    await h.session.followUp("never sent", undefined, { source: "rpc" });
    h.session.clearQueue();
    receipt(id, "FIRST QUIET");
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(1);
    await h.session.sendCustomMessage({ customType: "other", content: "ping", display: false }, { triggerTurn: true });
    receipt(id, "SECOND QUIET");
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(2);
    expect(hasPendingJobWake(id)).toBe(false);
    await h.session.prompt("resume", { source: "rpc" });
    const text = JSON.stringify(h.requests[2]);
    expect(text).toContain("FIRST QUIET");
    expect(text).toContain("SECOND QUIET");
    receipt(id, "WAKE AGAIN");
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(4);
    expect(JSON.stringify(h.requests[3].messages.at(-1))).toContain("WAKE AGAIN");
  });

  it.each(["steer", "followUp"] as const)("re-arms wake on delivered %s inside a custom run", async method => {
    // Intent: queued user messages enter an existing Run without a second before_agent_start.
    const release = gate();
    cleanups.push(release.open);
    const h = await setup([{ block: true }, { text: "custom", wait: release.wait }, { text: "steered" }, { text: "woken" }], registerDeliveryProbe, "tui");
    const run = h.session.prompt("interrupt");
    await expect.poll(() => h.requests.length).toBe(1);
    await h.session.abort();
    await run;
    const custom = h.session.sendCustomMessage({ customType: "other", content: "ping", display: false }, { triggerTurn: true });
    await expect.poll(() => h.requests.length).toBe(2);
    await h.session[method]("new input");
    release.open();
    await custom;
    expect(JSON.stringify(h.requests[2].messages.at(-1))).toContain("new input");
    receipt(sessionId(h), "AFTER STEER");
    await h.session.waitForIdle();
    expect(JSON.stringify(h.requests[3].messages.at(-1))).toContain("AFTER STEER");
  });

  it("treats Pi sendUserMessage as a user message, not a custom trigger", async () => {
    // Intent: Pi emits the same user-role message for extension-submitted prompts as for TUI/RPC prompts.
    const h = await setup([{ block: true }, { text: "user reply" }, { text: "woken" }], registerDeliveryProbe, "tui");
    const run = h.session.prompt("interrupt");
    await expect.poll(() => h.requests.length).toBe(1);
    await h.session.abort();
    await run;
    await h.session.sendUserMessage("submitted as user");
    receipt(sessionId(h), "AFTER USER MESSAGE");
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(3);
    expect(JSON.stringify(h.requests[2].messages.at(-1))).toContain("AFTER USER MESSAGE");
  });

  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    it(`stops all trees on ${signal} only while a finite session holds`, async () => {
      // Intent: process-wide shutdown covers nonholding owners, and never changes SIGINT behavior.
      const modes = { SIGTERM: process.listenerCount("SIGTERM"), SIGHUP: process.listenerCount("SIGHUP"),
        SIGINT: process.listenerCount("SIGINT") };
      let tool!: ReturnType<typeof jobTool>;
      const h = await setup(jobSteps, (pi) => { registerDeliveryProbe(pi); tool = jobTool(pi); }, "json");
      const outsider = newJobId();
      const outsiderReasons: StopReason[] = [];
      startJob({ id: outsider, kind: "shell", state: "running", ownerSessionId: "other session", rootSessionId: outsider,
        startedAt: 0, summary: "other job", command: "test", workdir: "", pid: 1, outputPath: "", deadlineAt: 0 },
      { stop: async (reason) => { outsiderReasons.push(reason); return "STOPPED OUTSIDER"; } });
      cleanups.push(async () => { await stopJobs([outsider], "model"); jobRegistry.removeForRoot(outsider); });
      const run = h.session.prompt("go");
      await expect.poll(() => jobRegistry.isWaiting(sessionId(h))).toBe(true);
      expect(process.listenerCount("SIGTERM")).toBe(modes.SIGTERM + 1);
      expect(process.listenerCount("SIGHUP")).toBe(modes.SIGHUP + 1);
      expect(process.listenerCount("SIGINT")).toBe(modes.SIGINT);
      expect(process.emit(signal)).toBe(true);
      await run;
      expect(tool.stopReasons).toEqual(["session_closed"]);
      expect(outsiderReasons).toEqual(["session_closed"]);
      expect(h.requests).toHaveLength(2);
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({ details: expect.objectContaining({ reason: "session_closed", cause: "quit" }) }),
      ]);
      for (const [name, count] of Object.entries(modes)) expect(process.listenerCount(name)).toBe(count);
    });
  }

  it("merges turn and late-settlement inputs with any existing boundary entries", async () => {
    // Intent: a source and receipts arriving after the turn boundary do not replace other handlers' entries or get lost.
    let before = 0;
    let id = "";
    const wakePendingAtSettle: boolean[] = [];
    let first = true;
    const h = await setup([{ text: "first" }, { text: "turn input processed" }, { text: "before processed" }, { text: "settled processed" }], (pi) => {
      pi.on("session_start", (_event, ctx) => { id = ctx.sessionManager.getSessionId(); });
      pi.on("turn_end", (event) => {
        if (!first) return;
        first = false;
        receipt(id, "TURN INPUT SOURCE", false);
        return { entries: [...event.entries, draft("probe-earlier", "EARLIER TURN ENTRY")], continue: true };
      });
      pi.on("agent_before_settle", (_event, ctx) => { if (++before === 1) receipt(ctx.sessionManager.getSessionId(), "BEFORE SETTLE"); });
      // Queue after the core's before-settle check, but before Pi changes to idle.
      registerDeliveryProbe(pi);
      pi.on("agent_before_settle", () => { if (before === 2) receipt(id, "AT SETTLED"); });
      pi.on("agent_settled", () => { wakePendingAtSettle.push(hasPendingJobWake(id)); });
    }, "print");
    await h.session.prompt("go");
    expect(h.requests).toHaveLength(4);
    expect(lastMessages(h.requests[1]!, 2).map(({ text }) => text)).toEqual([
      expect.stringContaining("EARLIER TURN ENTRY"), expect.stringContaining("TURN INPUT SOURCE"),
    ]);
    expect(lastMessages(h.requests[2]!, 1)[0]?.text).toContain("BEFORE SETTLE");
    expect(lastMessages(h.requests[3]!, 1)[0]?.text).toContain("AT SETTLED");
    expect(wakePendingAtSettle).toEqual([true, false]);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(3);
  });

  for (const mode of ["print", "json"] as const) {
    it(`unblocks ${mode} before-settle on abort without stopping the job, and only resumes wake on user input`, async () => {
      // Intent: aborting a held finite root run returns without finishing the job, keeps the job running,
      // stays paused across custom turns and manual compact, and re-arms only after a real user message.
      let tool!: ReturnType<typeof jobTool>;
      const modes = { SIGTERM: process.listenerCount("SIGTERM"), SIGHUP: process.listenerCount("SIGHUP") };
      const h = await setup(
        [{ toolCall: "shell" }, { text: "waiting" }, { text: "custom reply" }, { text: "summary" }, { text: "user reply" }, { text: "woken" }],
        (pi) => { registerDeliveryProbe(pi); tool = jobTool(pi); },
        mode,
      );
      const id = sessionId(h);
      const run = h.session.prompt("go");
      await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);

      const raced = await Promise.race([
        Promise.all([h.session.abort(), run]).then(() => "settled" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1500)),
      ]);
      expect(raced).toBe("settled");

      expect(tool.job.state).toBe("running");
      expect(tool.stopReasons).toEqual([]);
      expect(jobRegistry.isWaiting(id)).toBe(false);
      expect(isJobWakePaused(id)).toBe(true);
      expect(process.listenerCount("SIGTERM")).toBe(modes.SIGTERM);
      expect(process.listenerCount("SIGHUP")).toBe(modes.SIGHUP);
      expect(h.requests).toHaveLength(2);

      // An unrelated custom run must not unlock wakePaused even in finite mode.
      await h.session.sendCustomMessage({ customType: "other", content: "ping", display: false }, { triggerTurn: true });
      expect(isJobWakePaused(id)).toBe(true);
      expect(h.requests).toHaveLength(3);

      // Manual compact preserves the paused state.
      await h.session.compact();
      expect(isJobWakePaused(id)).toBe(true);
      const requestsAfterCompact = h.requests.length;

      // Late natural completion writes quietly once with zero automatic turns.
      expect(finishJob(tool.job.id, "completed", "QUIET AFTER FINITE ABORT")).toBe(true);
      await h.session.waitForIdle();
      expect(h.requests).toHaveLength(requestsAfterCompact);
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({
          content: expect.stringContaining("QUIET AFTER FINITE ABORT"),
          details: expect.objectContaining({ endedJobIds: [tool.job.id] }),
        }),
      ]);

      // Only a real user message re-arms automatic wake.
      await h.session.prompt("resume");
      expect(isJobWakePaused(id)).toBe(false);
      expect(h.requests).toHaveLength(requestsAfterCompact + 1);
    });

    it(`unblocks ${mode} before-settle on runtime.dispose() and stops jobs via shutdown contract`, async () => {
      // Intent: runtime.dispose() awaits session.abort() before emitting session_shutdown(quit);
      // held finite sessions must exit before-settle immediately and then clean up jobs cleanly.
      let tool!: ReturnType<typeof jobTool>;
      const h = await setup([{ toolCall: "shell" }, { text: "waiting" }], (pi) => {
        registerDeliveryProbe(pi);
        tool = jobTool(pi);
      }, mode);
      const id = sessionId(h);
      const { modelRuntime, resourceLoader, settingsManager, sessionManager } = h.session;
      const cwd = sessionManager.getCwd();
      const agentDir = join(cwd, "..", "agent");
      const runtime = new AgentSessionRuntime(h.session, {
        cwd, agentDir, modelRuntime, resourceLoader, settingsManager, diagnostics: [],
      }, async ({ sessionManager: nextSm, sessionStartEvent }) => {
        const services = await createAgentSessionServices({
          cwd, agentDir, modelRuntime,
          resourceLoaderOptions: { noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: [registerJobSupport] },
        });
        const result = await createAgentSessionFromServices({ services, sessionManager: nextSm, sessionStartEvent, model: h.session.model });
        return { ...result, services, diagnostics: services.diagnostics };
      });

      const run = h.session.prompt("go");
      await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);

      const raced = await Promise.race([
        Promise.all([runtime.dispose(), run]).then(() => "disposed" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1500)),
      ]);
      expect(raced).toBe("disposed");

      expect(tool.stopReasons).toEqual(["session_closed"]);
      expect(jobRegistry.get(tool.job.id)).toBeUndefined();
      expect(jobRegistry.isWaiting(id)).toBe(false);
      expect(h.requests).toHaveLength(2);
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({ endedJobIds: [tool.job.id], reason: "session_closed", cause: "quit" }),
        }),
      ]);
    });
  }

  it.each(["tui", "rpc"] as const)("pauses on idle %s root abort without stopping jobs or re-arming on custom turns", async mode => {
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(
      [{ toolCall: "shell" }, { text: "waiting" }, { text: "custom reply" }, { text: "user reply" }],
      (pi) => { registerDeliveryProbe(pi); tool = jobTool(pi); },
      mode,
    );
    const id = sessionId(h);
    await h.session.prompt("go");
    expect(isJobWakePaused(id)).toBe(false);

    await h.session.abort();
    expect(isJobWakePaused(id)).toBe(true);
    expect(tool.job.state).toBe("running");
    expect(tool.stopReasons).toEqual([]);

    await h.session.sendCustomMessage({ customType: "other", content: "custom ping", display: false }, { triggerTurn: true });
    expect(isJobWakePaused(id)).toBe(true);

    expect(finishJob(tool.job.id, "completed", "QUIET AFTER IDLE ABORT")).toBe(true);
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(3);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
      expect.objectContaining({ content: expect.stringContaining("QUIET AFTER IDLE ABORT") }),
    ]);

    await h.session.prompt("resume");
    expect(isJobWakePaused(id)).toBe(false);
    expect(h.requests).toHaveLength(4);
    expect(JSON.stringify(h.requests[3])).toContain("QUIET AFTER IDLE ABORT");
  });

  it("persists an unconfirmed user cancellation as unknown without waking the idle root", async () => {
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(
      [{ toolCall: "shell" }, { text: "waiting" }, { text: "after user" }],
      (pi) => {
        registerDeliveryProbe(pi);
        tool = jobTool(pi, () => {}, async () => ({ block: "unconfirmed stop", cleanup: "unconfirmed", error: "still running" }));
      },
      "tui",
    );
    const id = sessionId(h);
    await h.session.prompt("go");
    expect(h.requests).toHaveLength(2);

    const [end] = await stopSelectedJobs([tool.job.id], "user", "jobs_panel");
    await h.session.waitForIdle();
    expect(end).toMatchObject({ outcome: "unknown", cleanup: "unconfirmed", intent: { kind: "cancel", by: "user", cause: "jobs_panel" } });
    expect(h.requests).toHaveLength(2); // zero model turns from the unknown cancellation record
    const entries = customEntries(h.session, JOB_RESULT_MESSAGE);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.content).toContain('state="unknown"');
    expect(entries[0]?.content).not.toContain('state="failed"');
    expect(isJobWakePaused(id)).toBe(false);
    expect(entries[0]?.details).toMatchObject({
      endedJobIds: [tool.job.id], reason: "user", cause: "jobs_panel",
      jobs: [expect.objectContaining({ outcome: "unknown", cleanup: "unconfirmed" })],
    });

    await h.session.prompt("inspect");
    expect(h.requests).toHaveLength(3);
    expect(JSON.stringify(h.requests[2])).toContain("Stop unconfirmed");
  });


  it("accumulates pre-pause queued user messages across repeated pauses until fresh input", async () => {
    const h = await setup([
      { block: true }, { text: "old reply 1" }, { text: "old reply 2" }, { text: "old reply 3" }, { text: "old reply 4" }, { text: "fresh answered" },
    ], pi => {
      registerDeliveryProbe(pi);
    }, "tui");
    const id = sessionId(h);
    const run = h.session.prompt("go");
    await expect.poll(() => h.requests.length).toBe(1);
    await h.session.steer("QUEUED BEFORE PAUSE 1");
    await h.session.followUp("QUEUED FOLLOWUP BEFORE PAUSE 1");
    pauseJobWake(id);
    expect(isJobWakePaused(id)).toBe(true);

    await h.session.steer("QUEUED BEFORE PAUSE 2");
    pauseJobWake(id); // already paused: merge the new queue without losing the first snapshot
    expect(isJobWakePaused(id)).toBe(true);
    await Promise.all([h.session.abort(), run]);
    expect(isJobWakePaused(id)).toBe(true);

    // An unrelated run drains all pre-pause steering/follow-ups; none may unlock automatic wake.
    await h.session.sendCustomMessage({ customType: "other", content: "CUSTOM RUN", display: false }, { triggerTurn: true });
    expect(h.session.agent.hasQueuedMessages()).toBe(false);
    expect(isJobWakePaused(id)).toBe(true);
    const drained = JSON.stringify(h.requests.slice(1));
    expect(drained).toContain("QUEUED BEFORE PAUSE 1");
    expect(drained).toContain("QUEUED BEFORE PAUSE 2");
    expect(drained).toContain("QUEUED FOLLOWUP BEFORE PAUSE 1");

    await h.session.prompt("fresh user");
    expect(isJobWakePaused(id)).toBe(false);
    expect(JSON.stringify(h.requests.at(-1))).toContain("fresh user");
  });

  it("releases a before-settle hold on synchronous SDK disposal and reports late stop failures", async () => {
    // Intent: raw dispose skips session.abort() and session_shutdown. A late
    // failure must reach stderr, not the stale extension UI or another model request.
    // Only the first job's already-ready receipt can be committed, and only once.
    const release = gate();
    const report = gate();
    const errors = vi.spyOn(console, "error").mockImplementation(() => report.open());
    let tool!: ReturnType<typeof jobTool>;
    const ids: string[] = [];
    try {
      const h = await setup([{ toolCall: "shell" }, ...jobSteps], (pi) => {
        pi.on("agent_before_settle", async () => { await stopJobs([ids[0]], "user", "jobs_panel"); });
        registerDeliveryProbe(pi);
        tool = jobTool(pi, job => { ids.push(job.id); }, async reason => {
          if (reason === "user") return "READY";
          await release.wait;
          throw new Error("cannot confirm stop");
        });
      }, "json");
      const run = h.session.prompt("start");
      await expect.poll(() => jobRegistry.isWaiting(sessionId(h))).toBe(true);
      h.session.dispose();
      await run;
      expect(jobRegistry.isWaiting(sessionId(h))).toBe(false);
      expect(tool.job.state).toBe("stopping");
      release.open();
      await report.wait;
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("disposed session"), expect.objectContaining({
        message: expect.stringContaining("cannot confirm stop"),
      }));
      expect(tool.job.outcome).toBe("failed");
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toMatchObject([{ details: { endedJobIds: [ids[0]] } }]);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(h.requests).toHaveLength(3);
    } finally {
      release.open();
      errors.mockRestore();
    }
  });

  it("defers streaming mid-tool receipts through Pi's quiet queue on close without false errors or split tool results", async () => {
    // Intent: outside a held wait boundary, a tool call may still be executing when close runs.
    // Committing synchronously there would insert a custom_message between toolCall and toolResult,
    // causing replay to synthesize a duplicate error toolResult alongside the real result.
    const entered = gate();
    const releaseTool = gate();
    cleanups.push(releaseTool.open);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const ids: string[] = [];
    const onErrors: unknown[] = [];
    try {
      // Subcase A: mid-tool streaming shutdown(switch) where tool finishes afterward -> strict toolCall -> toolResult -> receipt order on reopen.
      const h = await setup(
        [{ toolCall: "shell" }, { toolCall: "slow_tool" }, { text: "after" }, { text: "reopened" }],
        (pi) => {
          registerDeliveryProbe(pi);
          jobTool(pi, (job) => { ids.push(job.id); });
          pi.registerTool({
            name: "slow_tool", label: "Slow", description: "Waits for release", parameters: Type.Object({}),
            async execute() {
              entered.open();
              await releaseTool.wait;
              return { content: [{ type: "text", text: "real_slow_done" }], details: undefined };
            },
          });
        },
        "tui",
        { persistedSession: true, onExtensionError: (error) => onErrors.push(error) },
      );

      const run = h.session.prompt("go");
      await entered.wait;
      expect(finishJob(ids[0]!, "completed", `<shell_result job_id="${ids[0]}" state="completed">BG_DONE</shell_result>`)).toBe(true);
      await (h.session.extensionRunner as unknown as { emit: (e: { type: "session_shutdown"; reason: "switch" }) => Promise<void> })
        .emit({ type: "session_shutdown", reason: "switch" });
      releaseTool.open();
      await run;
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(errors).not.toHaveBeenCalled();
      expect(onErrors).toEqual([]);

      const sessionFile = h.session.sessionManager.getSessionFile()!;
      const reopenedSm = SessionManager.open(sessionFile);
      const branch = reopenedSm.getBranch();
      const callAssistantIdx = branch.findIndex(
        (entry) => entry.type === "message" && entry.message.role === "assistant"
          && entry.message.content.some((block) => block.type === "toolCall" && block.name === "slow_tool"),
      );
      const toolResultIdx = branch.findIndex(
        (entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "slow_tool",
      );
      const receiptIdx = branch.findIndex(
        (entry) => entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE,
      );
      expect(callAssistantIdx).toBeGreaterThanOrEqual(0);
      expect(toolResultIdx).toBe(callAssistantIdx + 1);
      expect(receiptIdx).toBeGreaterThan(toolResultIdx);

      const { modelRuntime, resourceLoader, settingsManager } = h.session;
      const { session: reopened } = await createAgentSession({
        cwd: reopenedSm.getCwd(), model: h.session.model, thinkingLevel: "off",
        modelRuntime, resourceLoader, settingsManager, sessionManager: reopenedSm,
      });
      cleanups.unshift(() => reopened.dispose());
      await reopened.bindExtensions({ mode: "tui" });
      await reopened.prompt("after reopen");
      const lastReq = h.requests.at(-1)!;
      const slowResults = lastReq.messages.filter((m) => m.role === "toolResult" && m.toolName === "slow_tool");
      expect(slowResults).toHaveLength(1);
      expect(slowResults[0]).toEqual(expect.objectContaining({
        isError: false,
        content: [expect.objectContaining({ text: "real_slow_done" })],
      }));
      const slowCallIdx = lastReq.messages.findIndex(
        (m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.name === "slow_tool"),
      );
      expect(lastReq.messages[slowCallIdx + 1]?.role).toBe("toolResult");

      // Subcase B: direct synchronous session.dispose() mid-tool never logs a false "shutdown before commit" error,
      // yet still reports an actual sendCustomMessage failure to stderr.
      const enteredB = gate();
      const releaseB = gate();
      cleanups.push(releaseB.open);
      const idsB: string[] = [];
      const hB = await setup(
        [{ toolCall: "shell" }, { toolCall: "slow_tool" }, { text: "unreachable" }],
        (pi) => {
          registerDeliveryProbe(pi);
          jobTool(pi, (job) => { idsB.push(job.id); });
          pi.registerTool({
            name: "slow_tool", label: "Slow", description: "Waits", parameters: Type.Object({}),
            async execute(_id, _params, signal) {
              enteredB.open();
              await new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => resolve(), { once: true });
                void releaseB.wait.then(resolve);
              });
              return { content: [{ type: "text", text: "done" }], details: undefined };
            },
          });
        },
        "tui",
        { persistedSession: true, onExtensionError: () => {} },
      );
      const runB = hB.session.prompt("go");
      await enteredB.wait;
      expect(finishJob(idsB[0]!, "completed", `<shell_result job_id="${idsB[0]}" state="completed">BG_B</shell_result>`)).toBe(true);
      hB.session.dispose();
      releaseB.open();
      await runB.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(errors).not.toHaveBeenCalled();
      expect(customEntries(hB.session, JOB_RESULT_MESSAGE)).toHaveLength(1);

      // Subcase C: an actual sendCustomMessage rejection during streaming close still reports to stderr.
      const enteredC = gate();
      const releaseC = gate();
      cleanups.push(releaseC.open);
      const idsC: string[] = [];
      const hC = await setup(
        [{ toolCall: "shell" }, { toolCall: "slow_tool" }, { text: "unreachable" }],
        (pi) => {
          registerDeliveryProbe(pi);
          jobTool(pi, (job) => { idsC.push(job.id); });
          pi.registerTool({
            name: "slow_tool", label: "Slow", description: "Waits", parameters: Type.Object({}),
            async execute(_id, _params, signal) {
              enteredC.open();
              await new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => resolve(), { once: true });
                void releaseC.wait.then(resolve);
              });
              return { content: [{ type: "text", text: "done" }], details: undefined };
            },
          });
        },
        "tui",
        { persistedSession: true, onExtensionError: () => {} },
      );
      const runC = hC.session.prompt("go");
      await enteredC.wait;
      expect(finishJob(idsC[0]!, "completed", `<shell_result job_id="${idsC[0]}" state="completed">BG_C</shell_result>`)).toBe(true);
      vi.spyOn(hC.session, "sendCustomMessage").mockRejectedValueOnce(new Error("queue rejected"));
      hC.session.dispose();
      releaseC.open();
      await runC.catch(() => {});
      await expect.poll(() => errors.mock.calls.length).toBeGreaterThan(0);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("queue rejected"));
    } finally {
      releaseTool.open();
      errors.mockRestore();
    }
  });

  it.each([
    ["turn_end", false],
    ["agent_before_settle", false],
    ["agent_before_settle", true],
  ] as const)("commits one receipt on raw dispose during %s (discard drafts: %s)", async (phase, discard) => {
    // Intent: Disposal during a boundary preserves exactly one receipt after the tool result, even if a later hook drops the draft.
    const entered = gate(), release = gate();
    cleanups.push(release.open);
    let tool!: ReturnType<typeof jobTool>;
    const errors: unknown[] = [];
    const atBoundary = (pi: ExtensionAPI, handler: (event: TurnEndEvent | AgentBeforeSettleEvent) => void | Promise<{ entries?: TurnEndEvent["entries"]; continue: boolean } | undefined>) => {
      if (phase === "turn_end") pi.on("turn_end", handler);
      else pi.on("agent_before_settle", handler);
    };
    const h = await setup(jobSteps, pi => {
      const finish = () => { finishJob(tool.job.id, "completed", "UNIQUE RECEIPT"); };
      if (discard) pi.on("turn_end", event => { if (!event.toolResults.length) finish(); });
      else atBoundary(pi, finish);
      registerDeliveryProbe(pi);
      tool = jobTool(pi);
      const withoutReceipt = (event: TurnEndEvent | AgentBeforeSettleEvent) =>
        event.entries.filter(entry => entry.type !== "custom_message" || entry.customType !== JOB_RESULT_MESSAGE);
      // Exercise close after the final ordinary retry, not just after the first offer.
      if (discard) pi.on("turn_end", event => ({ entries: withoutReceipt(event), continue: false }));
      atBoundary(pi, async event => {
        if (withoutReceipt(event).length === event.entries.length) return;
        entered.open();
        await release.wait;
        return { entries: discard ? [draft("replacement", "LATE HOOK")] : event.entries, continue: false };
      });
    }, "tui", { persistedSession: true, onExtensionError: error => errors.push(error) });
    const run = h.session.prompt("start");
    await Promise.race([entered.wait, run.then(() => { throw Error("Run ended before offering its receipt"); })]);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([]);
    h.session.dispose();
    release.open();
    await run;
    const branch = SessionManager.open(h.session.sessionManager.getSessionFile()!).getBranch();
    const results = branch.filter(entry => entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE);
    expect(results).toEqual([expect.objectContaining({ content: expect.stringContaining("UNIQUE RECEIPT") })]);
    const toolResult = branch.findIndex(entry => entry.type === "message" && entry.message.role === "toolResult");
    expect(toolResult).toBeGreaterThanOrEqual(0);
    expect(branch.indexOf(results[0]!)).toBeGreaterThan(toolResult);
    if (discard) expect(customEntries(h.session, "replacement")).toHaveLength(1);
    // Pi can still attempt one provider turn after disposal during a tool's turn_end.
    expect(errors).toEqual(phase === "turn_end" ? [expect.objectContaining({
      event: "turn_end", error: "turn_end could not resolve the persisted assistant entry ID",
    })] : []);
  });

  it("guards all pi-base handlers against stale ctx after direct session.dispose() with queued followUp, while runtime.dispose() prevents extra requests", async () => {
    // Intent: synchronous session.dispose() invalidates ctx before in-flight work finishes unwinding,
    // and pure Pi may still dispatch a queued followUp. pi-base handlers must never throw stale-ctx
    // errors during that unwind, while await runtime.dispose() must stop cleanly with zero extra requests.
    const settingsFile = process.env.PI_BASE_GLOBAL_SETTINGS_PATH!;
    await writeFile(settingsFile, JSON.stringify({ permission: { marker: "deny" } }));
    cleanups.push(() => rm(settingsFile, { force: true }));
    async function runWithFollowUp(useRuntime: boolean) {
      const entered = gate();
      const marker = vi.fn(async () => ({ content: [{ type: "text" as const, text: "marker" }], details: {} }));
      const checked = vi.fn();
      const onErrors: Array<{ event?: string; error?: string }> = [];
      const h = await setup(
        [{ toolCall: "slow_tool" }, { toolCall: "marker" }, { text: "done" }],
        (pi) => {
          pi.on("tool_call", event => { if (event.toolName === "marker") checked(); });
          piBaseExtension(pi);
          pi.registerTool({ name: "marker", label: "Marker", description: "Counts executions", parameters: Type.Object({}), execute: marker });
          pi.registerTool({
            name: "slow_tool", label: "Slow", description: "Waits", parameters: Type.Object({}),
            async execute(_id, _params, signal) {
              entered.open();
              await new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => resolve(), { once: true });
              });
              return { content: [{ type: "text", text: "slow_done" }], details: undefined };
            },
          });
        },
        "tui",
        { persistedSession: true, onExtensionError: (error) => onErrors.push(error as { event?: string; error?: string }) },
      );

      const run = h.session.prompt("start");
      await entered.wait;
      // Queue a quiet job result message so reminders.ts's context handler evaluates it during post-dispose unwind.
      await h.session.sendCustomMessage(
        {
          customType: JOB_RESULT_MESSAGE,
          content: "<shell_result job_id=\"jb_seed\" state=\"completed\">ok</shell_result>",
          display: true,
          details: { endedJobIds: ["jb_seed"] },
        },
        { triggerTurn: false },
      );
      await h.session.followUp("queued follow-up");
      if (useRuntime) {
        const { modelRuntime, resourceLoader, settingsManager, sessionManager } = h.session;
        const cwd = sessionManager.getCwd();
        const runtime = new AgentSessionRuntime(h.session, {
          cwd, agentDir: join(cwd, "..", "agent"), modelRuntime, resourceLoader, settingsManager, diagnostics: [],
        }, async () => { throw new Error("unused"); });
        await runtime.dispose();
      } else {
        h.session.dispose();
      }
      await run.catch(() => {});
      expect(marker).not.toHaveBeenCalled();
      expect(checked).toHaveBeenCalledTimes(useRuntime ? 0 : 1);
      return { requests: h.requests.length, onErrors };
    }

    const direct = await runWithFollowUp(false);
    const staleCtxErrors = direct.onErrors.filter((entry) => String(entry.error ?? "").includes("stale"));
    expect(staleCtxErrors).toEqual([]);

    const managed = await runWithFollowUp(true);
    expect(managed.requests).toBe(1);
    expect(managed.onErrors).toEqual([]);
  });

  it("exits before-settle when abort arrives before waiting registers and commits valid pending receipts without continuing", async () => {
    // Intent: run-scoped abort observation covers abort calls that happen before beforeSettle awaits,
    // exiting even while another job is still running and still committing valid receipts quietly.
    const reached = gate();
    const release = gate();
    cleanups.push(release.open);
    let tool!: ReturnType<typeof jobTool>;
    const jobs: ShellJob[] = [];
    const h = await setup([{ toolCall: "shell" }, { toolCall: "shell" }, { text: "waiting" }, { text: "unexpected" }], (pi) => {
      pi.on("agent_before_settle", async () => {
        reached.open();
        await release.wait;
      });
      registerDeliveryProbe(pi);
      tool = jobTool(pi, (job) => { jobs.push(job); });
    }, "print");
    const id = sessionId(h);
    const run = h.session.prompt("go");
    await reached.wait;

    // Abort while an earlier agent_before_settle handler is still running, before beforeSettle enters.
    // A quiet receipt is pending while Job 1 stays running so beforeSettle would otherwise enter its wait.
    const aborting = h.session.abort();
    await stopJobs([jobs[0]!.id], "user", "jobs_panel");
    release.open();

    const raced = await Promise.race([
      Promise.all([aborting, run]).then(() => "settled" as const),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1500)),
    ]);
    expect(raced).toBe("settled");

    expect(jobs[1]!.state).toBe("running");
    expect(tool.stopReasons).toEqual(["user"]);
    expect(jobRegistry.isWaiting(id)).toBe(false);
    expect(h.requests).toHaveLength(3);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({ endedJobIds: [jobs[0]!.id], reason: "user", cause: "jobs_panel" }),
      }),
    ]);
  });

  it("preserves wake state across manual compact while holding in print mode, and keeps prior abort paused", async () => {
    // Intent: manual compact interrupting a held finite run neither pauses wake nor undoes an earlier abort.
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup([{ toolCall: "shell" }, { text: "waiting" }, { text: "summary" }, { text: "after" }], (pi) => {
      registerDeliveryProbe(pi);
      tool = jobTool(pi);
    }, "print");
    const id = sessionId(h);
    const run = h.session.prompt("go");
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);

    await Promise.all([h.session.compact(), run]);
    expect(isJobWakePaused(id)).toBe(false);
    expect(tool.job.state).toBe("running");

    // Start a second run, abort while holding, then compact before settling: abort must win.
    const run2 = h.session.prompt("again");
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    const aborting = h.session.abort();
    const compacting = h.session.compact();
    await Promise.all([aborting, compacting, run2]);
    expect(isJobWakePaused(id)).toBe(true);
  });

  it("keeps print/json agent_settled wake synchronous so prompt() and waitForIdle() include the final answer", async () => {
    // Intent: deferring via microtask/timer would let prompt() and waitForIdle() return after 1 request;
    // synchronous registration during agent_settled must keep both requests inside the original prompt().
    for (const mode of ["print", "json"] as const) {
      let id = "";
      let sent = false;
      const h = await setup([{ text: "first answer" }, { text: "final answer" }], (pi) => {
        pi.on("session_start", (_event, ctx) => { id = ctx.sessionManager.getSessionId(); });
        registerDeliveryProbe(pi);
        pi.on("agent_settled", () => {
          if (sent) return;
          sent = true;
          receipt(id, "LATE SETTLED RECEIPT");
        });
      }, mode);
      const run = h.session.prompt("go");
      const idle = h.session.waitForIdle();
      await Promise.all([run, idle]);
      expect(h.requests).toHaveLength(2);
      const lastAssistant = [...h.session.state.messages].reverse().find((m) => m.role === "assistant");
      expect(JSON.stringify(lastAssistant)).toContain("final answer");
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(1);
    }
  });

  for (const mode of ["text", "json"] as const) {
    it(`runPrintMode (${mode}) outputs the final answer for synchronous agent_settled wake and preserves error + quiet flush on failure`, async () => {
      // Intent: verify real Pi runPrintMode stdout/stderr, exit code, and branch entries for both
      // normal synchronous agent_settled wake (2 requests + final answer) and deferred wake failure.
      for (const failDeferred of [false, true]) {
        const stdout: string[] = [];
        const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
          chunk: string | Uint8Array,
          encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
          cb?: (err?: Error | null) => void,
        ) => {
          stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
          const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
          done?.(null);
          return true;
        }) as typeof process.stdout.write);
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const lateJobId = newJobId();
        let delivered = false;
        let failOnce = false;
        try {
          const h = await setup(
            [{ text: "first answer" }, { text: "FINAL_PRINT_ANSWER" }],
            (pi) => {
              registerDeliveryProbe(pi);
              let recordedStart = false;
              pi.on("turn_end", (_event, ctx) => {
                if (recordedStart) return;
                recordedStart = true;
                h.session.sessionManager.appendMessage({
                  role: "toolResult", toolName: "shell", toolCallId: "late-start", timestamp: Date.now(),
                  content: [{ type: "text", text: "started" }],
                  details: { job: { id: lateJobId, kind: "shell", summary: "late" } }, isError: false,
                });
                void ctx;
              });
              pi.on("agent_settled", (_event, ctx) => {
                if (delivered) return;
                delivered = true;
                if (failDeferred) failOnce = true;
                sendToSession(ctx.sessionManager.getSessionId(), {
                  customType: JOB_RESULT_MESSAGE,
                  text: "LATE_PRINT_RECEIPT",
                  endedJobIds: [lateJobId],
                  jobs: [{ id: lateJobId, kind: "shell", summary: "late", outcome: "completed" }],
                }, { wake: true });
              });
            },
            mode === "json" ? "json" : "print",
          );
          const sm = h.session.sessionManager;
          const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
          const origCheck = sessionInternal._checkCompaction;
          vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
            if (failOnce) {
              failOnce = false;
              throw new Error("deferred cli failure");
            }
            return origCheck.apply(this, args);
          });
          const { modelRuntime, resourceLoader, settingsManager } = h.session;
          const cwd = sm.getCwd();
          const agentDir = join(cwd, "..", "agent");
          const runtime = new AgentSessionRuntime(h.session, {
            cwd, agentDir, modelRuntime, resourceLoader, settingsManager, diagnostics: [],
          }, async ({ sessionManager: nextSm, sessionStartEvent }) => {
            const services = await createAgentSessionServices({
              cwd, agentDir, modelRuntime,
              resourceLoaderOptions: { noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: [registerJobSupport] },
            });
            const result = await createAgentSessionFromServices({ services, sessionManager: nextSm, sessionStartEvent, model: h.session.model });
            return { ...result, services, diagnostics: services.diagnostics };
          });

          const exitCode = await runPrintMode(runtime, { mode, initialMessage: "go" });
          const rawOutput = stdout.join("");
          const branchReceipts = customEntries(h.session, JOB_RESULT_MESSAGE);
          const diag = JSON.stringify({ failDeferred, exitCode, errors: errorSpy.mock.calls, requests: h.requests.length });
          expect(exitCode, diag).toBe(failDeferred ? 1 : 0);
          expect(branchReceipts, diag).toEqual([
            expect.objectContaining({
              content: "LATE_PRINT_RECEIPT",
              details: expect.objectContaining({ endedJobIds: [lateJobId] }),
            }),
          ]);
          if (failDeferred) {
            expect(h.requests).toHaveLength(1);
            expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("deferred cli failure"));
          } else {
            expect(h.requests).toHaveLength(2);
            expect(rawOutput).toContain("FINAL_PRINT_ANSWER");
            if (mode === "json") {
              const events = rawOutput.trim().split("\n").map((line) => JSON.parse(line) as { type?: string });
              expect(events.some((event) => event.type === "agent_end" && JSON.stringify(event).includes("FINAL_PRINT_ANSWER"))).toBe(true);
            }
          }
        } finally {
          writeSpy.mockRestore();
          errorSpy.mockRestore();
        }
      }
    });
  }

  it("does not pause wake on child abort and prefers a host public ctx.signal in agent_before_settle", async () => {
    // Intent: child sessions are arbitrated by the subagent runner (not root wakePaused), and if a host
    // exposes ctx.signal on agent_before_settle, beforeSettle honors it directly without needing session.abort.
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup([{ toolCall: "shell" }, { text: "waiting" }], (pi) => {
      registerDeliveryProbe(pi);
      tool = jobTool(pi);
    }, "print");
    const id = sessionId(h);
    h.session.sessionManager.appendCustomEntry(DEPTH_ENTRY, { depth: 2 });

    const run = h.session.prompt("child start");
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
    await Promise.all([h.session.abort(), run]);
    expect(isJobWakePaused(id)).toBe(false);
    expect(tool.job.state).toBe("running");

    // Simulate a future host providing ctx.signal directly on agent_before_settle.
    const controller = new AbortController();
    const runner = h.session.extensionRunner as unknown as {
      createContext: (...args: unknown[]) => Record<string, unknown>;
    };
    const origCreateContext = runner.createContext.bind(runner);
    const spy = vi.spyOn(runner, "createContext").mockImplementation((...args) => ({
      ...origCreateContext(...args),
      signal: controller.signal,
    }));
    try {
      const boundary = h.session.extensionRunner.emitBoundary(
        { type: "agent_before_settle", outcome: "completed" },
        () => ({ contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true }),
      );
      await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
      controller.abort();
      const result = await boundary;
      expect(result.continue).toBe(false);
      expect(jobRegistry.isWaiting(id)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a holding root session's signal stop handler when a subagent registers job delivery", async () => {
    // Intent: child sessions registering job delivery must not replace the root session's SIGTERM stop handler.
    const rootStop = vi.fn(async () => {
      await stopJobs([tool.job.id], "session_closed", "quit");
    });
    const childStop = vi.fn(async () => undefined);
    let tool!: ReturnType<typeof jobTool>;
    const root = await setup(jobSteps, (pi) => {
      registerJobDelivery(pi, rootStop);
      pi.on("session_start", (_event, ctx) => {
        const id = ctx.sessionManager.getSessionId();
        cleanups.unshift(() => {
          detachSession(id);
          jobRegistry.removeForRoot(id);
        });
      });
      tool = jobTool(pi);
    }, "json");

    // Register a child session after root, mimicking subagent startup with its own ExtensionAPI binding.
    await setup([{ text: "child" }], (pi) => {
      pi.on("session_start", (_event, ctx) => {
        pi.appendEntry(DEPTH_ENTRY, { depth: 2 });
        const id = ctx.sessionManager.getSessionId();
        cleanups.unshift(() => {
          detachSession(id);
          jobRegistry.removeForRoot(id);
        });
      });
      registerJobDelivery(pi, childStop);
    }, "print");

    const run = root.session.prompt("go");
    await expect.poll(() => jobRegistry.isWaiting(sessionId(root))).toBe(true);
    expect(process.emit("SIGTERM")).toBe(true);
    await run;
    expect(rootStop).toHaveBeenCalledTimes(1);
    expect(childStop).not.toHaveBeenCalled();
  });

  for (const mode of ["print", "json"] as const) {
    it(`flushes quietly without launching an orphan turn when B arrives before a deferred wake fails in ${mode} mode`, async () => {
      // Intent: after outer _emitAgentSettled rejects, b.phase is already cleared; finite modes must
      // flush A and B quietly on wakePending release instead of launching an unawaited post-prompt turn.
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      cleanups.push(() => { errorSpy.mockRestore(); });
      const jobA = newJobId();
      const jobB = newJobId();
      const injected = new Error("finite deferred wake failed");
      let recordedStarts = false;
      let queuedA = false;
      let failOnce = false;
      const h = await setup([{ text: "first answer" }, { text: "unexpected orphan turn" }], (pi) => {
        registerDeliveryProbe(pi);
        pi.on("turn_end", () => {
          if (recordedStarts) return;
          recordedStarts = true;
          for (const id of [jobA, jobB]) {
            h.session.sessionManager.appendMessage({
              role: "toolResult", toolName: "shell", toolCallId: `start-${id}`, timestamp: Date.now(),
              content: [{ type: "text", text: "started" }],
              details: { job: { id, kind: "shell", summary: id } }, isError: false,
            });
          }
        });
        pi.on("agent_settled", (_event, ctx) => {
          if (queuedA) return;
          queuedA = true;
          failOnce = true;
          sendToSession(ctx.sessionManager.getSessionId(), {
            customType: JOB_RESULT_MESSAGE,
            text: "FINITE_A",
            endedJobIds: [jobA],
            jobs: [{ id: jobA, kind: "shell", summary: jobA, outcome: "completed" }],
          }, { wake: true });
        });
      }, mode);
      const id = sessionId(h);
      const sessionInternal = h.session as unknown as { _checkCompaction: (...args: unknown[]) => Promise<boolean> };
      const origCheck = sessionInternal._checkCompaction;
      vi.spyOn(sessionInternal, "_checkCompaction").mockImplementation(async function (this: unknown, ...args: unknown[]) {
        if (failOnce) {
          failOnce = false;
          sendToSession(id, {
            customType: JOB_RESULT_MESSAGE,
            text: "FINITE_B",
            endedJobIds: [jobB],
            jobs: [{ id: jobB, kind: "shell", summary: jobB, outcome: "completed" }],
          }, { wake: true });
          throw injected;
        }
        return origCheck.apply(this, args);
      });

      await expect(h.session.prompt("go")).rejects.toBe(injected);
      await h.session.waitForIdle();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("finite deferred wake failed"));
      expect(h.session.isIdle).toBe(true);
      expect(pendingJobOutcomes(id).size).toBe(0);
      expect(hasPendingJobWake(id)).toBe(false);
      expect(h.requests).toHaveLength(1);
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({ content: "FINITE_A", details: expect.objectContaining({ endedJobIds: [jobA] }) }),
        expect.objectContaining({ content: "FINITE_B", details: expect.objectContaining({ endedJobIds: [jobB] }) }),
      ]);
    });
  }

  it("keeps streaming close receipts whose toolResult start lands before Pi's safe flush boundary", async () => {
    // Intent: during streaming tool execution, a job's toolResult start record may not be on the branch
    // yet when beginJobShutdown queues quiet receipts; reconciliation must wait for Pi's safe flush point.
    const startedJobId = newJobId();
    const unstartedJobId = newJobId();
    const releaseTool = gate();
    let finishShutdown: (() => void) | undefined;
    let ownerId = "";

    const h = await setup([{ toolCall: "shell" }, { text: "after" }], (pi) => {
      registerDeliveryProbe(pi);
      pi.on("session_start", (_event, ctx) => { ownerId = ctx.sessionManager.getSessionId(); });
      pi.registerTool({
        name: "shell",
        label: "Shell",
        description: "Simulates streaming close before toolResult commits.",
        parameters: Type.Object({}),
        async execute() {
          sendToSession(ownerId, {
            customType: JOB_RESULT_MESSAGE,
            text: "STREAMING_CLOSE_RECEIPT",
            endedJobIds: [startedJobId],
            jobs: [{ id: startedJobId, kind: "shell", summary: "bg", outcome: "cancelled" }],
          }, { wake: false });
          sendToSession(ownerId, {
            customType: JOB_RESULT_MESSAGE,
            text: "ORPHAN_BRANCH_RECEIPT",
            endedJobIds: [unstartedJobId],
            jobs: [{ id: unstartedJobId, kind: "shell", summary: "orphan", outcome: "cancelled" }],
          }, { wake: false });
          finishShutdown = beginJobShutdown(ownerId, pi);
          finishShutdown?.();
          await releaseTool.wait;
          return {
            content: [{ type: "text", text: "started" }],
            details: { job: { id: startedJobId, kind: "shell", summary: "bg" } },
          };
        },
      });
    }, "tui");

    const prompt = h.session.prompt("run");
    await expect.poll(() => finishShutdown !== undefined).toBe(true);
    releaseTool.open();
    await prompt;
    await h.session.waitForIdle();

    const committed = customEntries(h.session, JOB_RESULT_MESSAGE);
    expect(committed).toEqual([
      expect.objectContaining({
        content: "STREAMING_CLOSE_RECEIPT",
        details: expect.objectContaining({ endedJobIds: [startedJobId] }),
      }),
    ]);
  });
});
