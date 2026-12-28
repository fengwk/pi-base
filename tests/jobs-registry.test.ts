import { describe, expect, it } from "vitest";
import { isJobId, newJobId, parseSessionRef, sessionRef, shortId } from "../src/jobs/ids.js";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { readBranchJobRecords, readEndedJobIds, readJobResults, readJobStart, systemReminder } from "../src/jobs/records.js";
import { JobRegistry, hasUnfinishedJobs, jobRegistry, type DetachedProcess, type ShellJob, type SubagentJob } from "../src/jobs/registry.js";
import * as jobControl from "../src/jobs/control.js";

let clock = 1_000;

function shellJob(owner: string, root = "root", overrides: Partial<ShellJob> = {}): ShellJob {
  return {
    id: newJobId(), kind: "shell", ownerSessionId: owner, rootSessionId: root, startedAt: clock++,
    summary: "npm test", state: "running", command: "npm test", workdir: "/tmp", pid: 100,
    outputPath: "/tmp/out.log", deadlineAt: clock + 1_800_000, ...overrides,
  };
}

function subagentJob(owner: string, sessionId: string, root = "root"): SubagentJob {
  return {
    id: newJobId(), kind: "subagent", ownerSessionId: owner, rootSessionId: root, startedAt: clock++,
    summary: "Trace the auth flow", state: "running", sessionId, agentType: "explorer", turns: 0, toolCount: 0,
  };
}

function detached(owner: string, root = "root"): DetachedProcess {
  return {
    id: newJobId(), ownerSessionId: owner, rootSessionId: root, command: "npm run dev", workdir: "/tmp",
    pid: 200, outputPath: "/tmp/dev.log", startedAt: clock++,
  };
}

describe("job IDs", () => {
  it("issues jb_ + UUIDv7 IDs that sort by creation time", async () => {
    // Intent: the design promises UUIDv7 (version 7, RFC variant); the time prefix keeps IDs ordered.
    const first = newJobId();
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = newJobId();
    expect(first).toMatch(/^jb_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isJobId(first)).toBe(true);
    expect(first < second).toBe(true);
  });

  it("maps session IDs to and from the model-visible se_ form, accepting legacy bare IDs", () => {
    // Intent: models see se_ IDs; storage keeps Pi's raw ID; old transcripts pass bare IDs.
    expect(sessionRef("019b-abc")).toBe("se_019b-abc");
    expect(sessionRef("se_019b-abc")).toBe("se_019b-abc");
    expect(parseSessionRef("se_019b-abc")).toBe("019b-abc");
    expect(parseSessionRef("019b-abc")).toBe("019b-abc");
    expect(isJobId("se_019b-abc")).toBe(false);
    expect(shortId("jb_019b0c3e-8f2a-7c41-9d3e-5a6b7c8d9e0f")).toBe("…8d9e0f");
  });
});

describe("JobRegistry", () => {
  it("keeps the first final state and refuses later transitions", () => {
    // Intent: completion, timeout, failure and stop can race; only the first final state counts (§15.1).
    const table = new JobRegistry();
    const job = shellJob("root");
    table.add(job);
    expect(table.markStopping(job.id)).toBe(true);
    expect(table.markStopping(job.id)).toBe(false);
    expect(table.markEnded(job.id, "cancelled")).toBe(true);
    expect(table.markEnded(job.id, "completed")).toBe(false);
    expect(table.markStopping(job.id)).toBe(false);
    expect(job).toMatchObject({ state: "ended", outcome: "cancelled" });
    expect(table.get(job.id)).toBeUndefined();
  });

  it("lists only unfinished jobs, oldest first, per owner and per tree", () => {
    // Intent: idle/waiting decisions and the UI only look at jobs that have not ended.
    const table = new JobRegistry();
    const older = shellJob("root");
    const sub = subagentJob("root", "child");
    const finished = shellJob("root");
    const childShell = shellJob("child");
    const otherTree = shellJob("other", "other");
    for (const job of [sub, older, finished, childShell, otherTree]) table.add(job);
    table.markEnded(finished.id, "completed");

    expect(table.owned("root").map((job) => job.id)).toEqual([older.id, sub.id]);
    expect(table.owned("child").map((job) => job.id)).toEqual([childShell.id]);
    expect(table.forRoot("root").map((job) => job.id)).toEqual([older.id, sub.id, childShell.id]);
    expect(table.currentSubagentJob("child")?.id).toBe(sub.id);
    table.markEnded(sub.id, "completed");
    expect(table.currentSubagentJob("child")).toBeUndefined();
  });

  it("exchanges a reservation for a single active job and fences disposal", async () => {
    // Intent: startup, activity and release must not allow duplicate opens or double-count one worker.
    const table = new JobRegistry();
    const pending = table.reserve("root", "root", "worker");
    expect(() => table.reserve("root", "root", "worker")).toThrow(/busy/);
    expect(table.counts("root", "root")).toEqual({ direct: 1, total: 1 });
    const ready = table.busy("worker");
    const job = subagentJob("root", "worker");
    pending.bind(job.sessionId);
    table.add(job, pending);
    await ready;
    expect(table.counts("root", "root")).toEqual({ direct: 1, total: 1 });
    table.releaseAfter(job.sessionId, Promise.resolve());
    table.markEnded(job.id, "completed");
    expect(() => table.reserve("root", "root", "worker")).toThrow(/busy/);
    await table.busy("worker");
    const next = table.reserve("root", "root", "worker");
    table.cancelOpenings("root");
    expect(next.signal.aborted).toBe(true);
    expect(() => next.bind("worker")).toThrow();
    next.release();
    expect(table.hasOpening("root")).toBe(false);
  });

  it("does not count pending shell launches against delegation slots", () => {
    // Intent: launch is work for a holding owner, not a pending subagent; notify once on release.
    const table = new JobRegistry();
    const shell = table.reserve("root", "root", undefined, "shell");
    const updates: boolean[] = [];
    table.onChange(() => updates.push(table.hasOpening("root")));
    expect(table.hasOpening("root")).toBe(true);
    expect(table.counts("root", "root")).toEqual({ direct: 0, total: 0 });
    shell.release();
    shell.release();
    expect(updates).toEqual([false]);
  });

  it("resolves subagent ancestry for detached-process visibility", () => {
    // Intent: a detached process is listed for the session that started it and every ancestor,
    // never for siblings (§2).
    const table = new JobRegistry();
    table.add(subagentJob("root", "a"));
    table.add(subagentJob("a", "b"));
    table.add(subagentJob("root", "sibling"));
    const server = detached("b");
    table.addDetached(server);

    expect(table.isWithin("b", "root")).toBe(true);
    expect(table.isWithin("root", "a")).toBe(false);
    expect(table.detachedVisibleTo("root")).toEqual([server]);
    expect(table.detachedVisibleTo("a")).toEqual([server]);
    expect(table.detachedVisibleTo("b")).toEqual([server]);
    expect(table.detachedVisibleTo("sibling")).toEqual([]);
  });

  it("freezes detached ownership even after the child is resumed elsewhere", () => {
    // Intent: a new parent must neither see nor stop a previous parent's detached service.
    const table = new JobRegistry();
    const first = subagentJob("root", "worker");
    table.add(first);
    const service = detached("worker");
    table.addDetached(service);
    table.markEnded(first.id, "completed");
    table.add(subagentJob("other", "worker", "other"));
    expect(table.detachedVisibleTo("other")).toEqual([]);
    expect(table.detachedVisibleTo("root")).toEqual([service]);
  });

  it("forgets a closed tree but retains its detached processes", () => {
    // Intent: UI subscribers re-render on each change; detach is not owned by the UI binding.
    const table = new JobRegistry();
    let changes = 0;
    const unsubscribe = table.onChange(() => { changes += 1; });
    const sub = subagentJob("root", "child");
    table.add(sub);
    table.updateSubagent(sub.id, { turns: 2, lastActivity: "reading" });
    table.setWaiting("child", true);
    table.setWaiting("child", true);
    table.addDetached(detached("child"));
    table.add(shellJob("other", "other"));
    expect(changes).toBe(5);
    expect(table.get(sub.id)).toMatchObject({ turns: 2, lastActivity: "reading" });
    expect(table.isWaiting("child")).toBe(true);

    table.updateSubagent(sub.id, { summary: "Updated summary" });
    expect(sub.summary).toBe("Updated summary");

    table.markEnded(sub.id, "completed");
    table.updateSubagent(sub.id, { turns: 9, summary: "Late summary" });
    expect(sub.turns).toBe(2);
    expect(sub.summary).toBe("Updated summary");

    table.removeForRoot("root");
    expect(table.get(sub.id)).toBeUndefined();
    expect(table.detachedForRoot("root")).toHaveLength(1);
    expect(table.isWaiting("child")).toBe(false);
    expect(table.forRoot("other")).toHaveLength(1);
    unsubscribe();
  });
});

describe("job session records", () => {
  it("reads start and end records defensively", () => {
    // Intent: lost-job detection scans arbitrary transcript details; malformed data is ignored.
    expect(readJobStart({ job: { id: "jb_1", kind: "subagent", summary: "Trace", sessionId: "s1", agentType: "explorer" } }))
      .toEqual({ id: "jb_1", kind: "subagent", summary: "Trace", sessionId: "s1", agentType: "explorer" });
    expect(readJobStart({ job: { id: "jb_2", kind: "detached", summary: "npm run dev", outputPath: "/tmp/x.log", pid: 42.5 } }))
      .toEqual({ id: "jb_2", kind: "detached", summary: "npm run dev", outputPath: "/tmp/x.log" });
    expect(readJobStart({ job: { id: "jb_1", kind: "other", summary: "x" } })).toBeUndefined();
    expect(readJobStart(undefined)).toBeUndefined();
    expect(readEndedJobIds({ endedJobIds: ["jb_1", 7, "jb_2"] })).toEqual(["jb_1", "jb_2"]);
    expect(readEndedJobIds({ endedJobIds: "jb_1" })).toEqual([]);
    expect(readJobResults({
      endedJobIds: ["jb_1"],
      jobs: [
        { id: "jb_1", kind: "shell", outcome: "failed", summary: "npm test" },
        { id: "jb_2", kind: "shell", outcome: "exploded", summary: "x" },
      ],
    })).toEqual([{ id: "jb_1", kind: "shell", outcome: "failed", summary: "npm test" }]);
    // Unknown cancellation outcome survives replay and keeps unconfirmed cleanup even without explicit cleanup.
    expect(readJobResults({
      reason: "user",
      jobs: [{ id: "jb_u", kind: "shell", outcome: "unknown", summary: "npm test" }],
    })).toEqual([{ id: "jb_u", kind: "shell", outcome: "unknown", summary: "npm test", cleanup: "unconfirmed" }]);
    expect(systemReminder("body")).toBe("<system_reminder>\nbody\n</system_reminder>");
  });

  it("only accepts the designated start, cancel and receipt producers", () => {
    // Intent: receipts and reminders are custom_message entries and jobs-cancel replies are tool
    // results; all of them end jobs, but only a tool result can start one (§9.1).
    const branch = [
      { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: { id: "jb_a", kind: "shell", summary: "a" } } } },
      { type: "message", message: { role: "user", details: { job: { id: "jb_fake", kind: "shell", summary: "x" } } } },
      { type: "custom_message", customType: "pi-base-job-result", details: { endedJobIds: ["jb_a"] } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { job: { id: "jb_b", kind: "subagent", summary: "b" } } } },
      { type: "message", message: { role: "toolResult", toolName: "jobs", details: { endedJobIds: ["jb_c"] } } },
      { type: "message", message: { role: "toolResult", toolName: "other", details: { job: { id: "jb_x", kind: "shell", summary: "fake" }, endedJobIds: ["jb_b"] } } },
      { type: "custom_message", customType: "unknown", details: { endedJobIds: ["jb_b"] } },
      { type: "custom", customType: "pi-base-job-end", data: { reason: "model", endedJobIds: ["jb_d"] } },
    ] as unknown as SessionEntry[];
    const { starts, ended } = readBranchJobRecords(branch);
    expect([...starts.keys()]).toEqual(["jb_a", "jb_b"]);
    expect([...ended]).toEqual(["jb_a", "jb_c", "jb_d"]);
  });

  it("applies committed steer summary updates when replaying branch job records", () => {
    // Intent: lost-job and compaction history must reflect the latest committed steer title without
    // creating start records or trusting errors, unknown tools, blank titles, or post-end steers.
    const branch = [
      { type: "message", message: { role: "toolResult", toolName: "shell", details: { job: { id: "jb_sh", kind: "shell", summary: "npm test" } } } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { job: { id: "jb_sub", kind: "subagent", summary: "Initial", sessionId: "s1", agentType: "worker" } } } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { taskAction: { action: "steer", jobId: "jb_sub", sessionId: "s1", agentType: "worker" } } } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { taskAction: { action: "steer", jobId: "jb_sub", sessionId: "s1", agentType: "worker", summary: "  Phase 2\nwork  " } } } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { taskAction: { action: "steer", jobId: "jb_sub", sessionId: "s1", agentType: "worker", summary: "   " } } } },
      { type: "message", message: { role: "toolResult", toolName: "task", isError: true, details: { taskAction: { action: "steer", jobId: "jb_sub", sessionId: "s1", agentType: "worker", summary: "From error" } } } },
      { type: "message", message: { role: "toolResult", toolName: "other", details: { taskAction: { action: "steer", jobId: "jb_sub", sessionId: "s1", agentType: "worker", summary: "From other tool" } } } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { taskAction: { action: "steer", jobId: "jb_sh", sessionId: "s1", agentType: "worker", summary: "Not for shell" } } } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { taskAction: { action: "steer", jobId: "jb_missing", sessionId: "s2", agentType: "worker", summary: "No start" } } } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { job: { id: "jb_done", kind: "subagent", summary: "Before end", sessionId: "s3", agentType: "worker" } } } },
      { type: "custom_message", customType: "pi-base-job-result", details: { endedJobIds: ["jb_done"] } },
      { type: "message", message: { role: "toolResult", toolName: "task", details: { taskAction: { action: "steer", jobId: "jb_done", sessionId: "s3", agentType: "worker", summary: "After end" } } } },
    ] as unknown as SessionEntry[];

    const { starts } = readBranchJobRecords(branch);
    expect([...starts.keys()]).toEqual(["jb_sh", "jb_sub", "jb_done"]);
    expect(starts.get("jb_sh")?.summary).toBe("npm test");
    expect(starts.get("jb_sub")?.summary).toBe("Phase 2 work");
    expect(starts.get("jb_done")?.summary).toBe("Before end");
  });

  it("tracks unfinished work in JobRegistry as direct managed jobs or openings, excluding detached services", () => {
    // Intent: hasUnfinishedJobs lives on registry without a forwarding re-export in control.ts,
    // and only counts direct managed jobs or pending openings (never detached services or grandchildren).
    expect("hasUnfinishedJobs" in jobControl).toBe(false);

    const registry = new JobRegistry();
    expect(registry.hasUnfinished("root")).toBe(false);

    registry.addDetached(detached("root", "root"));
    expect(registry.hasUnfinished("root")).toBe(false);

    const reservation = registry.reserve("root", "root");
    expect(registry.hasUnfinished("root")).toBe(true);
    reservation.release();
    expect(registry.hasUnfinished("root")).toBe(false);

    const child = subagentJob("root", "child", "root");
    const grandchild = shellJob("child", "root");
    registry.add(child);
    registry.add(grandchild);
    expect(registry.hasUnfinished("root")).toBe(true);
    expect(registry.hasUnfinished("child")).toBe(true);
    registry.markEnded(child.id, "completed");
    expect(registry.hasUnfinished("root")).toBe(false);
    expect(registry.hasUnfinished("child")).toBe(true);
    registry.markEnded(grandchild.id, "completed");
    expect(registry.hasUnfinished("child")).toBe(false);

    const ownedJob = shellJob("singleton-owner", "singleton-owner");
    jobRegistry.add(ownedJob);
    try {
      expect(hasUnfinishedJobs("singleton-owner")).toBe(true);
    } finally {
      jobRegistry.markEnded(ownedJob.id, "completed");
    }
    expect(hasUnfinishedJobs("singleton-owner")).toBe(false);
  });
});
