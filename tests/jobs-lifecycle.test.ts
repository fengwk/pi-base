import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { join } from "node:path";
import { AgentSessionRuntime, createAgentSessionFromServices, createAgentSessionServices, SessionManager, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { finishJob, stopJobs, startJob } from "../src/jobs/control.js";
import { sendToSession } from "../src/jobs/delivery.js";
import { newJobId } from "../src/jobs/ids.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { JOB_RESULT_MESSAGE, readEndedJobIds, readJobStart } from "../src/jobs/records.js";
import { jobRegistry, type ShellJob, type StopReason } from "../src/jobs/registry.js";
import { observePiSessions } from "../src/pi-session.js";
import { cleanups, customEntries, gate, setup, type Harness } from "./support/offline-session.js";

observePiSessions();

type Stop = { id: string; reason: StopReason };
type ConfirmCall = { title: string; message: string };

function registerLifecycleProbe(pi: ExtensionAPI, options: LifecycleProbeOptions): void {
  registerJobSupport(pi);
  pi.registerTool({
    name: "shell", label: "Start test job", description: "Starts a fake job for lifecycle tests.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const id = newJobId();
      const sessionId = ctx.sessionManager.getSessionId();
      const summary = "npm run e2e";
      const job: ShellJob = {
        id, kind: "shell", ownerSessionId: sessionId, rootSessionId: sessionId,
        startedAt: Date.now(), summary, state: "running", command: summary, workdir: ctx.cwd,
        pid: 123, outputPath: "/tmp/test-job.log", deadlineAt: Date.now() + 60_000,
      };
      startJob(job, {
        stop: async (reason) => {
          options.stopCalls.push({ id, reason });
          await options.onStop?.();
          return `<shell_result command="${summary}" state="cancelled">fake stop</shell_result>`;
        },
      });
      cleanups.unshift(async () => { await stopJobs([id], "model"); });
      return {
        content: [{ type: "text", text: "Fake job started." }],
        details: { job: { id, kind: "shell", summary, outputPath: job.outputPath } },
      };
    },
  });
}

type LifecycleProbeOptions = {
  stopCalls: Stop[];
  onStop?: () => Promise<void>;
  confirmCalls?: ConfirmCall[];
  confirmAnswer?: boolean;
  notifications?: string[];
};

function lifecycleUI(options: LifecycleProbeOptions): (ui: ExtensionUIContext) => ExtensionUIContext {
  return (ui) => ({
    ...ui,
    ...(options.confirmCalls ? {
      confirm: async (title, message) => {
        options.confirmCalls!.push({ title, message });
        return options.confirmAnswer ?? false;
      },
    } : {}),
    ...(options.notifications ? {
      notify: (message) => { options.notifications!.push(message); },
    } : {}),
  });
}

async function startOneJob(
  steps: Array<{ text: string } | { toolCall: string } | { block: true }>, options: LifecycleProbeOptions,
  mode: ExtensionContext["mode"] = "tui", persistedSession = false,
): Promise<Harness> {
  const h = await setup(steps, (pi) => registerLifecycleProbe(pi, options), mode, {
    uiContext: lifecycleUI(options), persistedSession,
  });
  await h.session.prompt("start a fake background job");
  return h;
}

function sessionId(h: Harness): string {
  return h.session.sessionManager.getSessionId();
}

describe("background job lifecycle on real Pi sessions", () => {
  it("keeps dispatched jobs on interrupt and delivers their results without restarting", async () => {
    // Intent: an input during abort and a result after abort both survive until the user's next request.
    const stopCalls: Stop[] = [];
    const notifications: string[] = [];
    const uiOptions = { stopCalls, notifications };
    const h = await setup([{ toolCall: "shell" }, { block: true }, { text: "read results" }], (pi) => {
      registerLifecycleProbe(pi, uiOptions);
      pi.on("agent_end", (_event, ctx) => {
        if (!ctx.signal?.aborted) return;
        sendToSession(ctx.sessionManager.getSessionId(), {
          customType: "probe-abort-input", text: "Queued during abort", endedJobIds: [],
        }, { wake: true });
      });
    }, "tui", { uiContext: lifecycleUI(uiOptions), persistedSession: true });
    const run = h.session.prompt("start then interrupt");
    await expect.poll(() => h.requests.length).toBe(2);
    const job = jobRegistry.owned(sessionId(h))[0]!;
    await h.session.abort();
    await run;

    expect(stopCalls).toEqual([]);
    expect(job.state).toBe("running");
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([]);
    expect(customEntries(h.session, "probe-abort-input")).toHaveLength(1);
    expect(notifications).toEqual([]);
    expect(finishJob(job.id, "completed", "AFTER INTERRUPT")).toBe(true);
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(2);
    const branch = SessionManager.open(h.session.sessionManager.getSessionFile()!).getBranch();
    expect(branch.filter(e => e.type === "custom_message" && e.customType === JOB_RESULT_MESSAGE))
      .toMatchObject([{ details: { endedJobIds: [job.id], jobs: [{ outcome: "completed" }] } }]);
    await h.session.prompt("continue");
    expect(h.requests).toHaveLength(3);
    expect(JSON.stringify(h.requests[2])).toContain("Queued during abort");
    expect(JSON.stringify(h.requests[2]).split("AFTER INTERRUPT")).toHaveLength(2);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(1);
  });

  for (const [eventReason, cause] of [
    ["quit", "quit"], ["reload", "reload"], ["new", "switch"], ["resume", "switch"], ["fork", "fork"],
  ] as const) {
    it(`stops before detaching on session_shutdown(${eventReason}) and persists the receipt in the outgoing transcript`, async () => {
      // Intent: real runtime replacements must await cleanup before invalidating the outgoing SDK binding.
      const stopCalls: Stop[] = [];
      const entered = gate(), release = gate();
      const h = await startOneJob([{ toolCall: "shell" }, { text: "job started" }, { block: true }], {
        stopCalls, confirmAnswer: true, confirmCalls: [], onStop: async () => { entered.open(); await release.wait; },
      }, "tui", true);
      cleanups.unshift(release.open);
      const id = jobRegistry.owned(sessionId(h))[0]!.id;
      const { modelRuntime, resourceLoader, settingsManager, sessionManager } = h.session;
      const cwd = sessionManager.getCwd(), agentDir = join(cwd, "..", "agent");
      const runtime = new AgentSessionRuntime(h.session, {
        cwd, agentDir, modelRuntime, resourceLoader, settingsManager, diagnostics: [],
      }, async ({ sessionManager, sessionStartEvent }) => {
        const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime,
          resourceLoaderOptions: { noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: [registerJobSupport] },
        });
        const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: h.session.model });
        return { ...result, services, diagnostics: services.diagnostics };
      });
      runtime.setRebindSession(session => session.bindExtensions({ mode: "tui" }));
      if (eventReason !== "quit") cleanups.push(() => runtime.dispose());
      const leaf = sessionManager.getLeafId()!;
      // Intent: only shutdown owns the job's final cause, whether Pi aborts before quit (1.9) or not (1.2).
      const run = eventReason === "quit" ? h.session.prompt("still running") : undefined;
      if (run) await expect.poll(() => h.requests.length).toBe(3);
      const transition = eventReason === "new" ? runtime.newSession()
        : eventReason === "resume" ? runtime.switchSession(SessionManager.open(sessionManager.getSessionFile()!, sessionManager.getSessionDir()).createBranchedSession(leaf)!)
        : eventReason === "fork" ? runtime.fork(leaf, { position: "at" })
        : eventReason === "reload" ? h.session.reload() : runtime.dispose();
      await entered.wait;
      expect(runtime.session).toBe(h.session);
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(0);
      release.open();
      await Promise.all([transition, run]);
      if (runtime.session !== h.session) expect(customEntries(runtime.session, JOB_RESULT_MESSAGE)).toHaveLength(0);

      expect(stopCalls).toEqual([{ id, reason: "session_closed" }]);
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({ endedJobIds: [id], reason: "session_closed", cause }),
        }),
      ]);
      expect(jobRegistry.get(id)).toBeUndefined();
    });
  }

  it("reports cleanup failure on shutdown", async () => {
    // Intent: failed stops warn the user and leave an accurate receipt in the outgoing session.
    const notifications: string[] = [];
    const h = await startOneJob([{ toolCall: "shell" }, { text: "started" }], {
      stopCalls: [], notifications, onStop: async () => { throw Error("still running"); },
    });
    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
    expect(notifications).toEqual([expect.stringContaining("still running")]);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toMatchObject([{ details: { jobs: [{ outcome: "failed" }] } }]);
  });

  it("keeps the stop receipt in the outgoing file, not Pi's persisted fork snapshot", async () => {
    // Intent: Pi's persisted fork copies the selected branch before shutdown, so the old session receives the stop receipt and the fork retains only the start.
    const stopCalls: Stop[] = [];
    const confirmCalls: ConfirmCall[] = [];
    const options = { stopCalls, confirmCalls, confirmAnswer: true };
    const h = await startOneJob([{ toolCall: "shell" }, { text: "job started" }], options, "tui", true);
    const outgoingFile = h.session.sessionManager.getSessionFile();
    expect(outgoingFile).toBeDefined();
    const sessionDir = h.session.sessionManager.getSessionDir();
    const id = jobRegistry.owned(sessionId(h))[0]!.id;
    const leafId = h.session.sessionManager.getLeafId()!;

    const beforeFork = await h.session.extensionRunner.emit({
      type: "session_before_fork", entryId: leafId, position: "at",
    });
    const snapshotManager = SessionManager.open(outgoingFile!, sessionDir);
    const forkFile = snapshotManager.createBranchedSession(leafId);
    expect(beforeFork).toBeUndefined();
    expect(forkFile).toBeDefined();
    expect(confirmCalls).toHaveLength(1);

    const forked = SessionManager.open(forkFile!, sessionDir);
    const forkedBranch = forked.getBranch();
    expect(forkedBranch.some((entry) => entry.type === "message" && entry.message.role === "toolResult"
      && readJobStart(entry.message.details)?.id === id)).toBe(true);
    expect(forkedBranch.some((entry) => entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE)).toBe(false);

    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "fork" });

    const outgoingBranch = SessionManager.open(outgoingFile!, sessionDir).getBranch();
    expect(stopCalls).toEqual([{ id, reason: "session_closed" }]);
    expect(outgoingBranch.some((entry) => entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE
      && readEndedJobIds(entry.details).includes(id))).toBe(true);
    expect(SessionManager.open(forkFile!, sessionDir).getBranch().some((entry) =>
      entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE)).toBe(false);
  });

  it("asks before switching or forking, lists the jobs in the §11.5 confirmation, and cancels when declined", async () => {
    // Intent: session_before_switch and session_before_fork share the prescribed job list and honor a declined confirmation.
    const stopCalls: Stop[] = [];
    const confirmCalls: ConfirmCall[] = [];
    const h = await setup([
      { toolCall: "shell" }, { text: "first job started" },
      { toolCall: "shell" }, { text: "second job started" },
    ], (pi) => registerLifecycleProbe(pi, { stopCalls }), "tui", {
      uiContext: lifecycleUI({ stopCalls, confirmCalls, confirmAnswer: false }),
    });
    await h.session.prompt("start first job");
    await h.session.prompt("start second job");
    const switchResult = await h.session.extensionRunner.emit({
      type: "session_before_switch", reason: "resume", targetSessionFile: "/tmp/other-session.jsonl",
    });
    const forkResult = await h.session.extensionRunner.emit({
      type: "session_before_fork", entryId: h.session.sessionManager.getLeafId()!, position: "at",
    });

    expect(switchResult).toEqual({ cancel: true });
    expect(forkResult).toEqual({ cancel: true });
    expect(confirmCalls).toHaveLength(2);
    for (const { message } of confirmCalls) {
      expect(message).toMatch(/^2 background jobs will be stopped:\n- \$ npm run e2e \(running .+\)\n- \$ npm run e2e \(running .+\)\nContinue\?$/);
    }
    expect(stopCalls).toEqual([]);
    expect(jobRegistry.owned(sessionId(h))).toHaveLength(2);
  });

  it("does not request confirmation when the session has no UI", async () => {
    // Intent: print/json sessions skip confirmations entirely rather than invoking UI dialogs they cannot display.
    const stopCalls: Stop[] = [];
    const confirmCalls: ConfirmCall[] = [];
    let hasUI = true;
    const h = await setup([], (pi) => {
      registerLifecycleProbe(pi, { stopCalls });
      pi.on("session_start", (_event, ctx) => { hasUI = ctx.hasUI; });
    }, "print");
    const ownerSessionId = sessionId(h);
    const id = newJobId();
    startJob({
      id, kind: "shell", ownerSessionId, rootSessionId: ownerSessionId, startedAt: Date.now(),
      summary: "test command", state: "running", command: "test command", workdir: "/tmp",
      pid: 123, outputPath: "/tmp/test-job.log", deadlineAt: Date.now() + 60_000,
    }, { stop: async (reason) => { stopCalls.push({ id, reason }); return "fake stop"; } });
    cleanups.unshift(async () => {
      await stopJobs([id], "model");
      jobRegistry.removeForRoot(ownerSessionId);
    });

    const result = await h.session.extensionRunner.emit({
      type: "session_before_switch", reason: "new", targetSessionFile: "/tmp/unused-session.jsonl",
    });

    expect(hasUI).toBe(false);
    expect(confirmCalls).toEqual([]);
    expect(result).toBeUndefined();
    expect(jobRegistry.owned(ownerSessionId)).toHaveLength(1);
  });

  it("checks the target tree branch before confirmation and stops only jobs whose start record leaves the branch", async () => {
    // Intent: /tree can be declined; confirming stops only jobs outside the target branch, without a receipt.
    const stopCalls: Stop[] = [];
    const confirmCalls: ConfirmCall[] = [];
    const options = { stopCalls, confirmCalls, confirmAnswer: false };
    const h = await setup([
      { toolCall: "shell" }, { text: "first answer" },
      { toolCall: "shell" }, { text: "second answer" },
    ], (pi) => registerLifecycleProbe(pi, options), "tui", { uiContext: lifecycleUI(options) });
    await h.session.prompt("start first job");
    const firstJobId = jobRegistry.owned(sessionId(h))[0]!.id;
    await h.session.prompt("start second job");
    const [firstJob, secondJob] = jobRegistry.owned(sessionId(h));
    const branch = h.session.sessionManager.getBranch();
    const firstAnswer = branch.find((entry) => entry.type === "message" && entry.message.role === "assistant"
      && entry.message.content.some((part) => part.type === "text" && part.text === "first answer"));
    expect(firstAnswer).toBeDefined();

    const originalLeaf = h.session.sessionManager.getLeafId();
    const declined = await h.session.navigateTree(firstAnswer!.id, { summarize: false });
    expect(declined.cancelled).toBe(true);
    expect(h.session.sessionManager.getLeafId()).toBe(originalLeaf);
    expect(stopCalls).toEqual([]);

    options.confirmAnswer = true;
    const result = await h.session.navigateTree(firstAnswer!.id, { summarize: false });

    expect(result.cancelled).toBe(false);
    expect(firstJob?.id).toBe(firstJobId);
    expect(secondJob).toBeDefined();
    expect(confirmCalls).toHaveLength(2);
    expect(confirmCalls[0]!.message).toMatch(/^1 background job will be stopped:\n- \$ npm run e2e/);
    expect(stopCalls).toEqual([{ id: secondJob!.id, reason: "branch_left" }]);
    expect(jobRegistry.get(firstJobId)?.state).toBe("running");
    expect(jobRegistry.get(secondJob!.id)).toBeUndefined();
    expect(secondJob!.state).toBe("ended");
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(0);
  });

  it("does not confirm or stop jobs whose start records remain on the selected tree branch", async () => {
    // Intent: a /tree target on the current job-start branch needs no confirmation and leaves that owned job running.
    const stopCalls: Stop[] = [];
    const confirmCalls: ConfirmCall[] = [];
    const h = await startOneJob([{ toolCall: "shell" }, { text: "job started" }], {
      stopCalls, confirmCalls, confirmAnswer: true,
    });
    const leafId = h.session.sessionManager.getLeafId()!;

    const result = await h.session.navigateTree(leafId, { summarize: false });

    expect(result.cancelled).toBe(false);
    expect(confirmCalls).toEqual([]);
    expect(stopCalls).toEqual([]);
    expect(jobRegistry.owned(sessionId(h))).toHaveLength(1);
  });

  for (const mode of ["print", "json"] as const) {
    it(`disposes a held ${mode} runtime cleanly without finishing jobs manually`, async () => {
      // Intent: runtime.dispose() in finite modes aborts the held beforeSettle wait first, then emits
      // session_shutdown(quit) so lifecycle stops owned jobs and persists the quit receipt before invalidating.
      const stopCalls: Stop[] = [];
      const h = await setup([{ toolCall: "shell" }, { text: "holding" }], (pi) => registerLifecycleProbe(pi, { stopCalls }), mode);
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

      const run = h.session.prompt("start job");
      await expect.poll(() => jobRegistry.isWaiting(id)).toBe(true);
      const jobId = jobRegistry.owned(id)[0]!.id;

      await Promise.all([runtime.dispose(), run]);

      expect(stopCalls).toEqual([{ id: jobId, reason: "session_closed" }]);
      expect(jobRegistry.get(jobId)).toBeUndefined();
      expect(jobRegistry.isWaiting(id)).toBe(false);
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({ endedJobIds: [jobId], reason: "session_closed", cause: "quit" }),
        }),
      ]);
    });
  }
});
