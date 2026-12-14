// Intent: real POSIX shell-job processes verify logging, completion, cancellation escalation, and detached survival.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escapeJobXmlText } from "../src/xml.js";
import { startBackgroundShell, startDetachedShell, stopDetached, cleanJobLogsOnce } from "../src/jobs/shell-jobs.js";
import { newJobId } from "../src/jobs/ids.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { stopJobs } from "../src/jobs/control.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { attachSession, detachSession } from "../src/jobs/delivery.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cleanups, customEntries, setup } from "./support/offline-session.js";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "shell-jobs-"));
  vi.stubEnv("TMPDIR", cwd);
});
const liveIds: string[] = [];
const liveBackgroundIds: string[] = [];
async function startTrackedBackground(options: Parameters<typeof startBackgroundShell>[0]) {
  const result = await startBackgroundShell(options);
  liveBackgroundIds.push(result.details.job.id);
  return result;
}
function waitFor(predicate: () => boolean | Promise<boolean>, timeout = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = async () => {
      if (await predicate()) resolve();
      else if (Date.now() - started > timeout) reject(new Error("Timed out waiting for process state"));
      else setTimeout(check, 25);
    };
    void check();
  });
}

afterEach(async () => {
  for (const id of liveBackgroundIds.splice(0)) await stopJobs([id], "model");
  for (const id of liveIds.splice(0)) await stopDetached(id);
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

describe("shell-job log retention", () => {
  it("removes only logs older than seven days and empty directories once under the tmpdir environment", async () => {
    // Intent: retention is confined to an isolated temporary root, preserves recent and non-log files, removes empty directories, and runs once.
    const isolatedTmpdir = await mkdtemp(join(tmpdir(), "shell-job-retention-"));
    const oldEnv = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
    process.env.TMPDIR = isolatedTmpdir;
    process.env.TMP = isolatedTmpdir;
    process.env.TEMP = isolatedTmpdir;
    const root = join(isolatedTmpdir, "pi-base-jobs");
    const keptDirectory = join(root, "session-keep");
    const expiredDirectory = join(root, "session-expired");
    const emptyDirectory = join(root, "session-empty");
    const expiredLog = join(keptDirectory, "expired.log");
    const recentLog = join(keptDirectory, "recent.log");
    const unrelatedFile = join(keptDirectory, "notes.txt");
    const soleExpiredLog = join(expiredDirectory, "expired.log");
    const serviceId = newJobId();
    const liveLog = join(keptDirectory, `${serviceId}.log`);
    try {
      await mkdir(root, { mode: 0o700 });
      await Promise.all([keptDirectory, expiredDirectory, emptyDirectory].map(path => mkdir(path, { mode: 0o700 })));
      await Promise.all([writeFile(expiredLog, "stale"), writeFile(recentLog, "recent"), writeFile(unrelatedFile, "not a log"), writeFile(soleExpiredLog, "stale")]);
      const now = Date.now();
      const old = new Date(now - 8 * 24 * 60 * 60 * 1000);
      const recent = new Date(now - 6 * 24 * 60 * 60 * 1000);
      await Promise.all([
        utimes(expiredLog, old, old), utimes(soleExpiredLog, old, old),
        utimes(recentLog, recent, recent), utimes(unrelatedFile, old, old),
      ]);

      // Intent: a reload still owns the quiet service, even if its last output predates the cutoff.
      await writeFile(liveLog, "running");
      await utimes(liveLog, old, old);
      jobRegistry.addDetached({ id: serviceId, ownerSessionId: "session-keep", rootSessionId: "session-keep",
        pid: 123, command: "service", workdir: cwd, outputPath: liveLog, startedAt: old.getTime() });
      await cleanJobLogsOnce();
      await expect(readFile(liveLog, "utf8")).resolves.toBe("running");
      await expect(readFile(expiredLog)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(soleExpiredLog)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(recentLog, "utf8")).resolves.toBe("recent");
      await expect(readFile(unrelatedFile, "utf8")).resolves.toBe("not a log");
      expect(await readdir(root)).toEqual(["session-keep"]);
      expect((await stat(keptDirectory)).isDirectory()).toBe(true);

      const addedAfterFirstCleanup = join(keptDirectory, "added-after-cleanup.log");
      await writeFile(addedAfterFirstCleanup, "stale after first pass");
      await utimes(addedAfterFirstCleanup, old, old);
      await cleanJobLogsOnce();
      await expect(readFile(addedAfterFirstCleanup, "utf8")).resolves.toBe("stale after first pass");
    } finally {
      jobRegistry.removeDetached(serviceId);
      for (const [key, value] of Object.entries(oldEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(isolatedTmpdir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("shell jobs on POSIX", () => {
  it("writes background output to its log and records natural completion", async () => {
    // Intent: a background process uses a dedicated process group and persistent log, then completes its core job record.
    const result = await startTrackedBackground({
      command: "while [ ! -f go ]; do sleep .02; done; printf background-output",
      cwd, ownerSessionId: `shell-test-${process.pid}`, rootSessionId: "root",
      shellPath: "/bin/sh", timeoutSeconds: 10,
    });
    const id = result.details.job.id;
    const job = jobRegistry.get(id)!;
    await writeFile(join(cwd, "go"), "");
    await waitFor(() => job.state === "ended");
    const outputPath = result.details.job.outputPath!;
    expect(result.content).toBe(`Started background shell job ${id}. Output: ${outputPath}\nExpect <shell_result> asynchronously on completion, failure, or timeout.`);
    expect(await readFile(outputPath, "utf8")).toBe("background-output");
    expect(job.outcome).toBe("completed");
  });

  it("delivers a real failed shell receipt with truncated output through the session outbox", async () => {
    // Intent: a real nonzero shell process produces the §10.6 failed receipt, truncation hint, and full-log path through the live delivery harness.
    const command = "printf '%0200000d' 0; printf '</output>&'; exit 7";
    let jobId = "";
    let outputPath = "";
    const h = await setup([{ toolCall: "shell" }, { text: "handled failed receipt" }], (pi) => {
      registerJobSupport(pi);
      pi.on("session_start", (_event, ctx) => {
        const sessionId = ctx.sessionManager.getSessionId();
        cleanups.unshift(() => { detachSession(sessionId); jobRegistry.removeForRoot(sessionId); });
      });
      pi.registerTool({
        name: "shell", label: "start real background shell", description: "Starts a real test shell process.",
        parameters: Type.Object({}),
        async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
          const sessionId = ctx.sessionManager.getSessionId();
          const result = await startTrackedBackground({
            command, cwd: ctx.cwd, ownerSessionId: sessionId, rootSessionId: sessionId,
            shellPath: "/bin/sh", timeoutSeconds: 10,
          });
          jobId = result.details.job.id;
          outputPath = result.details.job.outputPath!;
          return { content: [{ type: "text", text: result.content }], details: result.details };
        },
      });
    });

    await h.session.prompt("start it");
    await waitFor(() => customEntries(h.session, JOB_RESULT_MESSAGE).length === 1);
    const receipt = h.session.sessionManager.getBranch().find((entry) =>
      entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE) as { content: string; details: unknown } | undefined;
    expect(jobId).toMatch(/^jb_/);
    expect(await stat(outputPath).then(({ size }) => size)).toBeGreaterThan(100_000);
    expect(receipt?.content).toContain(`<shell_result job_id="${jobId}" state="failed" exit_code="7">\n<command>${escapeJobXmlText(command)}</command>\n<output>\n`);
    expect(receipt?.content).toContain(`\n[Showing the end of the output. Full output: ${escapeJobXmlText(outputPath)}]\n</output>\nLog: ${escapeJobXmlText(outputPath)}\n</shell_result>\n</system_reminder>`);
    expect(receipt?.content).not.toContain("&apos;");
    expect(receipt?.content).not.toContain("&quot;");
    expect(receipt?.content).toContain("&lt;/output&gt;&amp;\n[Showing");
    expect(receipt?.details).toMatchObject({
      endedJobIds: [jobId], jobs: [{ id: jobId, kind: "shell", summary: command, outcome: "failed" }],
    });
  });

  it("stops a background process group and ends it as cancelled", async () => {
    // Intent: stopping a background job terminates its complete POSIX process group and returns only after cleanup.
    const result = await startTrackedBackground({
      command: "sleep 30",
      cwd, ownerSessionId: `shell-test-${process.pid}`, rootSessionId: "root",
      shellPath: "/bin/sh", timeoutSeconds: 30,
    });
    const id = result.details.job.id;
    const job = jobRegistry.get(id)!;
    const { stopJobs } = await import("../src/jobs/control.js");
    await stopJobs([id], "model");
    expect(job.state).toBe("ended");
    expect(job.outcome).toBe("cancelled");
  });

  it("returns immediately on true quit while the process-group escalation remains active", async () => {
    // Intent: session shutdown emits its cancellation receipt promptly while SIGKILL escalation still cleans up a SIGTERM-resistant group.
    const result = await startTrackedBackground({
      command: "trap '' TERM; printf ready; while :; do sleep 1; done",
      cwd, ownerSessionId: `shell-test-${process.pid}`, rootSessionId: "root",
      shellPath: "/bin/sh", timeoutSeconds: 30,
    });
    const id = result.details.job.id;
    const job = jobRegistry.get(id)!;
    if (job.kind !== "shell") throw new Error("Expected a shell job.");
    await waitFor(async () => (await readFile(job.outputPath, "utf8")).includes("ready"));
    const { stopJobs } = await import("../src/jobs/control.js");
    const sendMessage = vi.fn();
    attachSession(job.ownerSessionId, { sendMessage } as unknown as ExtensionAPI, "tui");
    const startedAt = Date.now();
    try { await stopJobs([id], "session_closed", "quit"); }
    finally { detachSession(job.ownerSessionId); }
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: expect.stringContaining("<output>\nready\n</output>\nShutdown requested on exit; process termination not yet confirmed."),
      details: expect.objectContaining({ jobs: [expect.objectContaining({ cleanup: "deferred_on_quit" })] }),
    }), { triggerTurn: false });
    expect((await job.ending!.done).cleanup).toBe("deferred_on_quit");
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(job.outcome).toBe("cancelled");
    await waitFor(() => {
      try { process.kill(job.pid, 0); return false; } catch { return true; }
    }, 5000);
  });

  it("waits for timed-out process-group escalation before finishing the job", async () => {
    // Intent: timeout receipts wait for SIGKILL escalation and live POSIX process-group cleanup.
    const result = await startTrackedBackground({
      command: "trap '' TERM; while :; do sleep 1; done",
      cwd, ownerSessionId: `shell-test-${process.pid}`, rootSessionId: "root",
      shellPath: "/bin/sh", timeoutSeconds: 0.1,
    });
    const id = result.details.job.id;
    const job = jobRegistry.get(id)!;
    const startedAt = Date.now();
    await waitFor(() => job.state === "ended", 7000);
    expect(job.outcome).toBe("timed_out");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2500);
  });

  it("keeps detached process alive after start and removes it after stopDetached", async () => {
    // Intent: detached POSIX children survive the launching extension and remain explicitly stoppable by their job ID.
    const result = await startDetachedShell({
      command: "sleep 30",
      cwd, ownerSessionId: `shell-test-${process.pid}`, rootSessionId: "root",
      shellPath: "/bin/sh",
    });
    const details = result.details!;
    const id = details.job.id;
    liveIds.push(id);
    const record = jobRegistry.getDetached(id)!;
    expect(result.content).toBe(`Started detached process ${id} (PID ${record.pid}). Output: ${record.outputPath}\nIt runs independently of this session, has no time limit and sends no completion result. Readiness was not checked.`);
    expect(record.pid).toBe(details.job.pid);
    expect(() => process.kill(record.pid, 0)).not.toThrow();
    await stopDetached(id);
    expect(jobRegistry.getDetached(id)).toBeUndefined();
    expect(() => process.kill(record.pid, 0)).toThrow();
  });

  it("stops a detached group after its separate Node parent exits", async () => {
    // Intent: detached process groups outlive the Node process that started them and remain stoppable by the owner process.
    const parent = spawn(process.execPath, ["-e", `const {spawn}=require('node:child_process'); const child=spawn('/bin/sh',['-c','sleep 30'],{detached:true,stdio:'ignore'}); process.stdout.write(String(child.pid)+'\\n'); child.unref();`], {
      cwd, stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    parent.stdout!.setEncoding("utf8");
    parent.stdout!.on("data", (chunk: string) => { output += chunk; });
    await once(parent, "close");
    const pid = Number(output.trim());
    const id = newJobId();
    try {
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      expect(() => process.kill(pid, 0)).not.toThrow();
      jobRegistry.addDetached({
        id, ownerSessionId: `shell-test-${process.pid}`, rootSessionId: "root", command: "sleep 30",
        workdir: process.cwd(), pid, outputPath: "", startedAt: Date.now(),
      });
      await stopDetached(id);
      expect(jobRegistry.getDetached(id)).toBeUndefined();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(-pid, "SIGKILL"); } catch { /* The group may already be gone. */ }
      }
      jobRegistry.removeDetached(id);
    }
  });
});
