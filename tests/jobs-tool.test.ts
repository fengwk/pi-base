// Intent: job_list and job_cancel list only accessible running work and cancel jobs/detached processes with branch-aware records.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gate, setup } from "./support/offline-session.js";
import { Type } from "typebox";
import { registerJobDelivery } from "../src/jobs/delivery.js";
import { registerJobReminders } from "../src/jobs/reminders.js";
import { JOB_END_ENTRY, JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { finishJobAfter, startJob } from "../src/jobs/control.js";
import { sessionRef } from "../src/jobs/ids.js";
import { jobRegistry, type DetachedProcess, type ShellJob, type SubagentJob } from "../src/jobs/registry.js";
import { registerJobsTools } from "../src/jobs/jobs-tool.js";
import { stopDetached } from "../src/jobs/shell-jobs.js";

vi.mock("../src/jobs/shell-jobs.js", () => ({ stopDetached: vi.fn(async () => undefined) }));

const roots: string[] = [];
let sequence = 0;

function makeRoot(): string {
  const root = `jobs-tool-${++sequence}`;
  roots.push(root);
  return root;
}

function shell(ownerSessionId: string, rootSessionId: string, id: string, summary = "npm test"): ShellJob {
  return {
    id, kind: "shell", ownerSessionId, rootSessionId, startedAt: Date.now() - 4 * 60_000,
    summary, state: "running", command: summary, workdir: "/tmp", pid: 123,
    outputPath: `/tmp/${id}.log`, deadlineAt: Date.now() + 60_000,
  };
}

function subagent(ownerSessionId: string, rootSessionId: string, id: string, sessionId: string): SubagentJob {
  return {
    id, kind: "subagent", ownerSessionId, rootSessionId, startedAt: Date.now() - 6 * 60_000,
    summary: "Trace the auth flow", state: "running", sessionId, agentType: "explorer", turns: 1, toolCount: 2,
  };
}

function detached(ownerSessionId: string, rootSessionId: string, id: string): DetachedProcess {
  return {
    id, ownerSessionId, rootSessionId, command: "npm run dev\n--watch", workdir: "/tmp", pid: 41235,
    outputPath: `/tmp/${id}.log`, startedAt: Date.now() - 2 * 60 * 60_000,
  };
}

function tools(appendEntry = vi.fn()) {
  const registered = new Map<string, any>();
  registerJobsTools({ appendEntry, registerTool(value: any) { registered.set(value.name, value); } } as unknown as ExtensionAPI);
  return registered;
}

function listTool(appendEntry = vi.fn()) {
  return tools(appendEntry).get("job_list");
}

function cancelTool(appendEntry = vi.fn()) {
  return tools(appendEntry).get("job_cancel");
}

function context(sessionId: string, branch: unknown[] = []) {
  return {
    cwd: "/tmp",
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
    },
  } as unknown as ExtensionContext;
}

async function execList(sessionId: string, branch: unknown[] = [], params: unknown = {}) {
  return listTool().execute("tool-call", params, undefined, undefined, context(sessionId, branch));
}

async function execCancel(ids: string[], sessionId: string, branch: unknown[] = []) {
  return cancelTool().execute("tool-call", { ids }, undefined, undefined, context(sessionId, branch));
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await Promise.all(jobRegistry.forRoot(root).map((job) => import("../src/jobs/control.js").then(({ stopJobs }) => stopJobs([job.id], "model"))));
    jobRegistry.removeForRoot(root);
    for (const process of jobRegistry.detachedForRoot(root)) jobRegistry.removeDetached(process.id);
  }
  vi.mocked(stopDetached).mockClear();
});

describe("jobs tool", () => {
  // Intent: list rows are restricted to owned work while detached descendants remain visible.
  it("formats owned jobs and descendant detached processes, including waiting subagents", async () => {
    const root = makeRoot();
    const child = `${root}-child`;
    const shellJob = shell(root, root, "jb_shell");
    const agent = subagent(root, root, "jb_agent", child);
    const process = detached(child, root, "jb_detached");
    startJob(shellJob, { stop: async () => "stopped" });
    startJob(agent, { stop: async () => "stopped" });
    jobRegistry.setWaiting(child, true);
    startJob(shell(child, root, "jb_child-shell"), { stop: async () => "stopped" });
    jobRegistry.addDetached(process);

    const result = await execList(root);
    expect(result.content[0].text).toBe([
      "Jobs:",
      `- jb_agent subagent ${sessionRef(child)} (explorer), waiting for 1 job, 6m: \"Trace the auth flow\"`,
      "- jb_shell shell, running 4m: `npm test`. Output: /tmp/jb_shell.log",
      "Detached processes:",
      `- jb_detached PID 41235, running 2h: \`npm run dev\`, started by subagent ${sessionRef(child)}. Output: /tmp/jb_detached.log`,
    ].join("\n"));
    expect(result.details).toEqual({});
  });

  // Intent: a waiting subagent with no currently registered child jobs must display "waiting", not "waiting for 0 jobs".
  it("formats a waiting subagent with zero registered descendants as waiting", async () => {
    const root = makeRoot();
    const child = `${root}-waiting-empty`;
    const agent = subagent(root, root, "jb_waiting_empty", child);
    startJob(agent, { stop: async () => "stopped" });
    jobRegistry.setWaiting(child, true);

    const result = await execList(root);
    expect(result.content[0].text).toContain(`- jb_waiting_empty subagent ${sessionRef(child)} (explorer), waiting, 6m: "Trace the auth flow"`);
    expect(result.content[0].text).not.toContain("waiting for 0 jobs");
  });

  // Intent: runtime message guidance must not depend on registration of these management tools.
  it("registers only job_list and job_cancel without legacy aliases or promptGuidelines", async () => {
    const root = makeRoot();
    const registered = tools();
    expect([...registered.keys()]).toEqual(["job_list", "job_cancel"]);
    expect(registered.has("job_wait")).toBe(false);
    for (const def of registered.values()) {
      expect(def.promptGuidelines).toBeUndefined();
      expect(def.description.length).toBeGreaterThan(20);
    }
    const result = await execList(root);
    expect(result.content).toEqual([{ type: "text", text: "No active jobs or detached processes are tracked in this session." }]);
  });

  // Intent: cancelling subagent jobs stops their descendants and tolerates a subagent session reference.
  it("cancels a job and a subagent by se_ reference, returning ended IDs", async () => {
    const root = makeRoot();
    const command = shell(root, root, "jb_command");
    startJob(command, { stop: async () => `<shell_result job_id="${command.id}" state="cancelled">stopped</shell_result>` });
    const append = vi.fn();
    const commandResult = await cancelTool(append).execute("direct", { ids: [command.id] }, undefined, undefined, context(root));
    expect(append).not.toHaveBeenCalled();
    expect(commandResult.content[0].text).toBe(`- ${command.id}: cancelled. Shutdown confirmed. No separate result.`);
    expect(commandResult.details.endedJobIds).toEqual([command.id]);

    const child = `${root}-child`;
    const agent = subagent(root, root, "jb_subagent", child);
    const childShell = shell(child, root, "jb_child", "npm run checks");
    startJob(agent, { stop: async () => "subagent stopped" });
    startJob(childShell, { stop: async () => "child stopped" });

    const result = await execCancel([agent.id], root);
    expect(result.content[0].text).toBe(`- ${agent.id}: cancelled, with 1 background job its subagent started. Shutdown confirmed. Session: ${sessionRef(child)}. No separate result.`);
    expect(result.details.endedJobIds).toEqual(expect.arrayContaining([agent.id, childShell.id]));
    expect(agent.state).toBe("ended");
    expect(childShell.state).toBe("ended");

    const nextChild = `${root}-next-child`;
    const nextAgent = subagent(root, root, "jb_next", nextChild);
    startJob(nextAgent, { stop: async () => "subagent stopped" });
    const bySession = await execCancel([sessionRef(nextChild)], root);
    expect(bySession.content[0].text).toBe(`- ${sessionRef(nextChild)}: cancelled its running job ${nextAgent.id}. Shutdown confirmed. Session: ${sessionRef(nextChild)}. No separate result.`);
    expect(bySession.details.endedJobIds).toEqual([nextAgent.id]);
  });

  // Intent: detached cancellation is visible to ancestors, while history distinguishes finished and stale IDs (including legacy jobs records).
  it("cancels visible detached processes, reports finished jobs, and reports the last known PID without guessing why tracking ended", async () => {
    const root = makeRoot();
    const active = detached(root, root, "jb_active-detached");
    jobRegistry.addDetached(active);
    const endedJob = shell(root, root, "jb_finished");
    startJob(endedJob, { stop: async () => "stopped" });
    const control = await import("../src/jobs/control.js");
    await control.stopJobs([endedJob.id], "model");

    const startRecord = { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: { id: "jb_old-detached", kind: "detached", summary: "npm run old", pid: 9876, outputPath: "/tmp/old.log" } } } };
    const historicalStart = { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: { id: "jb_historical", kind: "shell", summary: "npm test" } } } };
    // Receipts are custom_message entries in real sessions, not message entries.
    const finishedRecord = { type: "custom_message", customType: JOB_RESULT_MESSAGE, details: { endedJobIds: ["jb_historical"], jobs: [{ id: "jb_historical", kind: "shell", outcome: "completed", summary: "npm test" }] } };
    const result = await execCancel([active.id, endedJob.id, "jb_historical", "jb_old-detached", "jb_missing"], root, [startRecord, historicalStart, finishedRecord,
      { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: endedJob } } },
      { type: "message", message: { role: "toolResult", toolName: "jobs", details: { endedJobIds: [endedJob.id] } } },
    ]);
    expect(result.content[0].text).toBe([
      `- ${active.id}: cancelled. Shutdown confirmed. No separate result.`,
      `- ${endedJob.id}: already cancelled. No result will follow.`,
      "- jb_historical: already completed. Its result is recorded in this session.",
      "- jb_old-detached: untracked. Current state unknown. Last known PID: 9876. Log: /tmp/old.log. No result will arrive here.",
      "- jb_missing: not found among your running jobs.",
    ].join("\n"));
    expect(result.details.endedJobIds).toEqual([active.id]);
    expect(stopDetached).toHaveBeenCalledWith(active.id);
  });

  // Intent: resolve aliases and claim the entire selection before any cleanup can block.
  it("stops siblings and detach concurrently, deduplicates aliases and keeps ordered partial errors", async () => {
    const root = makeRoot();
    const agent = subagent(root, root, "jb_parent", "private-child");
    const child = shell(agent.sessionId, root, "jb_private");
    const release = gate(), entered = gate();
    const parentStop = vi.fn(async () => "done");
    startJob(agent, { stop: parentStop });
    startJob(child, { stop: async () => { entered.open(); await release.wait; return "done"; } });
    const bad = shell(root, root, "jb_bad");
    const stop = vi.fn(async () => { throw new Error("denied"); });
    startJob(bad, { stop });
    jobRegistry.addDetached(detached(root, root, "jb_service"));
    vi.mocked(stopDetached).mockRejectedValueOnce(new Error("unconfirmed"));
    const append = vi.fn();
    const ids = [agent.id, "jb_service", child.id, sessionRef(agent.sessionId), bad.id, bad.id];
    const pending = cancelTool(append).execute("outer/1", { ids }, undefined, undefined, context(root));
    await entered.wait;
    const concurrent = [bad.state, stop.mock.calls.length, vi.mocked(stopDetached).mock.calls.length];
    const list = await execList(root);
    release.open();
    const result = await pending;
    expect(concurrent).toEqual(["stopping", 1, 1]);
    expect(list.content[0].text).toContain("(explorer), stopping");
    expect(parentStop).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text.split("\n")).toEqual([
      expect.stringContaining("jb_parent: cancelled, with 1 background job"), expect.stringContaining("jb_service: could not confirm"),
      "- jb_private: not found among your running jobs.", expect.stringContaining("jb_bad: could not confirm"),
    ]);
    expect(result.content[0].text).toContain("Last known PID: 123. Log: /tmp/jb_bad.log. No separate result.");
    expect(result.details.endedJobIds).toEqual([child.id, agent.id, bad.id]);
    expect(result.details.outcomes[bad.id]).toBe("failed");
    expect(append).toHaveBeenCalledExactlyOnceWith(JOB_END_ENTRY, { reason: "model", endedJobIds: [agent.id, bad.id], outcomes: { jb_parent: "cancelled", jb_bad: "failed" } });
  });

  // Intent: a descendant failure is a risk, not permission to print its diagnostics.
  it("reports parent cleanup failure without exposing descendant information", async () => {
    const root = makeRoot();
    startJob(subagent(root, root, "jb_parent", "child"), { stop: async () => "ok" });
    startJob(shell("child", root, "jb_secret"), { stop: async () => { throw new Error("secret"); } });
    const result = await execCancel(["jb_parent"], root);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("could not confirm");
    expect(result.content[0].text).not.toMatch(/secret|123|\.log/);
  });

  // Intent: joining an earlier terminal claim does not write a second end record.
  it.each(["timed_out", "completed", "failed", "cancelled"] as const)("honors earlier %s", async (outcome) => {
    const root = makeRoot(), release = gate(), append = vi.fn();
    const job = shell(root, root, "jb_early");
    startJob(job, { stop: async () => { await release.wait; return "ok"; } });
    const first = outcome === "cancelled" ? execCancel([job.id], root) : finishJobAfter(job.id, outcome, async () => { await release.wait; return "ok"; });
    const pending = cancelTool(append).execute("outer/1", { ids: [job.id] }, undefined, undefined, context(root));
    const list = await execList(root);
    release.open();
    await first;
    const result = await pending;
    expect(list.content[0].text).toContain("shell, stopping");
    expect(result.content[0].text).toContain(outcome === "cancelled" ? "already cancelled. No result will follow."
      : outcome === "timed_out" ? "timed out before cancellation. Its result is delivered separately." : `already ${outcome}. Its result is delivered separately.`);
    expect(result.details.endedJobIds).toEqual([]);
    expect(append).not.toHaveBeenCalled();
  });

  // Intent: local starts gate history, and detached cleanup risk must remain visible.
  it("distinguishes lost, unknown, failed cleanup and detached states", async () => {
    const root = makeRoot();
    jobRegistry.addDetached({ ...detached(root, root, "jb_stopping"), stopping: Promise.resolve() });
    jobRegistry.addDetached({ ...detached(root, root, "jb_risk"), cleanupError: "denied" });
    jobRegistry.addDetached(detached(makeRoot(), root, "jb_invisible"));
    const list = await execList(root);
    expect(list.content[0].text).toContain("jb_stopping PID 41235, stopping");
    expect(list.content[0].text).toMatch(/jb_risk .*could not confirm/);
    expect(list.content[0].text).not.toContain("invisible");
    const branch = [
      ...["jb_lost", "jb_failed"].map(id => ({ type: "message", message: { role: "toolResult", toolName: "shell", details: { job: shell(root, root, id) } } })),
      { type: "custom_message", customType: JOB_REMINDER_MESSAGE, details: { endedJobIds: ["jb_lost"] } },
      { type: "message", message: { role: "toolResult", toolName: "job_cancel", details: { endedJobIds: ["jb_failed", "jb_invisible"], outcomes: { jb_failed: "failed", jb_invisible: "failed" } } } },
    ];
    const result = await execCancel(["jb_lost", "jb_failed", "jb_invisible"], root, branch);
    expect(result.isError).toBe(true);
    // Intent: an end record without a visible start must not leak its outcome via the error flag.
    expect((await execCancel(["jb_invisible"], root, branch)).isError).toBe(false);
    expect(result.content[0].text).toBe("- jb_lost: untracked. No result will arrive here.\n- jb_failed: stop unconfirmed. No further result is expected.\n- jb_invisible: not found among your running jobs.");
    expect(stopDetached).not.toHaveBeenCalled();
  });

  // Intent: unknown user-cancellation outcome in committed history stays unconfirmed, never "already failed".
  it("reports a committed unknown user cancellation as stop unconfirmed", async () => {
    const root = makeRoot();
    const job = shell(root, root, "jb_user_unknown");
    const branch = [
      { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: { id: job.id, kind: "shell", summary: job.summary, outputPath: job.outputPath } } } },
      {
        type: "custom_message", customType: JOB_RESULT_MESSAGE,
        details: {
          endedJobIds: [job.id], reason: "user", cause: "jobs_panel",
          jobs: [{ id: job.id, kind: "shell", summary: job.summary, outcome: "unknown", cleanup: "unconfirmed" }],
        },
      },
    ];
    const result = await execCancel([job.id], root, branch);
    expect(result.content[0].text).toBe(`- ${job.id}: stop unconfirmed. No further result is expected.`);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain("failed");
  });

  // Intent: historical cancellation cannot turn a quit request or a failed stop into proof of exit.
  it("distinguishes legacy quit, failed stop and unconfirmed timeout in history", async () => {
    const root = makeRoot();
    const ids = ["jb_quit", "jb_cancel", "jb_timeout"];
    const branch = ids.flatMap(id => [
      { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: shell(root, root, id) } } },
      { type: "custom_message", customType: JOB_RESULT_MESSAGE, details: {
        endedJobIds: [id],
        ...(id === "jb_quit" ? { reason: "session_closed", cause: "quit" } : id === "jb_cancel" ? { reason: "user", cause: "jobs_panel" } : {}),
        jobs: [{ id, kind: "shell", summary: "test", outcome: id === "jb_quit" ? "cancelled" : "failed",
          ...(id === "jb_timeout" ? { cleanup: "unconfirmed" } : {}) }],
      } },
    ]);
    const result = await execCancel(ids, root, branch);
    expect(result.isError).toBe(true);
    // Intent: deferred exit cleanup is not evidence of a failed stop.
    expect((await execCancel(["jb_quit"], root, branch)).isError).toBe(false);
    expect(result.content[0].text).toBe([
      "- jb_quit: shutdown requested on exit; termination was not confirmed. No further result is expected.",
      "- jb_cancel: stop unconfirmed. No further result is expected.",
      "- jb_timeout: stop unconfirmed. No further result is expected.",
    ].join("\n"));
    expect(result.details.endedJobIds).toEqual([]);
  });

  // Intent: explicit cleanup=confirmed on a quit receipt must replay as already cancelled without falling back to legacy quit deferral.
  it("distinguishes explicit confirmed quit cleanup from legacy deferred quit in history", async () => {
    const root = makeRoot();
    const branch = [
      { type: "message", message: { role: "toolResult", toolName: "task", details: { job: subagent(root, root, "jb_pure_quit", "s1") } } },
      { type: "custom_message", customType: JOB_RESULT_MESSAGE, details: {
        endedJobIds: ["jb_pure_quit"],
        reason: "session_closed",
        cause: "quit",
        jobs: [{ id: "jb_pure_quit", kind: "subagent", agentType: "explorer", summary: "Trace", outcome: "cancelled", cleanup: "confirmed" }],
      } },
      { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: shell(root, root, "jb_legacy_quit") } } },
      { type: "custom_message", customType: JOB_RESULT_MESSAGE, details: {
        endedJobIds: ["jb_legacy_quit"],
        reason: "session_closed",
        cause: "quit",
        jobs: [{ id: "jb_legacy_quit", kind: "shell", summary: "npm test", outcome: "cancelled" }],
      } },
    ];
    const result = await execCancel(["jb_pure_quit", "jb_legacy_quit"], root, branch);
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toBe([
      "- jb_pure_quit: already cancelled. No result will follow.",
      "- jb_legacy_quit: shutdown requested on exit; termination was not confirmed. No further result is expected.",
    ].join("\n"));
  });

  // Intent: timeout wins and a failed cleanup must not become an ordinary failure in the direct reply.
  it("joins a timed-out job whose shutdown could not be confirmed", async () => {
    const root = makeRoot(), job = shell(root, root, "jb_timeout");
    startJob(job, { stop: async () => "unused" });
    finishJobAfter(job.id, "timed_out", async () => { throw Error("denied"); });
    const result = await execCancel([job.id], root);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("- jb_timeout: could not confirm that the process group stopped. It may still be running. Last known PID: 123. Log: /tmp/jb_timeout.log. It timed out before cancellation. Its result is delivered separately.");
    expect(result.details.endedJobIds).toEqual([]);
  });

  // Intent: a second detached cancel joins the first stop without claiming another end.
  it("joins an in-flight detached cancellation without another record", async () => {
    const root = makeRoot(), append = vi.fn();
    jobRegistry.addDetached({ ...detached(root, root, "jb_service"), stopping: Promise.resolve() });
    const result = await cancelTool(append).execute("outer/1", { ids: ["jb_service"] }, undefined, undefined, context(root));
    expect(result.content[0].text).toBe("- jb_service: already cancelled. No result will follow.");
    expect(result.details.endedJobIds).toEqual([]);
    expect(stopDetached).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  // Intent: a failed append never retries a destructive operation.
  it("reports unsaved nested metadata", async () => {
    const root = makeRoot(), stop = vi.fn(async () => "done");
    startJob(shell(root, root, "jb_one"), { stop });
    const result = await cancelTool(vi.fn(() => { throw new Error("disk"); })).execute("outer/1", { ids: ["jb_one"] }, undefined, undefined, context(root));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("record was not saved");
    expect(stop).toHaveBeenCalledTimes(1);
  });

  // Intent: Pi persists only the outer result. Reopen the session file and run the real reminder hooks.
  it.each(["drops", "throws"])("keeps nested cancellation quiet when the outer tool %s", async (mode) => {
    const stop = vi.fn(async () => "done");
    const { session, requests } = await setup([{ toolCall: "shell" }, { toolCall: "outer" }, { text: "done" }, { text: "again" }], pi => {
      registerJobsTools(pi);
      registerJobDelivery(pi, async () => undefined);
      registerJobReminders(pi);
      pi.registerTool({
        name: "shell", label: "shell", description: "start", parameters: Type.Object({}),
        async execute(_id, _params, _signal, _update, ctx) {
          const root = ctx.sessionManager.getSessionId();
          roots.push(root);
          startJob(shell(root, root, "jb_nested"), { stop });
          return { content: [{ type: "text", text: "started" }], details: { job: { id: "jb_nested", kind: "shell", summary: "test" } } };
        },
      });
      pi.registerTool({
        name: "outer", label: "outer", description: "cancel", parameters: Type.Object({}),
        async execute(_id, _params, _signal, _update, ctx) {
          await ctx.executeTool("job_cancel", { ids: ["jb_nested"] });
          if (mode === "throws") throw new Error("outer failed");
          return { content: [{ type: "text", text: "discarded" }], details: { unrelated: true } };
        },
      });
    }, undefined, { persistedSession: true });
    await session.prompt("go");
    expect(stop).toHaveBeenCalledTimes(1);
    const manager = session.sessionManager;
    manager.setSessionFile(manager.getSessionFile()!);
    await session.reload();
    await session.prompt("again");
    const branch = manager.getBranch();
    expect(branch.filter(e => e.type === "custom_message" && [JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE].includes(e.customType))).toEqual([]);
    expect(branch.filter(e => e.type === "custom" && e.customType === JOB_END_ENTRY)).toMatchObject([
      { data: { endedJobIds: ["jb_nested"], reason: "model", outcomes: { jb_nested: "cancelled" } } },
    ]);
    expect(branch.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "outer"))
      .toMatchObject({ message: mode === "throws" ? { isError: true } : { details: { unrelated: true } } });
    expect(requests).toHaveLength(4);
    expect(JSON.stringify(requests)).not.toContain(JOB_END_ENTRY);
  });
});
