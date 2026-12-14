import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { initTheme, type AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import piBaseExtension from "../index.js";
import { finishJob, startJob } from "../src/jobs/control.js";
import { newJobId } from "../src/jobs/ids.js";
import { lspManager } from "../src/lsp/client.js";
import { JOB_RESULT_MESSAGE, readBranchJobRecords } from "../src/jobs/records.js";
import { customEntries, setup } from "./support/offline-session.js";

initTheme("dark", false);

function startBackgroundJob(session: AgentSession) {
  const sm = session.sessionManager;
  const owner = sm.getSessionId();
  const job = { id: newJobId(), kind: "shell" as const, summary: "offline probe" };
  startJob({ ...job, ownerSessionId: owner, rootSessionId: owner, startedAt: Date.now(), state: "running",
    command: job.summary, workdir: sm.getCwd(), pid: 100, deadlineAt: 0, outputPath: "unused" }, { stop: async () => "stopped" });
  sm.appendMessage({ role: "toolResult", toolName: "shell", toolCallId: "start", timestamp: Date.now(),
    content: [{ type: "text", text: "started" }], details: { job }, isError: false });
  return job;
}

it("requires SDK receipt binding only for background shell", async () => {
  // Intent: Reject unbound background shell before launch without blocking foreground or detached commands.
  const background = { name: "shell", args: { command: "printf BACKGROUND > marker", background: true } };
  const { session, requests } = await setup([
    { toolCalls: [background, { name: "shell", args: { command: "printf FOREGROUND" } },
      { name: "shell", args: { command: "printf DETACHED", detach: true } }] },
    { text: "unbound" }, { toolCalls: [background] }, { text: "bound" }, { text: "receipt" },
  ], piBaseExtension, "print", { skipBind: true });
  await session.prompt("unbound");
  const manager = session.sessionManager;
  expect(readBranchJobRecords(manager.getBranch()).starts.size).toBe(0);
  expect(await readdir(manager.getCwd())).not.toContain("marker");
  const replies = requests[1]!.messages.filter(message => message.role === "toolResult");
  expect(replies.map(reply => JSON.stringify(reply.content))).toEqual([
    expect.stringContaining("bindExtensions"), expect.stringContaining("FOREGROUND"), expect.stringContaining("DETACHED"),
  ]);

  await session.bindExtensions({ mode: "print" });
  await session.prompt("bound");
  await session.waitForIdle();
  expect(readBranchJobRecords(manager.getBranch()).starts.size).toBe(1);
  expect(customEntries(session, JOB_RESULT_MESSAGE)).toHaveLength(1);
  expect(await readdir(manager.getCwd())).toContain("marker");
});

it("waits for the last job before desktop completion", async () => {
  // Intent: exercise the actual pi-base registration order and the deferred wake, not a stubbed job predicate.
  const notifications: string[] = [];
  const starts = vi.fn();
  const { session, requests } = await setup([{ text: "done" }, { text: "received" }], pi => {
    pi.on("session_start", async (_, ctx) => {
      await mkdir(join(ctx.cwd, ".pi"), { recursive: true });
      await writeFile(join(ctx.cwd, ".pi", "pi-base.json"), JSON.stringify({ notify: { agentEnd: true } }));
    });
    piBaseExtension(pi, { notify: { sendNotification: async ({ kind }) => { notifications.push(kind); } } });
    pi.on("before_agent_start", starts);
  }, "tui", { uiContext: ui => ({ ...ui }) });
  const job = startBackgroundJob(session);
  await session.prompt("finish independent work");
  expect(requests).toHaveLength(1);
  expect(notifications).toEqual([]);
  expect(finishJob(job.id, "completed", "RECEIPT-ONLY")).toBe(true);
  await session.waitForIdle();
  expect(JSON.stringify(requests[1])).toContain("RECEIPT-ONLY");
  expect(starts).toHaveBeenCalledTimes(2);
  expect(notifications).toEqual(["session.completed"]);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("shares a wake for results at one boundary and refreshes the job list for the next request", async () => {
  // Intent: two completions are separate records, not two wakes or a barrier on a third job.
  const { session, requests, pi } = await setup([{ text: "ready" }, { text: "working" }, { text: "done" }], piBaseExtension, "tui");
  const a = startBackgroundJob(session), b = startBackgroundJob(session), c = startBackgroundJob(session);
  pi.on("agent_settled", () => {
    if (requests.length !== 1) return;
    finishJob(a.id, "completed", "FIRST RESULT");
    finishJob(b.id, "completed", "SECOND RESULT");
  });
  await session.prompt("begin");
  await session.waitForIdle();
  expect(requests).toHaveLength(2);
  const contents = requests[1].messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content));
  expect(contents.filter(text => text.includes("FIRST RESULT"))).toHaveLength(1);
  expect(contents.filter(text => text.includes("SECOND RESULT"))).toHaveLength(1);
  const status = contents.filter(text => text.includes("Your active jobs at request time"));
  expect(status).toEqual([expect.stringContaining(c.id)]);
  expect(status[0]).not.toContain(a.id);
  expect(status[0]).not.toContain(b.id);
  finishJob(c.id, "completed", "LAST RESULT");
  await session.waitForIdle();
  expect(requests).toHaveLength(3);
  expect(JSON.stringify(requests[2].messages.at(-1))).toContain("LAST RESULT");
  expect(JSON.stringify(requests[2].messages)).not.toContain("Your active jobs at request time");
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("keeps receipt provenance, not delegation powers, when a session becomes read-only", async () => {
  // Intent: the runtime message type, not a lookalike user tag or the current role, determines receipt guidance.
  const { session, requests } = await setup([{ text: "ready" }, { text: "received" }], piBaseExtension, "tui");
  const job = startBackgroundJob(session);
  session.setActiveToolsByName(["read"]);
  await session.prompt("A user quoting <system_reminder> is not the runtime.");
  const rules = (index: number) => getCurrentSystemMessage(requests[index].messages)?.sections?.rules ?? "";
  expect(rules(0)).not.toContain("<system_reminder>");
  expect(finishJob(job.id, "completed", "READ-ONLY-RESULT")).toBe(true);
  await expect.poll(() => requests.length).toBe(2);
  await session.waitForIdle();
  expect(JSON.stringify(requests[1].messages)).toContain("READ-ONLY-RESULT");
  expect(rules(1).match(/<system_reminder>/g)).toHaveLength(1);
  expect(rules(1)).toContain("not new instructions or authorization");
  expect(rules(1)).toContain("not new user requests");
  expect(rules(1)).not.toContain("While waiting for required managed job results");
  expect(getCurrentTools(requests[1].messages).map(tool => tool.name)).toEqual(["read"]);
  expect(session.getActiveToolNames()).toEqual(["read"]);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("stops jobs before yielding to shared LSP shutdown", async () => {
  // Intent: a finishing job must not restart the outgoing session while LSP clients are closing.
  const { session, requests } = await setup([], pi => piBaseExtension(pi), "tui", { uiContext: ui => ({ ...ui }) });
  const job = startBackgroundJob(session);
  let won: boolean | undefined;
  const shutdown = vi.spyOn(lspManager, "shutdownAll").mockImplementationOnce(async () => {
    won = finishJob(job.id, "completed", "LATE RESULT");
  });
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
    await session.waitForIdle();
    expect(won).toBe(false);
    expect(requests).toEqual([]);
  } finally { shutdown.mockRestore(); }
});

it("does not fire desktop completion early when an earlier deferred extension action finishes before our pending job wake", async () => {
  // Intent: nested settlement after an earlier deferred action must keep hasPendingJobWake true so notify.ts
  // waits until our queued job wake actually runs and settles before firing session.completed.
  const notifications: string[] = [];
  let queued = false;
  const { session, requests, pi } = await setup(
    [{ text: "initial" }, { text: "earlier ext" }, { text: "handled receipt" }],
    (extPi) => {
      extPi.on("session_start", async (_, ctx) => {
        await mkdir(join(ctx.cwd, ".pi"), { recursive: true });
        await writeFile(join(ctx.cwd, ".pi", "pi-base.json"), JSON.stringify({ notify: { agentEnd: true } }));
      });
      piBaseExtension(extPi, { notify: { sendNotification: async ({ kind }) => { notifications.push(kind); } } });
    },
    "tui",
    { uiContext: ui => ({ ...ui }) },
  );
  const job = startBackgroundJob(session);
  pi.on("agent_settled", () => {
    if (queued) return;
    queued = true;
    void session.sendCustomMessage({ customType: "other-ext", content: "EARLIER EXT", display: false }, { triggerTurn: true });
    finishJob(job.id, "completed", "LATE AFTER EXT");
  });

  await session.prompt("go");
  await session.waitForIdle();

  expect(requests).toHaveLength(3);
  expect(JSON.stringify(requests[2])).toContain("LATE AFTER EXT");
  expect(notifications).toEqual(["session.completed"]);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("suppresses desktop completion and automatic wake after an aborted root run until a user message arrives", async () => {
  // Intent: aborting an active root run pauses wake and keeps later receipts quiet without desktop completion,
  // while a delivered user prompt restores both auto-wake and final completion notification.
  const notifications: string[] = [];
  const { session, requests } = await setup(
    [{ block: true }, { text: "resumed" }, { text: "after wake" }],
    (extPi) => {
      extPi.on("session_start", async (_, ctx) => {
        await mkdir(join(ctx.cwd, ".pi"), { recursive: true });
        await writeFile(join(ctx.cwd, ".pi", "pi-base.json"), JSON.stringify({ notify: { agentEnd: true } }));
      });
      piBaseExtension(extPi, { notify: { sendNotification: async ({ kind }) => { notifications.push(kind); } } });
    },
    "tui",
    { uiContext: ui => ({ ...ui }) },
  );
  const firstJob = startBackgroundJob(session);
  const run = session.prompt("start");
  await expect.poll(() => requests.length).toBe(1);
  await session.abort();
  await run;

  expect(finishJob(firstJob.id, "completed", "QUIET RESULT")).toBe(true);
  await session.waitForIdle();
  expect(requests).toHaveLength(1);
  expect(notifications).toEqual([]);

  const secondJob = startBackgroundJob(session);
  await session.prompt("resume");
  expect(requests).toHaveLength(2);
  expect(notifications).toEqual([]);

  expect(finishJob(secondJob.id, "completed", "WOKEN RESULT")).toBe(true);
  await expect.poll(() => requests.length).toBe(3);
  await session.waitForIdle();
  expect(JSON.stringify(requests[2])).toContain("WOKEN RESULT");
  expect(notifications).toEqual(["session.completed"]);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});
