import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachSession, detachSession } from "../src/jobs/delivery.js";
import { finishJob, finishJobAfter, startJob, stopJobs, stopOwnedJobs, stopSelectedJobs } from "../src/jobs/control.js";
import { JOB_RESULT_MESSAGE, readBranchJobRecords, readJobResults } from "../src/jobs/records.js";
import { validateJobCancelArgs } from "../src/schemas/jobs.js";
import { jobRegistry, type ShellJob, type StopCause, type StopReason, type SubagentJob } from "../src/jobs/registry.js";

const naturalOutcomes: readonly Parameters<typeof finishJobAfter>[1][] = ["completed", "failed", "timed_out"];
void naturalOutcomes;
// @ts-expect-error unknown is an outcome record, never a natural completion or model stop action
const unknownNatural: Parameters<typeof finishJobAfter>[1] = "unknown";
void unknownNatural;

let fixtureNumber = 0;
const attached: string[] = [];
const roots: string[] = [];

function fixture() {
  const root = `jobs-control-root-${++fixtureNumber}`;
  let jobNumber = 0;
  roots.push(root);
  return {
    root,
    shell(ownerSessionId = root): ShellJob {
      const id = `${root}-shell-${++jobNumber}`;
      return {
        id, kind: "shell", ownerSessionId, rootSessionId: root, startedAt: jobNumber,
        summary: `command ${jobNumber}`, state: "running", command: "echo test", workdir: "/tmp",
        pid: 100 + jobNumber, outputPath: "/tmp/output.log", deadlineAt: Date.now() + 60_000,
      };
    },
    subagent(ownerSessionId: string, sessionId: string): SubagentJob {
      const id = `${root}-subagent-${++jobNumber}`;
      return {
        id, kind: "subagent", ownerSessionId, rootSessionId: root, startedAt: jobNumber,
        summary: `task ${jobNumber}`, state: "running", sessionId, agentType: "explorer", turns: 0, toolCount: 0,
      };
    },
    owner(sessionId: string) {
      const sendMessage = vi.fn();
      attachSession(sessionId, { sendMessage } as unknown as ExtensionAPI, "tui");
      attached.push(sessionId);
      return sendMessage;
    },
  };
}

afterEach(async () => {
  for (const sessionId of attached.splice(0)) detachSession(sessionId);
  for (const root of roots.splice(0)) {
    await stopOwnedJobs(root, "model");
    jobRegistry.removeForRoot(root);
  }
});

describe("job stop control", () => {
  it("uses the prescribed introduction for each stop reason and cause", async () => {
    // Intent: the §10.6 introduction identifies the stop source, including singular panel stops.
    const cases: Array<{ reason: StopReason; cause?: StopCause; intro: string }> = [
      { reason: "user", cause: "jobs_panel", intro: "The user requested a stop for this background job:" },
      { reason: "owner_stopped", intro: "The owning job was stopping, so shutdown was requested for its background jobs." },
      { reason: "session_closed", cause: "quit", intro: "pi is exiting and requested shutdown of these background jobs:" },
      { reason: "session_closed", cause: "switch", intro: "The session switched. Shutdown was requested for these background jobs:" },
      { reason: "session_closed", cause: "fork", intro: "This session was forked. Shutdown was requested for these background jobs in the original session:" },
      { reason: "session_closed", cause: "reload", intro: "pi reloaded its extensions. Shutdown was requested for these background jobs:" },
    ];
    for (const { reason, cause, intro } of cases) {
      const f = fixture();
      const sendMessage = f.owner(f.root);
      const job = f.shell();
      const block = `<shell_result id="${job.id}" state="cancelled">stopped</shell_result>`;
      startJob(job, { stop: async () => block });
      await stopJobs([job.id], reason, cause);
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        customType: JOB_RESULT_MESSAGE,
        content: `<system_reminder>\n${intro}\n${block}\n</system_reminder>`,
      }), { triggerTurn: false });
    }

    const f = fixture();
    const sendMessage = f.owner(f.root);
    const first = f.shell();
    const second = f.shell();
    for (const job of [first, second]) {
      startJob(job, { stop: async () => `<shell_result id="${job.id}" state="cancelled">stopped</shell_result>` });
    }
    await stopJobs([first.id, second.id], "user", "jobs_panel");
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      customType: JOB_RESULT_MESSAGE,
      content: expect.stringMatching(/^<system_reminder>\nThe user requested a stop for these background jobs:\n/),
    }), expect.any(Object));
  });

  it("rejects missing or invalid receipt causes before stopping any jobs", async () => {
    // Intent: user and session-closed stops require a concrete UI/lifecycle cause and fail before side effects.
    const f = fixture();
    const job = f.shell();
    const stop = vi.fn(async () => "stopped");
    startJob(job, { stop });
    await expect(stopJobs([job.id], "user")).rejects.toThrow("Invalid stop cause for user: missing.");
    await expect(stopJobs([job.id], "session_closed", "jobs_panel")).rejects.toThrow("Invalid stop cause for session_closed: jobs_panel.");
    expect(stop).not.toHaveBeenCalled();
    expect(job.state).toBe("running");
  });

  it("writes one combined cancelled receipt with structured details and no action advice", async () => {
    // Intent: stop receipts preserve one UI summary per ended job and wrap the exact handler blocks in a system reminder.
    const f = fixture();
    const sendMessage = f.owner(f.root);
    const shell = f.shell();
    const agent = f.subagent(f.root, `${f.root}-worker`);
    startJob(shell, { stop: async () => `<shell_result id="${shell.id}" state="cancelled">shell stopped</shell_result>` });
    startJob(agent, { stop: async () => "agent stopped" });

    await stopJobs([shell.id, agent.id], "user", "jobs_panel");

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({
      customType: JOB_RESULT_MESSAGE,
      content: `<system_reminder>\nThe user requested a stop for these background jobs:\n<shell_result id="${shell.id}" state="cancelled">shell stopped</shell_result>\nagent stopped\n</system_reminder>`,
      display: true,
      details: {
        endedJobIds: [shell.id, agent.id],
        jobs: [
          { id: shell.id, kind: "shell", summary: shell.summary, outcome: "cancelled", durationMs: expect.any(Number) },
          { id: agent.id, kind: "subagent", summary: agent.summary, outcome: "cancelled", durationMs: expect.any(Number), agentType: "explorer" },
        ],
        reason: "user",
        cause: "jobs_panel",
      },
    }, { triggerTurn: false });
  });

  it("does not send receipts for model/branch-left stops and only wakes a working subagent owner for user stops", async () => {
    // Intent: quiet stop reasons stay quiet, while a user stop wakes only an owner whose own subagent job is still running.
    const f = fixture();
    const rootSend = f.owner(f.root);
    const worker = `${f.root}-worker`;
    const workerSend = f.owner(worker);
    const rootJob = f.shell();
    const parent = f.subagent(f.root, worker);
    const workerJob = f.shell(worker);
    startJob(rootJob, { stop: async () => "root stop" });
    startJob(parent, { stop: async () => "parent stop" });
    startJob(workerJob, { stop: async () => "worker stop" });

    await stopJobs([rootJob.id], "user", "jobs_panel");
    expect(rootSend).toHaveBeenCalledWith(expect.any(Object), { triggerTurn: false });
    await stopJobs([workerJob.id], "user", "jobs_panel");
    expect(workerSend).toHaveBeenCalledWith(expect.any(Object), { triggerTurn: true });

    // If the subagent owner enters stopping while a user-stop cleanup is still in flight, record quietly.
    const lateShell = f.shell(worker);
    let releaseLate!: () => void;
    startJob(lateShell, { stop: () => new Promise<string>(resolve => { releaseLate = () => resolve("late stopped"); }) });
    const lateStop = stopJobs([lateShell.id], "user", "jobs_panel");
    jobRegistry.markStopping(parent.id);
    releaseLate();
    await lateStop;
    expect(workerSend).toHaveBeenLastCalledWith(expect.any(Object), { triggerTurn: false });

    const quiet = f.shell();
    startJob(quiet, { stop: async () => "quiet stop" });
    const before = rootSend.mock.calls.length;
    await stopJobs([quiet.id], "model");
    expect(rootSend).toHaveBeenCalledTimes(before);
    const branch = f.shell();
    startJob(branch, { stop: async () => "branch stop" });
    await stopJobs([branch.id], "branch_left");
    expect(rootSend).toHaveBeenCalledTimes(before);
  });

  it("stops recursive descendants before parents, runs sibling stops in parallel, and waits for every handler", async () => {
    // Intent: a selected subagent is not ended until all nested and sibling work has fully stopped.
    const f = fixture();
    f.owner(f.root);
    const childSession = `${f.root}-child`;
    f.owner(childSession);
    const grandchildSession = `${f.root}-grandchild`;
    f.owner(grandchildSession);
    const parent = f.subagent(f.root, childSession);
    const childOne = f.shell(childSession);
    const childTwo = f.shell(childSession);
    const nested = f.subagent(childSession, grandchildSession);
    const leaf = f.shell(grandchildSession);
    const jobs = [parent, childOne, childTwo, nested, leaf];
    const called: string[] = [];
    const releases = new Map<string, () => void>();
    for (const job of jobs) {
      startJob(job, { stop: () => {
        called.push(job.id);
        return new Promise<string>((resolve) => {
          releases.set(job.id, () => resolve(`<${job.kind === "shell" ? "shell" : "subagent"}_result id="${job.id}" state="cancelled">done</${job.kind === "shell" ? "shell" : "subagent"}_result>`));
        });
      } });
    }

    let settled = false;
    const stopping = stopJobs([parent.id], "user", "jobs_panel").then((ids) => {
      settled = true;
      return ids;
    });
    await vi.waitFor(() => expect(called).toHaveLength(3));
    expect(called).toEqual(expect.arrayContaining([childOne.id, childTwo.id, leaf.id]));
    expect(called).not.toContain(nested.id);
    expect(called).not.toContain(parent.id);

    releases.get(childOne.id)!();
    await Promise.resolve();
    expect(settled).toBe(false);
    releases.get(childTwo.id)!();
    releases.get(leaf.id)!();
    await vi.waitFor(() => expect(called).toContain(nested.id));
    expect(called).not.toContain(parent.id);
    releases.get(nested.id)!();
    await vi.waitFor(() => expect(called).toContain(parent.id));
    expect(settled).toBe(false);
    releases.get(parent.id)!();

    const ended = await stopping;
    expect(ended).toHaveLength(jobs.length);
    expect(ended).toEqual(expect.arrayContaining(jobs.map(({ id }) => id)));
    expect(jobs.every((job) => job.state === "ended" && job.outcome === "cancelled")).toBe(true);
  });

  it.each([
    ["jobs_panel", "the user requested a stop in the jobs panel"],
    ["quit", "pi is exiting"],
    ["model", "the model requested cancellation"],
    ["timed_out", "an ancestor job timed out"],
    ["failed", "an ancestor job failed"],
  ] as const)("keeps the first %s trigger across two quiet recursive stops", async (origin, text) => {
    // Intent: a later panel stop cannot claim the leaf or turn inherited provenance into a wake.
    const f = fixture();
    const parent = f.subagent(f.root, `${f.root}-parent`);
    const child = f.subagent(parent.sessionId, `${f.root}-child`);
    const leaf = f.shell(child.sessionId);
    const root = f.owner(f.root), middle = f.owner(parent.sessionId), last = f.owner(child.sessionId);
    for (const job of [parent, child, leaf]) startJob(job, {
      stop: async () => job.kind === "shell" && job.ending?.intent.kind === "cancel" && job.ending.intent.origin === "quit"
        ? { block: job.id, cleanup: "deferred_on_quit" }
        : job.id,
    });
    if (origin === "timed_out" || origin === "failed") finishJobAfter(parent.id, origin, async () => parent.id);
    else if (origin === "jobs_panel") void stopJobs([parent.id], "user", origin);
    else if (origin === "quit") void stopJobs([parent.id], "session_closed", origin);
    else void stopJobs([parent.id], origin);
    const [joined] = await stopSelectedJobs([leaf.id], "user", "jobs_panel");
    await parent.ending!.done;
    expect(joined).toMatchObject({ won: false, intent: { by: "owner_stopped", origin } });
    for (const [send, id] of [[middle, child.id], [last, leaf.id]] as const) {
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        content: expect.stringContaining(`Original trigger: ${text}.\n${id}`),
        details: expect.objectContaining({ reason: "owner_stopped", origin, endedJobIds: [id] }),
      }), { triggerTurn: false });
      expect(send.mock.calls[0][0].details.cause).toBeUndefined();
    }
    expect(root).toHaveBeenCalledTimes(origin === "model" ? 0 : 1);
    if (origin === "quit") expect(root.mock.calls[0][0].details.jobs[0].cleanup).toBe("deferred_on_quit");
  });

  it("seals every descendant before notifying synchronous registry subscribers", async () => {
    // Intent: a reentrant stop listener cannot dispatch into a sibling or the subtree being closed.
    const f = fixture();
    const parent = f.subagent(f.root, `${f.root}-child`);
    const child = f.shell(parent.sessionId);
    for (const job of [parent, child]) startJob(job, { stop: async () => "stopped" });
    const snapshots: string[] = [];
    const release = jobRegistry.onChange(() => snapshots.push(`${parent.state}/${child.state}`));
    try { await stopJobs([parent.id, child.id], "model"); } finally { release(); }
    expect(snapshots[0]).toBe("stopping/stopping");
  });

  it("fences launching children synchronously, then waits for their cleanup", async () => {
    // Intent: cancel can race a child registering after spawn. Its release must precede the parent's abort.
    const f = fixture();
    const parent = f.subagent(f.root, `${f.root}-worker`);
    const abort = vi.fn(async () => "aborted");
    startJob(parent, { stop: abort });
    const opening = jobRegistry.reserve(parent.sessionId, f.root, undefined, "shell");
    const stop = stopSelectedJobs([parent.id], "model");
    try {
      expect(opening.signal.aborted).toBe(true);
      expect(() => jobRegistry.reserve(parent.sessionId, f.root)).toThrow(/stopping/);
      await new Promise(resolve => setImmediate(resolve));
      expect(abort).not.toHaveBeenCalled();
    } finally { opening.release(); await stop; }
    expect(abort).toHaveBeenCalledOnce();
  });

  it("reports user cancellation with unconfirmed cleanup as unknown alongside confirmed siblings", async () => {
    // Intent: a rejected handler cannot be recorded as confirmed cancellation.
    const f = fixture();
    const sendMessage = f.owner(f.root);
    const failed = f.shell();
    const sibling = f.shell();
    const failure = new Error("\x1b[31mstop failed\x1b[0m</error> &");
    startJob(failed, { stop: async () => { throw failure; } });
    startJob(sibling, { stop: async () => "sibling stopped" });

    await expect(stopJobs([failed.id, sibling.id], "user", "jobs_panel")).rejects.toThrow("stop failed");
    expect(failed).toMatchObject({ state: "ended", outcome: "unknown" });
    expect(sibling).toMatchObject({ state: "ended", outcome: "cancelled" });
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: expect.stringMatching(/The user requested a stop.*\n.*state="unknown">\n<error>Stop unconfirmed.*stop failed&lt;\/error&gt; &amp;[\s\S]*sibling stopped/),
      details: expect.objectContaining({ reason: "user", cause: "jobs_panel", endedJobIds: [failed.id, sibling.id], jobs: [
        expect.objectContaining({ outcome: "unknown", cleanup: "unconfirmed" }),
        expect.objectContaining({ outcome: "cancelled" }),
      ] }),
    }), { triggerTurn: false });
  });

  it("keeps user unconfirmed cancellation unknown with intent and owner-scoped delivery", async () => {
    // Intent: unknown outcome + unconfirmed cleanup + cancel intent stay consistent; root never wakes,
    // a still-running direct subagent owner may process it, and non-user cleanup failure stays failed.
    const f = fixture();
    const parentSession = `${f.root}-parent-session`;
    const rootSend = f.owner(f.root), childOwnerSend = f.owner(parentSession);
    const rootJob = f.shell();
    const parentJob = f.subagent(f.root, parentSession);
    const childJob = f.shell(parentSession);
    startJob(rootJob, { stop: async () => ({ block: "ignored", cleanup: "unconfirmed", error: "still alive" }) });
    startJob(parentJob, { stop: async () => "parent running" });
    startJob(childJob, { stop: async () => ({ block: "ignored", cleanup: "unconfirmed", error: "child still alive" }) });

    const [rootEnd] = await stopSelectedJobs([rootJob.id], "user", "jobs_panel");
    expect(rootEnd).toMatchObject({
      outcome: "unknown", cleanup: "unconfirmed",
      intent: { kind: "cancel", by: "user", cause: "jobs_panel" },
      error: expect.stringContaining("Stop unconfirmed"),
    });
    expect(rootSend).toHaveBeenLastCalledWith(expect.objectContaining({
      content: expect.stringContaining('state="unknown"'),
      details: expect.objectContaining({
        reason: "user", cause: "jobs_panel",
        jobs: [expect.objectContaining({ outcome: "unknown", cleanup: "unconfirmed" })],
      }),
    }), { triggerTurn: false });
    expect(rootSend.mock.calls.at(-1)![0].content).not.toContain('state="failed"');

    const rootDetails = rootSend.mock.calls.at(-1)![0].details;
    expect(readJobResults(rootDetails)).toEqual([
      expect.objectContaining({ id: rootJob.id, outcome: "unknown", cleanup: "unconfirmed" }),
    ]);
    const branch = [
      { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: { id: rootJob.id, kind: "shell", summary: rootJob.summary } } } },
      { type: "custom_message", customType: JOB_RESULT_MESSAGE, details: rootDetails },
    ] as unknown as SessionEntry[];
    const records = readBranchJobRecords(branch);
    expect(records.ended.has(rootJob.id)).toBe(true);
    expect(records.outcomes.get(rootJob.id)).toBe("unknown");
    expect(records.cleanup.get(rootJob.id)).toBe("unconfirmed");

    await stopSelectedJobs([childJob.id], "user", "jobs_panel");
    expect(childOwnerSend).toHaveBeenLastCalledWith(expect.objectContaining({
      details: expect.objectContaining({
        reason: "user",
        jobs: [expect.objectContaining({ outcome: "unknown", cleanup: "unconfirmed" })],
      }),
    }), { triggerTurn: true });
    expect(rootSend).toHaveBeenCalledTimes(1);

    const modelJob = f.shell();
    startJob(modelJob, { stop: async () => { throw new Error("model stop unconfirmed"); } });
    const [modelEnd] = await stopSelectedJobs([modelJob.id], "model");
    expect(modelEnd).toMatchObject({ intent: { kind: "cancel", by: "model" }, outcome: "failed", cleanup: "unconfirmed" });
    expect(() => validateJobCancelArgs({ ids: [modelJob.id], outcome: "unknown" })).toThrow(/unexpected parameter/);
  });

  it.each(["timed_out", "completed"] as const)("preserves %s during asynchronous cleanup", async (outcome) => {
    // Intent: timeout/exit owns the result before awaiting I/O, even when cancel re-enters immediately.
    const f = fixture();
    const send = f.owner(f.root);
    const job = f.shell();
    const stop = vi.fn(async () => "cancelled");
    startJob(job, { stop });
    const cleanup = vi.fn(async () => "first reason");
    expect(finishJobAfter(job.id, outcome, cleanup)).toBe(true);
    expect(finishJobAfter(job.id, "failed", cleanup)).toBe(false);
    const results = await stopSelectedJobs([job.id], "model");
    expect(results).toMatchObject([{ id: job.id, outcome, won: false }]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(jobRegistry.get(job.id)).toBeUndefined();
  });

  it("honors the first final outcome when a natural finish races a stop", async () => {
    // Intent: once stopping starts, a late completion cannot replace cancellation or emit a second receipt.
    const f = fixture();
    const sendMessage = f.owner(f.root);
    const job = f.shell();
    let release!: (block: string) => void;
    const stop = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    startJob(job, { stop });

    const stopping = stopJobs([job.id], "user", "jobs_panel");
    await vi.waitFor(() => expect(job.state).toBe("stopping"));
    expect(finishJob(job.id, "completed", "<shell_result state=\"completed\">late</shell_result>")).toBe(false);
    release(`<shell_result id="${job.id}" state="cancelled">stopped</shell_result>`);

    await expect(stopping).resolves.toEqual([job.id]);
    expect(job).toMatchObject({ state: "ended", outcome: "cancelled" });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      details: expect.objectContaining({ endedJobIds: [job.id], jobs: [{
        id: job.id, kind: "shell", summary: job.summary, outcome: "cancelled", durationMs: expect.any(Number),
      }] }),
    }), expect.any(Object));
  });

  it("aborts running subagents immediately after sealing the tree without waiting for slow descendants or openings", async () => {
    // Intent: locking the whole tree must interrupt active parent/child subagents right away while keeping disposal and receipts bottom-up.
    const f = fixture();
    const events: string[] = [];
    const rootSend = f.owner(f.root);
    const parentSession = `${f.root}-parent`;
    const childSession = `${f.root}-child`;
    const parentSend = f.owner(parentSession);
    const childSend = f.owner(childSession);
    const parent = f.subagent(f.root, parentSession);
    const child = f.subagent(parentSession, childSession);
    const leaf = f.shell(childSession);
    let releaseLeaf!: () => void;
    const opening = jobRegistry.reserve(parentSession, f.root, undefined, "shell");

    startJob(parent, {
      abort: () => { events.push("abort:parent"); },
      stop: async () => { events.push("stop:parent"); return { block: "parent-done", cleanup: "confirmed" }; },
    });
    startJob(child, {
      abort: () => { events.push("abort:child"); },
      stop: async () => { events.push("stop:child"); return { block: "child-done", cleanup: "confirmed" }; },
    });
    startJob(leaf, {
      stop: () => {
        events.push("stop:leaf");
        return new Promise<string>((resolve) => {
          releaseLeaf = () => { events.push("done:leaf"); resolve("leaf-done"); };
        });
      },
    });

    const stopping = stopJobs([parent.id], "user", "jobs_panel");
    try {
      expect(parent.state).toBe("stopping");
      expect(child.state).toBe("stopping");
      expect(leaf.state).toBe("stopping");
      expect(opening.signal.aborted).toBe(true);
      expect(events).toEqual(["abort:child", "abort:parent", "stop:leaf"]);

      await Promise.resolve();
      expect(events).not.toContain("stop:child");
      expect(events).not.toContain("stop:parent");

      releaseLeaf();
      await vi.waitFor(() => expect(events).toContain("stop:child"));
      expect(events).not.toContain("stop:parent");
      expect(childSend).toHaveBeenCalledTimes(1);
      expect(parentSend).toHaveBeenCalledTimes(1);
      expect(rootSend).not.toHaveBeenCalled();

      opening.release();
      await stopping;
      expect(events).toEqual(["abort:child", "abort:parent", "stop:leaf", "done:leaf", "stop:child", "stop:parent"]);
      expect(rootSend).toHaveBeenCalledTimes(1);
    } finally {
      releaseLeaf?.();
      opening.release();
    }
  });

  it("bounds stuck openings in parallel across a multi-level chain without stacking per-layer timeouts", async () => {
    // Intent: cancelling a deep tree with stuck launches at each layer must wait one 5s window in parallel, not 5s per level.
    vi.useFakeTimers();
    const f = fixture();
    const s1 = `${f.root}-l1`;
    const s2 = `${f.root}-l2`;
    const s3 = `${f.root}-l3`;
    const j1 = f.subagent(f.root, s1);
    const j2 = f.subagent(s1, s2);
    const j3 = f.subagent(s2, s3);
    for (const job of [j1, j2, j3]) startJob(job, { stop: async () => job.id });
    const o1 = jobRegistry.reserve(s1, f.root, undefined, "shell");
    const o2 = jobRegistry.reserve(s2, f.root, undefined, "shell");
    const o3 = jobRegistry.reserve(s3, f.root, undefined, "shell");
    try {
      const stop = stopSelectedJobs([j1.id], "model");
      await vi.advanceTimersByTimeAsync(5_050);
      const [end] = await stop;
      expect(end).toMatchObject({ id: j1.id, outcome: "failed", cleanup: "unconfirmed" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      o1.release();
      o2.release();
      o3.release();
      vi.useRealTimers();
    }
  });

  it("records factual cleanup on quit: pure subagent confirms explicitly while deferred or unconfirmed descendants propagate risk", async () => {
    // Intent: quit cleanup is reported from actual cleanup outcomes instead of guessed from cause=quit, while legacy receipts still infer deferral.
    const f = fixture();
    const rootSend = f.owner(f.root);
    const pure = f.subagent(f.root, `${f.root}-pure`);
    const pureChild = f.subagent(pure.sessionId, `${f.root}-pure-child`);
    const mixed = f.subagent(f.root, `${f.root}-mixed`);
    const deferredLeaf = f.shell(mixed.sessionId);
    const broken = f.subagent(f.root, `${f.root}-broken`);
    const unconfirmedLeaf = f.shell(broken.sessionId);

    startJob(pure, { stop: async () => ({ block: "pure", cleanup: "confirmed" }) });
    startJob(pureChild, { stop: async () => ({ block: "pure-child", cleanup: "confirmed" }) });
    startJob(mixed, { stop: async () => ({ block: "mixed", cleanup: "confirmed" }) });
    startJob(deferredLeaf, { stop: async () => ({
      block: "deferred",
      cleanup: deferredLeaf.ending?.intent.kind === "cancel" && deferredLeaf.ending.intent.origin === "quit" ? "deferred_on_quit" : "confirmed",
    }) });
    startJob(broken, { stop: async () => ({ block: "broken", cleanup: "confirmed" }) });
    startJob(unconfirmedLeaf, { stop: async () => ({ block: "failed", cleanup: "unconfirmed", error: "still alive" }) });

    const results = await stopSelectedJobs([pure.id, mixed.id, broken.id], "session_closed", "quit");
    expect(results).toMatchObject([
      { id: pure.id, outcome: "cancelled", cleanup: "confirmed" },
      { id: mixed.id, outcome: "cancelled", cleanup: "deferred_on_quit" },
      { id: broken.id, outcome: "failed", cleanup: "unconfirmed" },
    ]);

    const details = rootSend.mock.calls[0][0].details;
    expect(details.jobs).toEqual([
      expect.objectContaining({ id: pure.id, outcome: "cancelled", cleanup: "confirmed" }),
      expect.objectContaining({ id: mixed.id, outcome: "cancelled", cleanup: "deferred_on_quit" }),
      expect.objectContaining({ id: broken.id, outcome: "failed", cleanup: "unconfirmed" }),
    ]);

    // Intent: readJobResults honors explicit cleanup=confirmed on new quit receipts and falls back to deferred_on_quit for legacy ones.
    expect(readJobResults(details)).toEqual([
      expect.objectContaining({ id: pure.id, cleanup: "confirmed" }),
      expect.objectContaining({ id: mixed.id, cleanup: "deferred_on_quit" }),
      expect.objectContaining({ id: broken.id, cleanup: "unconfirmed" }),
    ]);
    expect(readJobResults({
      reason: "session_closed",
      cause: "quit",
      jobs: [{ id: "jb_legacy", kind: "shell", outcome: "cancelled", summary: "sleep 30" }],
    })).toEqual([
      expect.objectContaining({ id: "jb_legacy", cleanup: "deferred_on_quit" }),
    ]);
  });
});
