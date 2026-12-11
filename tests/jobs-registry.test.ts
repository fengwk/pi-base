import { describe, expect, it } from "vitest";
import { isJobId, newJobId, parseSessionRef, sessionRef, shortId } from "../src/jobs/ids.js";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { readBranchJobRecords, readEndedJobIds, readJobResults, readJobStart, systemReminder } from "../src/jobs/records.js";
import { JobTable, type DetachedProcess, type ShellJob, type SubagentJob } from "../src/jobs/registry.js";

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

describe("JobTable", () => {
  it("keeps the first final state and refuses later transitions", () => {
    // Intent: completion, timeout, failure and stop can race; only the first final state counts (§15.1).
    const table = new JobTable();
    const job = shellJob("root");
    table.add(job);
    expect(table.markStopping(job.id)).toBe(true);
    expect(table.markStopping(job.id)).toBe(false);
    expect(table.markEnded(job.id, "cancelled")).toBe(true);
    expect(table.markEnded(job.id, "completed")).toBe(false);
    expect(table.markStopping(job.id)).toBe(false);
    expect(table.get(job.id)).toMatchObject({ state: "ended", outcome: "cancelled" });
  });

  it("lists only unfinished jobs, oldest first, per owner and per tree", () => {
    // Intent: idle/waiting decisions and the UI only look at jobs that have not ended.
    const table = new JobTable();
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

  it("resolves subagent ancestry for detached-process visibility", () => {
    // Intent: a detached process is listed for the session that started it and every ancestor,
    // never for siblings (§5.3).
    const table = new JobTable();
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

  it("forgets a whole tree when its root closes and notifies listeners on every change", () => {
    // Intent: UI subscribers re-render on each change; closing a root leaves no stale records.
    const table = new JobTable();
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

    table.markEnded(sub.id, "completed");
    table.updateSubagent(sub.id, { turns: 9 });
    expect(table.get(sub.id)).toMatchObject({ turns: 2 });

    table.removeForRoot("root");
    expect(table.get(sub.id)).toBeUndefined();
    expect(table.detachedForRoot("root")).toEqual([]);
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
    expect(systemReminder("body")).toBe("<system_reminder>\nbody\n</system_reminder>");
  });

  it("collects branch start records only from tool results and end records from any entry", () => {
    // Intent: receipts and reminders are custom_message entries and jobs-cancel replies are tool
    // results; all of them end jobs, but only a tool result can start one (§9.1).
    const branch = [
      { type: "message", message: { role: "toolResult", details: { job: { id: "jb_a", kind: "shell", summary: "a" } } } },
      { type: "message", message: { role: "user", details: { job: { id: "jb_fake", kind: "shell", summary: "x" } } } },
      { type: "custom_message", customType: "pi-base-job-result", details: { endedJobIds: ["jb_a"] } },
      { type: "message", message: { role: "toolResult", details: { job: { id: "jb_b", kind: "subagent", summary: "b" } } } },
      { type: "message", message: { role: "toolResult", details: { endedJobIds: ["jb_c"] } } },
    ] as unknown as SessionEntry[];
    const { starts, ended } = readBranchJobRecords(branch);
    expect([...starts.keys()]).toEqual(["jb_a", "jb_b"]);
    expect([...ended]).toEqual(["jb_a", "jb_c"]);
  });
});
