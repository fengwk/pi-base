import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachSession, detachSession } from "../src/jobs/delivery.js";
import { finishJob, startJob, stopJobs, stopOwnedJobs } from "../src/jobs/control.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { jobTable, type ShellJob, type StopCause, type StopReason, type SubagentJob } from "../src/jobs/registry.js";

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
    jobTable.removeForRoot(root);
  }
});

describe("job stop control", () => {
  it("uses the prescribed introduction for each stop reason and cause", async () => {
    // Intent: every user/session-close stop receipt begins with the exact §10.6 line, including singular panel stops.
    const cases: Array<{ reason: StopReason; cause?: StopCause; intro: string }> = [
      { reason: "user", cause: "turn_aborted", intro: "The user stopped your turn and these background jobs:" },
      { reason: "user", cause: "jobs_panel", intro: "The user stopped this background job:" },
      { reason: "owner_stopped", intro: "You were stopped, so these background jobs you started were stopped too:" },
      { reason: "session_closed", cause: "quit", intro: "pi exited, so these background jobs were stopped:" },
      { reason: "session_closed", cause: "switch", intro: "The user switched to another session, so these background jobs were stopped:" },
      { reason: "session_closed", cause: "fork", intro: "This conversation was forked into a new session, so these background jobs were stopped here:" },
      { reason: "session_closed", cause: "reload", intro: "pi reloaded its extensions, so these background jobs were stopped:" },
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
      content: expect.stringMatching(/^<system_reminder>\nThe user stopped these background jobs:\n/),
    }), expect.any(Object));
  });

  it("rejects missing or invalid receipt causes before stopping any jobs", async () => {
    // Intent: user and session-closed stops require a concrete UI/lifecycle cause and fail before side effects.
    const f = fixture();
    const job = f.shell();
    const stop = vi.fn(async () => "stopped");
    startJob(job, { stop });
    await expect(stopJobs([job.id], "user")).rejects.toThrow("Invalid stop cause for user: missing.");
    await expect(stopJobs([job.id], "session_closed", "turn_aborted")).rejects.toThrow("Invalid stop cause for session_closed: turn_aborted.");
    expect(stop).not.toHaveBeenCalled();
    expect(job.state).toBe("running");
  });

  it("writes one combined cancelled receipt with structured details and only includes the subagent tip when applicable", async () => {
    // Intent: stop receipts preserve one UI summary per ended job and wrap the exact handler blocks in a system reminder.
    const f = fixture();
    const sendMessage = f.owner(f.root);
    const shell = f.shell();
    const agent = f.subagent(f.root, `${f.root}-worker`);
    startJob(shell, { stop: async () => `<shell_result id="${shell.id}" state="cancelled">shell stopped</shell_result>` });
    // The formatter uses job kind, not the opaque block text, to select the tip.
    startJob(agent, { stop: async () => "agent stopped" });

    await stopJobs([shell.id, agent.id], "user", "turn_aborted");

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({
      customType: JOB_RESULT_MESSAGE,
      content: `<system_reminder>\nThe user stopped your turn and these background jobs:\n<shell_result id="${shell.id}" state="cancelled">shell stopped</shell_result>\nagent stopped\nTip: A stopped subagent keeps its session; resume it with task if you still need it.\n</system_reminder>`,
      display: true,
      details: {
        endedJobIds: [shell.id, agent.id],
        jobs: [
          { id: shell.id, kind: "shell", summary: shell.summary, outcome: "cancelled" },
          { id: agent.id, kind: "subagent", summary: agent.summary, outcome: "cancelled" },
        ],
        reason: "user",
        cause: "turn_aborted",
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

  it("sends successful sibling receipts before propagating a stop error", async () => {
    // Intent: a failed stop has no receipt block and cannot suppress a successful sibling's receipt.
    const f = fixture();
    const sendMessage = f.owner(f.root);
    const failed = f.shell();
    const sibling = f.shell();
    const failure = new Error("stop failed");
    startJob(failed, { stop: async () => { throw failure; } });
    startJob(sibling, { stop: async () => "sibling stopped" });

    await expect(stopJobs([failed.id, sibling.id], "user", "jobs_panel")).rejects.toBe(failure);
    expect(failed).toMatchObject({ state: "ended", outcome: "cancelled" });
    expect(sibling).toMatchObject({ state: "ended", outcome: "cancelled" });
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: "<system_reminder>\nThe user stopped this background job:\nsibling stopped\n</system_reminder>",
      details: expect.objectContaining({ endedJobIds: [sibling.id] }),
    }), { triggerTurn: false });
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
        id: job.id, kind: "shell", summary: job.summary, outcome: "cancelled",
      }] }),
    }), expect.any(Object));
  });
});
