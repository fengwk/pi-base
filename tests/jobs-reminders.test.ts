import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stopJobs, startJob } from "../src/jobs/control.js";
import { newJobId } from "../src/jobs/ids.js";
import { registerJobSupport } from "../src/jobs/index.js";
import {
  JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE, JOB_SNAPSHOT_ENTRY, readBranchJobRecords, type JobRecordKind, type JobResultSummary,
} from "../src/jobs/records.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { observePiSessions } from "../src/pi-session.js";
import { DEPTH_ENTRY } from "../src/subagent/depth.js";
import { cleanups, customEntries, setup, type Step } from "./support/offline-session.js";

observePiSessions();

type StartSeed = {
  name: string;
  kind: JobRecordKind;
  summary: string;
  owned?: boolean;
  trackedDetached?: boolean;
  alreadyEnded?: boolean;
};

function registerStarts(pi: ExtensionAPI, seeds: StartSeed[]) {
  const controlled: string[] = [];
  const roots = new Set<string>();
  let nextSeed = 0;

  const endIds: string[] = [];
  const detached: string[] = [];
  for (const name of ["shell", "task"]) pi.registerTool({
    name,
    label: "Record test job start",
    description: "Writes a background-job start record for reminder tests.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const seed = seeds[nextSeed++];
      if (!seed) throw new Error("No job-start fixture remains.");
      const id = newJobId();
      const job = {
        id,
        kind: seed.kind,
        summary: seed.summary,
        ...(seed.kind === "shell" || seed.kind === "detached" ? { outputPath: `/tmp/jobs/${seed.name}.log` } : {}),
        ...(seed.kind === "detached" ? { pid: 41235 } : {}),
        ...(seed.kind === "subagent" ? { sessionId: `child-${seed.name}`, agentType: "explorer" } : {}),
      };
      if (seed.trackedDetached) {
        if (seed.kind !== "detached") throw new Error("Only detached fixtures can enter the detached-process table.");
        const ownerSessionId = ctx.sessionManager.getSessionId();
        roots.add(ownerSessionId);
        detached.push(id);
        jobRegistry.addDetached({
          id, ownerSessionId, rootSessionId: ownerSessionId, command: seed.summary, workdir: ctx.cwd,
          pid: 41235, outputPath: `/tmp/jobs/${seed.name}.log`, startedAt: Date.now(),
        });
      }
      if (seed.owned) {
        if (seed.kind !== "shell") throw new Error("Only shell fixtures can be owned by the test session.");
        roots.add(ctx.sessionManager.getSessionId());
        startJob({
          id, kind: "shell", state: "running", ownerSessionId: ctx.sessionManager.getSessionId(),
          rootSessionId: ctx.sessionManager.getSessionId(), startedAt: Date.now(), summary: seed.summary,
          command: seed.summary, workdir: ctx.cwd, pid: 1, outputPath: `/tmp/jobs/${seed.name}.log`, deadlineAt: 0,
        }, { stop: async () => "<shell_result state=\"cancelled\">test stopped</shell_result>" });
        controlled.push(id);
      }
      if (seed.alreadyEnded) endIds.push(id);
      return {
        content: [{ type: "text", text: `Started ${seed.name}` }], details: { job },
      };
    },
  });

  pi.registerTool({
    name: "jobs", label: "jobs", description: "Record completed jobs", parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ended" }], details: { endedJobIds: endIds } }),
  });
  cleanups.push(async () => {
    for (const id of detached) jobRegistry.removeDetached(id);
    if (controlled.length) await stopJobs(controlled, "model");
    for (const root of roots) jobRegistry.removeForRoot(root);
  });
}

function startSteps(count: number, ...tail: Step[]): Step[] {
  return [...Array.from({ length: count }, () => ({ toolCall: "shell" })), ...tail];
}

function branchReminderText(h: Awaited<ReturnType<typeof setup>>): string[] {
  return h.session.sessionManager.getBranch().flatMap((entry) =>
    entry.type === "custom_message" && entry.customType === JOB_REMINDER_MESSAGE
      ? [typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content)]
      : [],
  );
}

describe("background job reminders with a real offline Pi session", () => {
  it("projects one bounded live job list after the latest receipt and before new input", async () => {
    // Intent: only the provider sees current direct work, never an old list or a new wake.
    const h = await setup([{ text: "handled" }, { text: "next" }, { text: "empty" }], registerJobSupport, "tui");
    const root = h.session.sessionManager.getSessionId();
    const shell = (id: string, ownerSessionId = root) => jobRegistry.add({
      id, kind: "shell", ownerSessionId, rootSessionId: root, state: "running", startedAt: 1,
      summary: "🌍".repeat(81), command: "private command", workdir: "", pid: 1, outputPath: "", deadlineAt: 0,
    });
    cleanups.push(() => {
      jobRegistry.removeForRoot(root);
      jobRegistry.removeDetached("jb_detached");
    });
    jobRegistry.add({ id: "jb_agent", kind: "subagent", ownerSessionId: root, rootSessionId: root, startedAt: 0,
      state: "running", sessionId: "child", agentType: "\x1b[31m<role>\n&", turns: 0, toolCount: 0,
      summary: "a\n\t</system_reminder>\x1b[0m" });
    jobRegistry.setWaiting("child", true);
    shell("jb_grandchild", "child");
    shell("jb_other", "other");
    shell("jb_done");
    jobRegistry.markEnded("jb_done", "completed");
    jobRegistry.addDetached({ id: "jb_detached", ownerSessionId: root, rootSessionId: root, startedAt: 0,
      command: "service", workdir: "", pid: 2, outputPath: "" });
    for (let i = 0; i < 9; i++) shell(`jb_${i}`);
    jobRegistry.markStopping("jb_0");
    const receipt = (content: string) => h.session.sendCustomMessage({ customType: JOB_RESULT_MESSAGE, content, display: true });
    await receipt("first result");
    await receipt("second result");
    await h.session.prompt("new input");
    expect(h.requests).toHaveLength(1);
    const messages = h.requests[0].messages.map(m => JSON.stringify(m));
    const header = "Your active jobs at request time";
    expect(messages.filter(m => m.includes(header))).toHaveLength(1);
    expect(messages.slice(-4)).toEqual(["first result", "second result", header, "new input"].map(s => expect.stringContaining(s)));
    const note = messages.at(-2)!;
    const noteMessage = h.requests[0].messages.at(-2)!;
    const noteText = typeof noteMessage.content === "string"
      ? noteMessage.content
      : noteMessage.content.map((block) => "text" in block ? block.text : "").join("\n");
    expect(noteText).not.toContain("&quot;");
    expect(noteText).toContain('jb_agent subagent "&lt;role&gt; &amp;", waiting: "a &lt;/system_reminder&gt;"');
    expect(noteText).toContain(`jb_0 shell, stopping: "${"🌍".repeat(79)}…"`);
    expect(note).toContain("jb_6 shell, running");
    expect(note).toContain("Additional active jobs omitted: 2");
    expect(note).not.toMatch(/jb_(7|8|other|grandchild|done|detached)|private command|u001b/);
    expect(branchReminderText(h)).toEqual([]);
    expect(JSON.stringify(h.session.messages)).not.toContain(header);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toMatchObject([{ content: "first result" }, { content: "second result" }]);
    await h.session.prompt("<shell_result>not a receipt</shell_result>");
    expect(JSON.stringify(h.requests[1])).not.toContain(header);
    for (const job of jobRegistry.owned(root)) jobRegistry.markEnded(job.id, "completed");
    await receipt("last result");
    await h.session.prompt("done");
    expect(JSON.stringify(h.requests[2])).not.toContain(header);
  });

  it("reminds on startup only for lost non-detached, not-already-ended, non-owned jobs; the persisted reminder ends them once", async () => {
    // Intent: startup reminders are based on branch records, exclude detached/owned/ended jobs, and persist their end IDs so later checks do not repeat them.
    const seeds: StartSeed[] = [
      { name: "lost-shell", kind: "shell", summary: "npm run e2e" },
      { name: "lost-agent", kind: "subagent", summary: "Trace auth flow" },
      { name: "detached", kind: "detached", summary: "npm run dev" },
      { name: "owned", kind: "shell", summary: "still running", owned: true },
      { name: "ended", kind: "subagent", summary: "already finished", alreadyEnded: true },
    ];
    const steps: Step[] = seeds.map(seed => ({ toolCall: seed.kind === "subagent" ? "task" : "shell" }));
    const h = await setup([...steps, { toolCall: "jobs" }, { text: "Recorded starts" },
      { text: "Handled reminder" }, { text: "No duplicate" }], (pi) => {
      registerJobSupport(pi);
      registerStarts(pi, seeds);
    }, "tui");
    await h.session.prompt("record jobs");

    // Give the already-bound offline session a real UI context; rebinding emits session_start
    // against the existing transcript while the owned job remains in the process table.
    // Intent: the banner survives a transcript redraw, then gives way to the committed reminder.
    const notices: string[] = [];
    await h.session.bindExtensions({
      mode: "tui",
      uiContext: { ...h.session.extensionRunner.getUIContext(), setWidget: (_key, value) => {
        const lines = typeof value === "function" ? value({} as never, {} as never).render(120) : value;
        notices.push(lines?.join("\n") ?? "");
      } },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/Session reopened.*shell, untracked.*npm run e2e.*explorer.*untracked.*Trace auth flow/s);
    expect(notices[0]).not.toMatch(/already finished|still running|npm run dev|<system_reminder>/);
    expect(branchReminderText(h)).toEqual([]);
    await h.session.prompt("continue");

    const reminder = branchReminderText(h);
    expect(reminder).toHaveLength(1);
    expect(reminder[0]).toContain("<system_reminder>");
    expect(reminder[0]).toContain("Session reopened with missing job results");
    expect(reminder[0]).toContain("</system_reminder>");
    expect(reminder[0]).toContain("npm run e2e");
    expect(reminder[0]).toContain("/tmp/jobs/lost-shell.log");
    expect(reminder[0]).toContain(`se_child-lost-agent (explorer)`);
    expect(reminder[0]).toContain('"Trace auth flow"');
    expect(reminder[0]).not.toContain("&quot;");
    expect(reminder[0]).not.toContain("npm run dev");
    expect(reminder[0]).not.toContain("still running");
    expect(reminder[0]).not.toContain("already finished");
    const reminderEntry = customEntries(h.session, JOB_REMINDER_MESSAGE)[0] as { details?: { endedJobIds?: string[] } };
    // IDs are generated by the fake tool; the branch reminder must end exactly the starts that were lost.
    const starts = h.session.sessionManager.getBranch().flatMap((entry) => {
      if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
      const details = entry.message.details as { job?: { id?: string } } | undefined;
      return details?.job?.id ? [details.job.id] : [];
    });
    expect(reminderEntry.details?.endedJobIds).toEqual([starts[0], starts[1]]);
    await h.session.extensionRunner.emit({ type: "session_start", reason: "startup" });
    await h.session.prompt("check again");
    expect(customEntries(h.session, JOB_REMINDER_MESSAGE)).toHaveLength(1);
    const reminderMessages = h.requests.at(-1)!.messages.filter((message) =>
      JSON.stringify(message).includes("Session reopened with missing job results"));
    expect(reminderMessages).toHaveLength(1);
    expect(notices).toEqual([expect.stringContaining("Session reopened"), ""]);
  });

  it.each([
    {
      name: "fork",
      trigger: async (session: Awaited<ReturnType<typeof setup>>) => {
        await session.session.extensionRunner.emit({ type: "session_start", reason: "fork" });
      },
      firstLine: "This session was forked from another session.",
      tip: "Jobs started before the fork stay with that session",
    },
    ...(["resume", "reload"] as const).map(reason => ({
      name: reason,
      trigger: async (session: Awaited<ReturnType<typeof setup>>) => {
        await session.session.extensionRunner.emit({ type: "session_start", reason });
      },
      firstLine: reason === "resume" ? "This session was resumed" : "Extensions reloaded",
      tip: "Untracked jobs will not report here.",
    })),
    {
      name: "tree move",
      trigger: async (session: Awaited<ReturnType<typeof setup>>) => {
        const manager = session.session.sessionManager;
        const oldLeafId = manager.getLeafId();
        const startEntry = manager.getBranch().find((entry) => {
          if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
          const details = entry.message.details as { job?: { summary?: string } } | undefined;
          return details?.job?.summary === "make build";
        });
        if (!startEntry) throw new Error("Test start record missing.");
        manager.branch(startEntry.id);
        await session.session.extensionRunner.emit({ type: "session_tree", newLeafId: startEntry.id, oldLeafId });
      },
      firstLine: "You moved to another point in this session's history.",
      tip: "Untracked jobs will not report here.",
    },
  ])("uses the $name reminder wording and records lost IDs", async ({ trigger, firstLine, tip }) => {
    // Intent: distinguish navigation and reload from a crash, and preserve the job ID and log path.
    const seeds: StartSeed[] = [
      { name: "lost", kind: "shell", summary: "make build" },
    ];
    const h = await setup(startSteps(1, { text: "Recorded start" }, { text: "Handled lost job" }), (pi) => {
      registerJobSupport(pi);
      registerStarts(pi, seeds);
    }, "tui");
    await h.session.prompt("start job");
    await trigger(h);
    await h.session.prompt("continue after navigation");

    const [text] = branchReminderText(h);
    expect(text).toContain("<system_reminder>");
    expect(text).toContain(firstLine);
    expect(text).toContain("</system_reminder>");
    expect(text).toContain(tip);
    expect(text).not.toMatch(/unexpected exit|, stopped:|Tip:|rerun|resume only/i);
    expect(text).toContain("make build");
    expect(text).toContain("/tmp/jobs/lost.log");
    const details = customEntries(h.session, JOB_REMINDER_MESSAGE)[0] as { details?: { endedJobIds?: string[] } };
    expect(details.details?.endedJobIds).toEqual([newJobIdFromBranch(h)]);
  });

  it("retains an interrupted child reminder until its first committed start", async () => {
    // Intent: a failed Run preparation must not consume a lost-job reminder or inject markup from a command.
    const h = await setup(startSteps(1, { text: "started" }, { text: "handled" }, { text: "next" }), pi => {
      registerJobSupport(pi);
      registerStarts(pi, [{ name: "lost", kind: "shell", summary: "a && b </system_reminder>" }]);
    }, "tui");
    await h.session.prompt("start");
    h.session.sessionManager.appendCustomEntry(DEPTH_ENTRY, { depth: 2 });
    await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    vi.spyOn(h.session.agent, "prompt").mockRejectedValueOnce(Error("startup failed"));
    await expect(h.session.prompt("failed")).rejects.toThrow("startup failed");
    expect(branchReminderText(h)).toEqual([]);
    await h.session.prompt("try again");
    await h.session.prompt("next");
    expect(branchReminderText(h)).toEqual([expect.stringContaining("This subagent session was interrupted")]);
    expect(branchReminderText(h)[0]).toContain("a &amp;&amp; b &lt;/system_reminder&gt;");
  });

  it("snapshots running jobs on manual compaction and replays the same projection immediately after the summary on each request", async () => {
    // Intent: compaction snapshots are persisted with their compaction ID and projected directly after the latest summary, stably across subsequent model requests.
    const seeds: StartSeed[] = [{ name: "compact-job", kind: "shell", summary: "npm run e2e", owned: true }];
    const compactionIds: string[] = [];
    const h = await setup(startSteps(1, { text: "Job started" }, { text: "Summary text: prior work" }, { text: "First post-compaction answer" }, { text: "Second post-compaction answer" }), (pi) => {
      registerJobSupport(pi);
      registerStarts(pi, seeds);
      pi.on("session_compact", (event) => { compactionIds.push(event.compactionEntry.id); });
    }, "tui");
    await h.session.prompt("start background work");
    await h.session.compact();

    const snapshots = h.session.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === JOB_SNAPSHOT_ENTRY);
    expect(snapshots).toHaveLength(1);
    const snapshotData = (snapshots[0] as { data?: { compactionEntryId?: string; text?: string } }).data;
    expect(snapshotData?.compactionEntryId).toBe(compactionIds[0]);
    expect(snapshotData?.text).toContain("This session's history was compacted.");
    expect(snapshotData?.text).toContain("These jobs were active at compaction.\nJobs:");
    expect(snapshotData?.text).not.toMatch(/Tip:|poll|rerun/);
    expect(snapshotData?.text).toContain('"npm run e2e". Output: /tmp/jobs/compact-job.log');
    expect(snapshotData?.text).not.toContain("&quot;");

    await h.session.prompt("first request after compaction");
    await h.session.prompt("next request before another compaction");

    const postCompactionRequests = h.requests.filter((request) =>
      request.messages.some((message) => JSON.stringify(message).includes("Summary text: prior work")));
    expect(postCompactionRequests).toHaveLength(2);
    const projections = postCompactionRequests.map((request) => {
      const serialized = request.messages.map((message) => JSON.stringify(message));
      const summaryIndex = serialized.findIndex((message) => message.includes("Summary text: prior work"));
      expect(summaryIndex).toBeGreaterThanOrEqual(0);
      const projected = serialized[summaryIndex + 1];
      expect(projected).toContain("This session's history was compacted.");
      expect(projected).toContain("npm run e2e");
      return projected;
    });
    expect(projections[1]).toBe(projections[0]);
  });

  it("projects a snapshot into the first request after threshold compaction during a run", async () => {
    // Intent: threshold compaction during an active run exposes the newly persisted snapshot on that run's first post-compaction provider request.
    const seeds: StartSeed[] = [{ name: "auto-compact-job", kind: "shell", summary: "npm run e2e", owned: true }];
    const compactions: Array<{ reason: string; willRetry: boolean; nextRequestIndex: number }> = [];
    let h!: Awaited<ReturnType<typeof setup>>;
    h = await setup(startSteps(1, { text: "Job started" }, { text: "Threshold summary" }, { text: "Response after automatic compaction" }), (pi) => {
      registerJobSupport(pi);
      registerStarts(pi, seeds);
      pi.on("session_compact", (event) => {
        compactions.push({ reason: event.reason, willRetry: event.willRetry, nextRequestIndex: h.requests.length });
      });
    }, "tui");
    h.session.settingsManager.applyOverrides({
      compaction: { enabled: true, reserveTokens: 99_950, keepRecentTokens: 1 },
    });

    await h.session.prompt("start work and trigger threshold compaction");

    expect(compactions.length).toBeGreaterThan(0);
    expect(compactions[0]).toMatchObject({ reason: "threshold", willRetry: false });
    const firstPostCompactionRequest = h.requests[compactions[0]!.nextRequestIndex]!;
    const serialized = firstPostCompactionRequest.messages.map((message) => JSON.stringify(message));
    const summaryIndex = serialized.findIndex((message) => message.includes("The conversation history before this point was compacted into the following summary:"));
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(serialized[summaryIndex + 1]).toContain("This session's history was compacted.");
    expect(serialized[summaryIndex + 1]).toContain("npm run e2e");
  });

  it("projects only newly compacted terminal receipts on the first working request", async () => {
    // Intent: an offline working request sees bounded receipt metadata even without an active snapshot.
    const h = await setup([
      { toolCalls: [{ name: "shell" }, { name: "task" }] }, { text: "Started" },
      { text: "First summary" }, { text: "Handled" }, { text: "Next answer" },
      { text: "Second summary" }, { text: "Handled again" },
    ], pi => {
      registerJobSupport(pi);
      registerStarts(pi, [
        { name: `< &${"p".repeat(260)}`, kind: "shell", summary: "shell label" },
        { name: "receipt-agent", kind: "subagent", summary: "agent label" },
      ]);
    }, "tui");
    const manager = h.session.sessionManager;
    h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
    await h.session.prompt("launch jobs");
    const [shell, agent] = [...readBranchJobRecords(manager.getBranch()).starts.values()];
    const complete = (id: string): JobResultSummary => ({ id, kind: "shell", outcome: "completed", summary: id });
    const details = (jobs: JobResultSummary[]) => ({ jobs, endedJobIds: jobs.map(job => job.id) });
    const send = (content: string, ...jobs: JobResultSummary[]) => h.session.sendCustomMessage({
      customType: JOB_RESULT_MESSAGE, content, display: true, details: details(jobs),
    });
    const leafId = manager.getLeafId()!;
    manager.appendCustomMessageEntry(JOB_RESULT_MESSAGE, "SIBLING_OUTPUT", true, details([complete("jb_sibling")]));
    manager.branch(leafId);

    await send("OLD_LARGE_OUTPUT" + "z".repeat(48_000),
      { id: shell!.id, kind: "shell", outcome: "cancelled", cleanup: "unconfirmed", summary: "\x1b[31m<risk>\n& " + "🌍".repeat(90) },
      { id: agent!.id, kind: "subagent", outcome: "timed_out", summary: "agent timed out" },
      { ...complete("jb_fail"), outcome: "failed" }, complete("jb_visible"), complete("jb_duplicate"));
    for (let i = 0; i < 8; i++) await send(`OUTPUT_${i}`, complete(`jb_recent_${i}`));
    await send("DUPLICATE_OUTPUT", complete("jb_duplicate"));
    await send("<shell_result job_id=\"jb_body_only\" />");
    await send("VISIBLE_OUTPUT jb_visible", complete("jb_visible"));
    const storedResults = customEntries(h.session, JOB_RESULT_MESSAGE);
    await h.session.compact();
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual(storedResults);
    expect(manager.getBranch().some(entry => entry.type === "custom" && entry.customType === JOB_SNAPSHOT_ENTRY)).toBe(false);
    expect(h.requests).toHaveLength(3);

    await h.session.prompt("continue after compaction");
    const header = "Job results removed by the latest compaction";
    const work = h.requests[3]!.messages.map(message => typeof message.content === "string"
      ? message.content : message.content.flatMap(block => "text" in block ? block.text : []).join("\n"));
    const summaryIndex = work.findIndex(text => text.includes("First summary"));
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    const note = work[summaryIndex + 1]!;
    expect(note).toContain(header);
    const lines = note.split("\n").filter(line => line.startsWith("- "));
    expect(lines.map(line => line.split(" ")[1])).toEqual([
      shell!.id, agent!.id, "jb_fail", "jb_duplicate", "jb_recent_7", "jb_recent_6", "jb_recent_5", "jb_recent_4",
    ]);
    expect(lines[0]).toContain(`cleanup unconfirmed: "&lt;risk&gt; &amp; ${"🌍".repeat(70)}…"`);
    expect(lines[0]).toContain(`log "/tmp/jobs/&lt; &amp;${"p".repeat(226)}…"`);
    expect(lines[1]).toContain('timed_out: "agent timed out"; session "se_child-receipt-agent"');
    expect(note).toContain("Additional compacted job results omitted: 4.");
    expect(work.filter(text => text.includes("jb_visible"))).toEqual(["VISIBLE_OUTPUT jb_visible"]);
    expect(work.join("\n")).not.toMatch(/OLD_LARGE_OUTPUT|DUPLICATE_OUTPUT|jb_sibling|jb_body_only/);
    expect(branchReminderText(h)).toEqual([]);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual(storedResults);

    await h.session.prompt("another working request");
    expect(JSON.stringify(h.requests[4])).not.toContain(header);
    await send("NEW_RETAINED_OUTPUT", complete("jb_retained"));
    await h.session.compact();
    await h.session.prompt("continue after second compaction");
    const second = JSON.stringify(h.requests[6]);
    expect(second).toContain("jb_visible shell, completed");
    expect(second).toContain("NEW_RETAINED_OUTPUT");
    expect(second).not.toMatch(/jb_duplicate|jb_fail|jb_retained shell|VISIBLE_OUTPUT|jb_sibling/);
  });

  it("retries the compacted receipt digest after a truncated working response", async () => {
    // Intent: a truncated response leaves the digest eligible until a successful response.
    const h = await setup([
      { text: "Started" }, { text: "Summary" }, { text: "Partial answer", stopReason: "length" },
      { text: "Handled" }, { text: "Next answer" },
    ], registerJobSupport, "tui");
    await h.session.prompt("start work");
    await h.session.sendCustomMessage({
      customType: JOB_RESULT_MESSAGE, content: "Old receipt", display: true,
      details: { endedJobIds: ["jb_done"], jobs: [{ id: "jb_done", kind: "shell", outcome: "completed", summary: "finished" }] },
    });
    await h.session.sendCustomMessage({ customType: JOB_RESULT_MESSAGE, content: "Retained receipt", display: true });
    await h.session.compact();

    const header = "Job results removed by the latest compaction";
    const expectDigest = (index: number) => {
      const request = JSON.stringify(h.requests[index]);
      expect(request).toContain(header);
      expect(request).toContain("jb_done shell, completed");
    };
    await h.session.prompt("continue after compaction");
    expectDigest(2);
    expect(h.session.sessionManager.getBranch().at(-1)).toMatchObject({
      type: "message", message: { role: "assistant", stopReason: "length" },
    });

    await h.session.prompt("retry after truncation");
    expectDigest(3);
    await h.session.prompt("continue after success");
    expect(h.requests).toHaveLength(5);
    expect(JSON.stringify(h.requests[4])).not.toContain(header);
  });

  it("uses the detached-only compaction snapshot without a Jobs section", async () => {
    // Intent: a tracked detached process alone produces the detached-specific snapshot and omits the empty Jobs section.
    const seeds: StartSeed[] = [{ name: "detached-only", kind: "detached", summary: "npm run dev", trackedDetached: true }];
    const h = await setup(startSteps(1, { text: "Detached process registered" }, { text: "Summary text: detached process" }), (pi) => {
      registerJobSupport(pi);
      registerStarts(pi, seeds);
    }, "tui");
    await h.session.prompt("start detached process");
    await h.session.compact();

    const snapshot = h.session.sessionManager.getBranch().find((entry) => entry.type === "custom" && entry.customType === JOB_SNAPSHOT_ENTRY);
    const text = snapshot?.type === "custom" ? (snapshot.data as { text?: string } | undefined)?.text : undefined;
    expect(text).toContain("This session's history was compacted.");
    expect(text).toContain("These detached processes were tracked at compaction.");
    expect(text).not.toMatch(/Tip:|use jobs/);
    expect(text).toContain("Detached processes (no result):");
    expect(text).toContain("PID 41235");
    expect(text).toContain('"npm run dev". Output: /tmp/jobs/detached-only.log');
    expect(text).not.toContain("&quot;");
    expect(text).not.toContain("Jobs:");
  });
});

function newJobIdFromBranch(h: Awaited<ReturnType<typeof setup>>): string {
  const start = h.session.sessionManager.getBranch().find((entry) => {
    if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
    const details = entry.message.details as { job?: { summary?: string } } | undefined;
    return details?.job?.summary === "make build";
  });
  if (!start || start.type !== "message" || start.message.role !== "toolResult") throw new Error("Test start record missing.");
  return (start.message.details as { job: { id: string } }).job.id;
}
