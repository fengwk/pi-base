import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setPendingInput, continueWithJobResults, detachSession, hasPendingJobWake, sendToSession, wakeSession } from "../src/jobs/delivery.js";
import { finishJob, startJob, stopJobs, type JobControl } from "../src/jobs/control.js";
import { newJobId } from "../src/jobs/ids.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { jobRegistry, type ShellJob, type StopReason } from "../src/jobs/registry.js";
import { observePiSessions } from "../src/pi-session.js";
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

  it("releases the owner's hold when its last stop handler rejects", async () => {
    // Intent: a rejected stop still ends the job and rechecks the hold with a quiet failure receipt.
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
    expect(tool.job).toMatchObject({ state: "ended", outcome: "failed" });
    await expect.poll(() => jobRegistry.isWaiting(id)).toBe(false);
    await run;
    expect(h.requests).toHaveLength(2);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toMatchObject([{ content: expect.stringContaining("stop failed") }]);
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
});
