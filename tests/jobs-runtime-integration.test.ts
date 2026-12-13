import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { initTheme, type AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import piBaseExtension from "../index.js";
import { finishJob, startJob } from "../src/jobs/control.js";
import { newJobId } from "../src/jobs/ids.js";
import { lspManager } from "../src/lsp/client.js";
import { setup } from "./support/offline-session.js";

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
