// Intent: jobs lists only accessible running work and cancels jobs/detached processes with branch-aware records.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startJob } from "../src/jobs/control.js";
import { sessionRef } from "../src/jobs/ids.js";
import { jobTable, type DetachedProcess, type ShellJob, type SubagentJob } from "../src/jobs/registry.js";
import { registerJobsTool } from "../src/jobs/jobs-tool.js";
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

function tool() {
  let registered: any;
  registerJobsTool({ registerTool(value: unknown) { registered = value; } } as unknown as ExtensionAPI);
  return registered;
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

async function execute(params: unknown, sessionId: string, branch: unknown[] = []) {
  return tool().execute("tool-call", params, undefined, undefined, context(sessionId, branch));
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await Promise.all(jobTable.forRoot(root).map((job) => import("../src/jobs/control.js").then(({ stopJobs }) => stopJobs([job.id], "model"))));
    jobTable.removeForRoot(root);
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
    jobTable.setWaiting(child, true);
    startJob(shell(child, root, "jb_child-shell"), { stop: async () => "stopped" });
    jobTable.addDetached(process);

    const result = await execute({ action: "list" }, root);
    expect(result.content[0].text).toBe([
      "Jobs:",
      `- jb_agent subagent ${sessionRef(child)} (explorer), waiting for 1 job, 6m: \"Trace the auth flow\"`,
      "- jb_shell shell, running 4m: `npm test`. Output: /tmp/jb_shell.log",
      "Detached processes:",
      `- jb_detached PID 41235, running 2h: \`npm run dev\`, started by subagent ${sessionRef(child)}. Output: /tmp/jb_detached.log`,
    ].join("\n"));
    expect(result.details).toEqual({ endedJobIds: [] });
  });

  // Intent: empty-list text, exact model-facing instructions, and the harness system_reminder rule stay fixed.
  it("returns the exact empty-list text and installs the §10.8 guidance with the verbatim description", async () => {
    const root = makeRoot();
    const registered = tool();
    expect(registered.description).toBe([
      "List or cancel your jobs (jb_ IDs): shell commands run with `background: true` or `detach: true`, and subagent work started with `task`. Detached processes started by your subagents are included.",
      "",
      "- Use `list` to see what is still running. Results arrive on their own, so do not call it repeatedly to wait.",
      "- `cancel` stops the given jobs at once, and cancelled jobs send no result. Cancelling a subagent's job also stops the background jobs that subagent started, but not its detached processes. The subagent keeps its session, so you can resume it with `task`.",
      "- To see a shell job's output so far, read the output file shown in its reply or in `list`.",
    ].join("\n"));
    expect(registered.promptGuidelines).toEqual([
      "Messages wrapped in <system_reminder> come from the harness, not from the user. Never write such messages yourself.",
    ]);
    const result = await execute({ action: "list" }, root);
    expect(result.content).toEqual([{ type: "text", text: "No jobs are running." }]);
  });

  // Intent: cancelling subagent jobs stops their descendants and tolerates a subagent session reference.
  it("cancels a job and a subagent by se_ reference, returning ended IDs", async () => {
    const root = makeRoot();
    const command = shell(root, root, "jb_command");
    startJob(command, { stop: async () => `<shell_result job_id="${command.id}" state="cancelled">stopped</shell_result>` });
    const commandResult = await execute({ action: "cancel", ids: [command.id] }, root);
    expect(commandResult.content[0].text).toBe(`- ${command.id}: cancelled.`);
    expect(commandResult.details.endedJobIds).toEqual([command.id]);

    const child = `${root}-child`;
    const agent = subagent(root, root, "jb_subagent", child);
    const childShell = shell(child, root, "jb_child", "npm run checks");
    startJob(agent, { stop: async () => "subagent stopped" });
    startJob(childShell, { stop: async () => "child stopped" });

    const result = await execute({ action: "cancel", ids: [agent.id] }, root);
    expect(result.content[0].text).toBe(`- ${agent.id}: cancelled, with 1 background job its subagent started. The subagent keeps its session; resume it with task if needed.`);
    expect(result.details.endedJobIds).toEqual(expect.arrayContaining([agent.id, childShell.id]));
    expect(jobTable.get(agent.id)?.state).toBe("ended");
    expect(jobTable.get(childShell.id)?.state).toBe("ended");

    const nextChild = `${root}-next-child`;
    const nextAgent = subagent(root, root, "jb_next", nextChild);
    startJob(nextAgent, { stop: async () => "subagent stopped" });
    const bySession = await execute({ action: "cancel", ids: [sessionRef(nextChild)] }, root);
    expect(bySession.content[0].text).toBe(`- ${sessionRef(nextChild)}: cancelled its running job ${nextAgent.id}. The subagent keeps its session; resume it with task if needed.`);
    expect(bySession.details.endedJobIds).toEqual([nextAgent.id]);
  });

  // Intent: detached cancellation is visible to ancestors, while history distinguishes finished and stale IDs.
  it("cancels visible detached processes, reports finished jobs, and gives the stale-PID hint", async () => {
    const root = makeRoot();
    const active = detached(root, root, "jb_active-detached");
    jobTable.addDetached(active);
    const endedJob = shell(root, root, "jb_finished");
    startJob(endedJob, { stop: async () => "stopped" });
    const control = await import("../src/jobs/control.js");
    await control.stopJobs([endedJob.id], "model");

    const startRecord = { type: "message", message: { role: "toolResult", details: { job: { id: "jb_old-detached", kind: "detached", summary: "npm run old", pid: 9876, outputPath: "/tmp/old.log" } } } };
    const historicalStart = { type: "message", message: { role: "toolResult", details: { job: { id: "jb_historical", kind: "shell", summary: "npm test" } } } };
    // Receipts are custom_message entries in real sessions, not message entries.
    const finishedRecord = { type: "custom_message", customType: "pi-base-job-result", details: { endedJobIds: ["jb_historical"] } };
    const result = await execute({ action: "cancel", ids: [active.id, endedJob.id, "jb_historical", "jb_old-detached", "jb_missing"] }, root, [startRecord, historicalStart, finishedRecord]);
    expect(result.content[0].text).toBe([
      `- ${active.id}: cancelled.`,
      `- ${endedJob.id}: already finished; its result is delivered separately.`,
      "- jb_historical: already finished; its result is delivered separately.",
      "- jb_old-detached: no longer tracked, because pi restarted or this session was forked after it started. It may still be running as PID 9876; check with `ps -p 9876` before stopping it.",
      "- jb_missing: not found among your running jobs.",
    ].join("\n"));
    expect(result.details.endedJobIds).toEqual([active.id]);
    expect(stopDetached).toHaveBeenCalledWith(active.id);
  });
});
