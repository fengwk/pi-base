import fs from "node:fs";
import promises from "node:fs/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBashRendererTool } from "../src/bash-renderer-register.js";
import { spawnShellCommand } from "../src/bash-operations.js";
import { cleanJobLogsOnce, startBackgroundShell, startDetachedShell, stopDetached } from "../src/jobs/shell-jobs.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { startJob, stopSelectedJobs } from "../src/jobs/control.js";
import { releaseWhenGone, terminateGroup } from "../src/jobs/termination.js";
import * as delivery from "../src/jobs/delivery.js";
import { readLogTail } from "../src/jobs/ui/tail.js";

let cwd: string;
const owner = "shell<&>";
const options = () => ({ cwd, ownerSessionId: owner, rootSessionId: owner, shellPath: "/bin/sh" });
const ready = (file: string) => vi.waitFor(() => expect(fs.existsSync(join(cwd, file))).toBe(true));
const gone = (pid: number) => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "shell-lifecycle-"));
  vi.stubEnv("TMPDIR", cwd);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await stopSelectedJobs(jobRegistry.owned(owner).map(job => job.id), "model");
  for (const service of jobRegistry.detachedVisibleTo(owner)) await stopDetached(service.id);
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("shell lifecycle", () => {
  it("does not clean through a linked log root", async () => {
    // Intent: startup retention must never remove files outside the real job log directory.
    const outside = join(cwd, "outside");
    const log = join(outside, owner, "jb_old.log");
    await promises.mkdir(join(outside, owner), { recursive: true });
    await writeFile(log, "unrelated");
    await promises.utimes(log, 1, 1);
    await promises.symlink(outside, join(cwd, "pi-base-jobs"), "dir");
    await cleanJobLogsOnce();
    expect(await readFile(log, "utf8")).toBe("unrelated");
  });

  it.each(["root", "session"])("refuses a linked %s before launching a job", async level => {
    // Intent: a pre-existing link in the temporary directory must not redirect command output.
    const root = join(cwd, "pi-base-jobs");
    const outside = join(cwd, "outside");
    await promises.mkdir(outside);
    if (level === "session") await promises.mkdir(root, { mode: 0o700 });
    await promises.symlink(outside, level === "root" ? root : join(root, owner), "dir");
    await expect(startBackgroundShell({ ...options(), command: "echo unexpected" })).rejects.toThrow(/unsafe job log directory/i);
    expect(await promises.readdir(outside)).toEqual([]);
  });

  it("refuses a job log root another user can write", async () => {
    // Intent: even a real directory in shared temporary storage must be safe before creating a session.
    const root = join(cwd, "pi-base-jobs");
    await promises.mkdir(root);
    await promises.chmod(root, 0o777);
    await expect(startDetachedShell({ ...options(), command: "echo unexpected" })).rejects.toThrow(/unsafe job log directory/i);
    expect(await promises.readdir(root)).toEqual([]);
  });

  it.each([true, false])("keeps the first intent (timeout first: %s)", async timeoutFirst => {
    // Intent: fire the actual deadline callback on either side of the synchronous cancel claim.
    const send = vi.spyOn(delivery, "sendToSession");
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { details: { job: { id } } } = await startBackgroundShell({ ...options(), command: "exec sleep 30", timeoutSeconds: 27 });
    const deadline = timers.mock.calls.find(([, ms]) => ms === 27000)![0];
    timers.mockRestore();
    const kill = vi.spyOn(process, "kill");
    if (timeoutFirst) deadline();
    const result = stopSelectedJobs([id], "model");
    if (!timeoutFirst) deadline();
    expect(await result).toMatchObject([{ won: !timeoutFirst, outcome: timeoutFirst ? "timed_out" : "cancelled", cleanup: "confirmed" }]);
    expect(kill.mock.calls.filter(([, signal]) => signal === "SIGTERM")).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(timeoutFirst ? 1 : 0);
    if (timeoutFirst) expect(send.mock.calls[0][1].text).toContain("Reached timeout_seconds (27).\nProcess group shutdown confirmed.");
  });

  it("claims observed exit before cancellation and reads the log once", async () => {
    // Intent: a listener preceding our exit handler re-enters cancel; close must not repeat delivery.
    const send = vi.spyOn(delivery, "sendToSession");
    let result!: ReturnType<typeof stopSelectedJobs>;
    const { details: { job } } = await startBackgroundShell({ ...options(), command: "while [ ! -f go ]; do sleep .02; done; exit 4",
      spawnCommand: (...args) => {
        const child = spawnShellCommand(...args);
        child.once("exit", () => { result = stopSelectedJobs([job.id], "model"); });
        return child;
      } });
    await writeFile(join(cwd, "go"), "");
    await vi.waitFor(() => expect(result).toBeDefined());
    expect(await result).toMatchObject([{ won: false, outcome: "failed" }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].text).toContain('exit_code="4"');
  });

  it("does not let a reentrant cancel during log reading steal the exit", async () => {
    // Intent: duplicate exit/close notifications and log access all observe the same end claim.
    const send = vi.spyOn(delivery, "sendToSession");
    const { details: { job } } = await startBackgroundShell({ ...options(), command: "while [ ! -f go ]; do sleep .02; done; echo done" });
    let result!: ReturnType<typeof stopSelectedJobs>;
    const open = fs.openSync;
    const opens = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (path === job.outputPath) result = stopSelectedJobs([job.id], "model");
      return open(path, flags, mode);
    });
    await writeFile(join(cwd, "go"), "");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(await result).toMatchObject([{ won: false, outcome: "completed" }]);
    expect(opens.mock.calls.filter(([path]) => path === job.outputPath)).toHaveLength(1);
  });

  it.each(["switch", "reload", "fork"] as const)("waits for the descendant on %s", async cause => {
    // Intent: leader exits on TERM but the descendant writes its final output only after release.
    const send = vi.spyOn(delivery, "sendToSession");
    const { details: { job } } = await startBackgroundShell({ ...options(), command:
      `(trap 'touch caught; while [ ! -f go ]; do sleep .02; done; echo finished; exit' TERM; touch ready; while :; do sleep .02; done) & wait` });
    await ready("ready");
    const result = stopSelectedJobs([job.id], "session_closed", cause);
    await ready("caught");
    expect(jobRegistry.get(job.id)?.state).toBe("stopping");
    await writeFile(join(cwd, "go"), "");
    expect(await result).toMatchObject([{ cleanup: "confirmed", outcome: "cancelled" }]);
    expect(send.mock.calls[0][1].text).toContain("finished");
  });

  it("bounds timeout cleanup even if the leader never exits", async () => {
    // Intent: acknowledge both signals without delivering them; no leader event can start a second deadline.
    const send = vi.spyOn(delivery, "sendToSession");
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { details: { job } } = await startBackgroundShell({ ...options(), command: "exec sleep 30", timeoutSeconds: 28 });
    const deadline = timers.mock.calls.find(([, ms]) => ms === 28000)![0];
    timers.mockRestore();
    const record = jobRegistry.get(job.id);
    if (record?.kind !== "shell") throw new Error("missing shell");
    const original = process.kill;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === -record.pid && signal !== 0) return true;
      return original(pid, signal);
    });
    try {
      deadline();
      const [end] = await stopSelectedJobs([job.id], "model");
      expect(end).toMatchObject({ intent: { kind: "timed_out" }, cleanup: "unconfirmed", outcome: "failed", won: false });
      expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[-record.pid, "SIGTERM"], [-record.pid, "SIGKILL"]]);
      expect(send).toHaveBeenCalledOnce();
      const receipt = send.mock.calls[0][1];
      expect(receipt.jobs).toMatchObject([{ outcome: "failed", cleanup: "unconfirmed" }]);
      expect(receipt.text).toContain(`<shell_result job_id="${job.id}" state="failed">\n<command>exec sleep 30</command>\n<output>`);
      expect(receipt.text).toContain(`Reached timeout_seconds (28).\n<error>Timed out. Stop unconfirmed. Last known PID: ${record.pid}.`);
      expect(receipt.text).not.toMatch(/Killed|rerun|Check PID|shutdown confirmed/);
    } finally {
      kill.mockRestore();
      original(-record.pid, "SIGKILL");
    }
  }, 7500);

  it("reports unconfirmed user cancellation on shell as state=unknown XML without exit code", async () => {
    const send = vi.spyOn(delivery, "sendToSession");
    const { details: { job } } = await startBackgroundShell({ ...options(), command: "exec sleep 30" });
    const record = jobRegistry.get(job.id);
    if (record?.kind !== "shell") throw new Error("missing shell");
    const original = process.kill;
    const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target === -record.pid) throw Object.assign(new Error("permission denied"), { code: "EPERM" });
      return original(target, signal);
    });
    try {
      const [end] = await stopSelectedJobs([job.id], "user", "jobs_panel");
      expect(end).toMatchObject({
        outcome: "unknown", cleanup: "unconfirmed",
        intent: { kind: "cancel", by: "user", cause: "jobs_panel" },
        error: expect.stringContaining("Stop unconfirmed"),
      });
      expect(send).toHaveBeenCalledOnce();
      const receipt = send.mock.calls[0]![1];
      expect(receipt.text).toContain(`<shell_result job_id="${job.id}" state="unknown">`);
      expect(receipt.text).toContain(`<command>exec sleep 30</command>`);
      expect(receipt.text).toContain("Stop unconfirmed.");
      expect(receipt.text).not.toContain('state="failed"');
      expect(receipt.text).not.toContain("exit_code=");
      expect(receipt.jobs).toMatchObject([{ outcome: "unknown", cleanup: "unconfirmed" }]);
    } finally {
      kill.mockRestore();
      try { process.kill(-record.pid, "SIGKILL"); } catch { /* already exited */ }
    }
  });

  it.skipIf(process.platform !== "linux")("keeps escalation armed without procfs", async () => {
    // Intent: procfs is an optional zombie check, not a prerequisite for killing a TERM-resistant leader.
    const { details: { job } } = await startBackgroundShell({ ...options(), command: "trap '' TERM; touch ready; exec sleep 30" });
    await ready("ready");
    const record = jobRegistry.get(job.id);
    if (record?.kind !== "shell") throw new Error("missing shell");
    const probe = vi.spyOn(promises, "readdir").mockRejectedValue(new Error("procfs unavailable"));
    try {
      const [end] = await stopSelectedJobs([job.id], "model");
      expect(probe).toHaveBeenCalledWith("/proc");
      expect(end).toMatchObject({ cleanup: "confirmed", outcome: "cancelled" });
      gone(record.pid);
    } finally {
      probe.mockRestore();
      try { process.kill(-record.pid, "SIGKILL"); } catch { /* already exited */ }
    }
  });

  it.each([true, false])("does not report death on denied group access (detach: %s)", async detached => {
    // Intent: failed probes/signals cannot prove absence; duplicate detach stops share a failure and permit retry.
    const input = { ...options(), command: "exec sleep 30" };
    const { details } = await (detached ? startDetachedShell(input) : startBackgroundShell(input));
    const { id, outputPath } = details!.job;
    const job = jobRegistry.get(id);
    const pid = job?.kind === "shell" ? job.pid : jobRegistry.getDetached(id)!.pid;
    const original = process.kill;
    const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target === -pid) throw Object.assign(new Error("permission denied"), { code: "EPERM" });
      return original(target, signal);
    });
    try {
      if (detached) {
        const stopping = stopDetached(id);
        const second = stopDetached(id);
        await expect(Promise.all([stopping, second])).rejects.toThrow(/permission|EPERM/);
        expect(kill.mock.calls.filter(([, signal]) => signal === "SIGTERM")).toHaveLength(1);
        expect(jobRegistry.getDetached(id)?.cleanupError).toContain(String(pid));
      } else {
        const [end] = await stopSelectedJobs([id], "model");
        expect(end).toMatchObject({ cleanup: "unconfirmed", outcome: "failed" });
        expect(end.error).toContain(outputPath);
      }
    } finally {
      kill.mockRestore();
      if (detached) await stopDetached(id);
      else { try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ } }
    }
  });

  it("releases an unconfirmed detached record after actual exit", async () => {
    // Intent: on a late exit the failed stop must not leave a stale PID eligible for reuse.
    const { details } = await startDetachedShell({ ...options(), command: "exec sleep 30" });
    const { id, pid } = details!.job;
    const kill = vi.spyOn(process, "kill").mockImplementationOnce(() => { throw new Error("denied"); });
    await expect(stopDetached(id)).rejects.toThrow(/denied/);
    kill.mockRestore();
    expect(jobRegistry.getDetached(id)?.cleanupError).toContain("denied");
    process.kill(pid, "SIGTERM");
    await vi.waitFor(() => expect(jobRegistry.getDetached(id)).toBeUndefined());
  });

  it.each([["exit 0", 0], ["exit 7", 7], ["kill -TERM $$", 143]] as const)("reports early detach: %s", async (end, code) => {
    // Intent: registration passes through real early exit codes, output and the Pi error marker.
    const tool = registerBashRendererTool({ registerTool: () => {} });
    const result = await tool.execute("call/1", { detach: true, command: `echo hello; ${end}` }, undefined, undefined,
      { cwd, sessionManager: { getSessionId: () => owner, getSessionFile: () => undefined, getEntries: () => [] } });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(`code ${code}`) });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("hello") });
    if (code) expect(result).toMatchObject({ isError: true, details: { __piBase: { isError: true } } });
    else expect(result).not.toHaveProperty("isError", true);
    expect(jobRegistry.detachedVisibleTo(owner)).toEqual([]);
  });

  it.each([true, false])("rolls back failed and interrupted launches (detach: %s)", async detached => {
    const launch = detached ? startDetachedShell : startBackgroundShell;
    // Intent: propagate the OS error, and abort after spawn without leaving an anonymous child.
    const input = { ...options(), command: "exec sleep 30" };
    await expect(launch({ ...input, spawnCommand: () => spawn(join(cwd, "missing")) })).rejects.toThrow(/ENOENT/);
    const controller = new AbortController();
    let pid = 0;
    await expect(launch({ ...input, signal: controller.signal, spawnCommand: (...args) => {
      const child = spawnShellCommand(...args);
      pid = child.pid!;
      controller.abort();
      return child;
    } })).rejects.toThrow(/abort/i);
    expect(pid).toBeGreaterThan(0);
    gone(pid);
    expect(jobRegistry.owned(owner)).toEqual([]);
    expect(jobRegistry.detachedVisibleTo(owner)).toEqual([]);
  });

  it("preserves launch ownership through a real loader reload", async () => {
    // Intent: a nested reservation and its original job chain, not the reused session's new parent, own the process.
    // As in native-mcp-delegation, keep JITI's two module copies out of Vitest's process and source maps.
    const fixture = fileURLToPath(new URL("./fixtures/jobs-detach-reload.mjs", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [fixture], {
      cwd, timeout: 15000, env: { HOME: cwd, PI_CODING_AGENT_DIR: cwd, TMPDIR: cwd, PATH: process.env.PATH },
    });
    expect(stdout.trim()).toBe("reloaded and stopped");
  }, 20000);

  it.each(["", "\n"])("bounds bytes and preserves a long UTF-8 tail ending with %j", async newline => {
    // Intent: measure actual positional reads, not elapsed time; raw log and UI sanitization are independent.
    const send = vi.spyOn(delivery, "sendToSession");
    const { details: { job } } = await startBackgroundShell({ ...options(), command: "while [ ! -f go ]; do sleep .02; done" });
    const raw = "界".repeat(100000) + "Tip: rerun it.界\x1b[31mEND\x1b[0m\x07" + newline;
    await writeFile(job.outputPath, raw);
    const reads = vi.spyOn(fs, "readSync");
    await writeFile(join(cwd, "go"), "");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(reads.mock.calls.map(([, buffer]) => buffer.byteLength)).toEqual([51208]);
    const text = send.mock.calls[0][1].text;
    expect(text).toContain('state="completed" exit_code="0"');
    expect(text).toContain("Tip: rerun it.界END");
    expect(text).not.toContain("�");
    expect(text).toContain("shell&lt;&amp;&gt;");
    expect(text).not.toMatch(/[\x1b\x07]/);
    reads.mockClear();
    const tail = readLogTail(job.outputPath, 1);
    expect(reads.mock.calls.map(([, buffer]) => buffer.byteLength)).toEqual([16384]);
    expect(tail).toEqual([expect.stringMatching(/^界+Tip: rerun it\.界END ?$/)]);
    expect(await readFile(job.outputPath, "utf8")).toBe(raw);
  });

  it("keeps exact line numbers when the snapshot is complete", async () => {
    // Intent: a trailing newline is not an extra line, and the 2,000 line cap is independent of bytes.
    const send = vi.spyOn(delivery, "sendToSession");
    await startBackgroundShell({ ...options(), command: "seq 1 2001" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const text = send.mock.calls[0][1].text;
    expect(text).toContain("<output>\n2\n3\n");
    expect(text).toContain("2001\n[Showing lines 2-2001 of 2001.");
  });

  it.each([true, false])("distinguishes missing logs from empty ones (removed: %s)", async removed => {
    // Intent: log availability does not change the exit outcome.
    const send = vi.spyOn(delivery, "sendToSession");
    const { details: { job } } = await startBackgroundShell({ ...options(), command: "while [ ! -f go ]; do sleep .02; done" });
    if (removed) await rm(job.outputPath);
    await writeFile(join(cwd, "go"), "");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const text = send.mock.calls[0][1].text;
    expect(text).toContain('state="completed"');
    expect(text.includes("unavailable")).toBe(removed);
  });

  it.skipIf(process.platform !== "linux")("skips vanished ENOENT/ESRCH proc entries with recheck but treats EACCES/EPERM conservatively", async () => {
    // Intent: transient process disappearance during /proc scans may be skipped and re-verified, while unreadable entries must never count as confirmed exit.
    vi.useFakeTimers();
    const pid = 98765;
    const kill = vi.spyOn(process, "kill").mockImplementation((target, _signal) => {
      if (target === -pid) return true;
      throw Object.assign(new Error("unexpected"), { code: "ESRCH" });
    });
    const readdir = vi.spyOn(promises, "readdir").mockResolvedValue(["98765", "99999"] as any);
    try {
      for (const code of ["ENOENT", "ESRCH"] as const) {
        readdir.mockClear();
        const readFileSpy = vi.spyOn(promises, "readFile").mockImplementation(async (path) => {
          if (String(path) === "/proc/99999/stat") throw Object.assign(new Error("gone"), { code });
          return `${pid} (sh) Z 1 ${pid} ${pid} 0 0`;
        });
        try {
          await expect(terminateGroup(pid)).resolves.toBeUndefined();
          expect(readdir.mock.calls.length).toBeGreaterThanOrEqual(2);
        } finally {
          readFileSpy.mockRestore();
        }
      }

      for (const code of ["EACCES", "EPERM"] as const) {
        const readFileSpy = vi.spyOn(promises, "readFile").mockImplementation(async (path) => {
          if (String(path) === "/proc/99999/stat") throw Object.assign(new Error("denied"), { code });
          return `${pid} (sh) Z 1 ${pid} ${pid} 0 0`;
        });
        try {
          const stop = terminateGroup(pid);
          const rejected = expect(stop).rejects.toThrow(/Could not confirm exit/);
          await vi.advanceTimersByTimeAsync(5_050);
          await rejected;
        } finally {
          readFileSpy.mockRestore();
        }
      }
    } finally {
      kill.mockRestore();
      readdir.mockRestore();
      vi.useRealTimers();
    }
  });

  it("backs off, deduplicates, and cancels releaseWhenGone without firing signals or treating cancel as exit", async () => {
    // Intent: passive watches after unconfirmed stops must share one backed-off unref'd probe loop per PID and never run release() on manual cancellation.
    vi.useFakeTimers();
    let alive = true;
    const pid = 87654;
    const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      expect(signal).toBe(0);
      if (target === -pid && alive) return true;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    const readdir = vi.spyOn(promises, "readdir").mockResolvedValue([] as any);
    try {
      const first = vi.fn();
      const second = vi.fn();
      const disposeFirst = releaseWhenGone(pid, first);
      const disposeSecond = releaseWhenGone(pid, second);
      await vi.advanceTimersByTimeAsync(0);
      expect(kill).toHaveBeenCalledTimes(2); // single shared probe loop (initial + !found check), not doubled

      // Exponential backoff: 1000ms -> 2000ms -> 4000ms
      await vi.advanceTimersByTimeAsync(999);
      expect(kill).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(kill).toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(1999);
      expect(kill).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(kill).toHaveBeenCalledTimes(6);

      expect(first).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();

      // Releasing only one subscriber keeps the shared watch alive for the other.
      disposeFirst();
      expect(first).not.toHaveBeenCalled();
      alive = false;
      await vi.advanceTimersByTimeAsync(3999);
      expect(second).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      disposeSecond(); // idempotent after watch already fired

      // Releasing the sole subscriber cancels the timer without invoking release().
      alive = true;
      const third = vi.fn();
      const disposeThird = releaseWhenGone(pid, third);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      disposeThird();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(third).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
      kill.mockRestore();
      vi.useRealTimers();
    }
  });

  it("defers nested POSIX shell cleanup only on real root quit, not on child owner_stopped", async () => {
    // Intent: root quit passes origin=quit so nested POSIX shells hand off to the guardian promptly and propagate deferred_on_quit; child-only owner_stopped waits for confirmation.
    const sendRoot = vi.spyOn(delivery, "sendToSession");
    const childSession = `${owner}-child-session`;
    const parent = {
      id: "jb_parent_quit_shell", kind: "subagent" as const, ownerSessionId: owner, rootSessionId: owner,
      startedAt: Date.now(), summary: "worker", state: "running" as const, sessionId: childSession,
      agentType: "worker", turns: 0, toolCount: 0,
    };
    startJob(parent, { stop: async () => ({ block: "parent-stopped", cleanup: "confirmed" }) });
    const { details: { job } } = await startBackgroundShell({
      ...options(), ownerSessionId: childSession, rootSessionId: owner,
      command: "trap '' TERM; touch ready; while :; do sleep 1; done", timeoutSeconds: 30,
    });
    await ready("ready");
    const shellRecord = jobRegistry.get(job.id);
    if (shellRecord?.kind !== "shell") throw new Error("missing shell");
    const startedAt = Date.now();
    try {
      const [end] = await stopSelectedJobs([parent.id], "session_closed", "quit");
      expect(Date.now() - startedAt).toBeLessThan(1500);
      expect(end).toMatchObject({ id: parent.id, outcome: "cancelled", cleanup: "deferred_on_quit" });
      const childReceipt = sendRoot.mock.calls.find(([session]) => session === childSession)?.[1];
      expect(childReceipt?.text).toContain("Shutdown requested on exit; process termination not yet confirmed.");
      expect(childReceipt?.jobs).toMatchObject([{ id: job.id, cleanup: "deferred_on_quit" }]);
    } finally {
      try { process.kill(-shellRecord.pid, "SIGKILL"); } catch { /* already gone */ }
    }

    // Child-session owner_stopped without origin=quit must NOT use the quit shortcut.
    sendRoot.mockClear();
    const { details: { job: childOnly } } = await startBackgroundShell({
      ...options(), ownerSessionId: childSession, rootSessionId: owner,
      command: "touch ready2; exec sleep 30", timeoutSeconds: 30,
    });
    await ready("ready2");
    const [confirmed] = await stopSelectedJobs([childOnly.id], "owner_stopped");
    expect(confirmed).toMatchObject({ id: childOnly.id, outcome: "cancelled", cleanup: "confirmed" });
    const childOnlyReceipt = sendRoot.mock.calls.find(([session]) => session === childSession)?.[1];
    expect(childOnlyReceipt?.text).toContain("Process group shutdown confirmed.");
  });
});
