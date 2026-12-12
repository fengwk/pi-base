import fs from "node:fs";
import promises from "node:fs/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBashRendererTool } from "../src/bash-renderer-register.js";
import { spawnShellCommand } from "../src/bash-operations.js";
import { startBackgroundShell, startDetachedShell, stopDetached } from "../src/jobs/shell-jobs.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { stopSelectedJobs } from "../src/jobs/control.js";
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
    if (timeoutFirst) expect(send.mock.calls[0][1].text).toContain("timeout_seconds (27)");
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
      expect(send.mock.calls[0][1].text).toContain("Timed out.");
      expect(send.mock.calls[0][1].text).not.toContain("Killed");
    } finally {
      kill.mockRestore();
      original(-record.pid, "SIGKILL");
    }
  }, 7500);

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
    const path = join(cwd, "probe.ts");
    await writeFile(path, `import {jobRegistry} from ${JSON.stringify(join(process.cwd(), "src/jobs/registry.ts"))};
      import {startDetachedShell,stopDetached} from ${JSON.stringify(join(process.cwd(), "src/jobs/shell-jobs.ts"))};
      export default () => { globalThis.shellProbe = {jobRegistry,startDetachedShell,stopDetached}; };`);
    const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, additionalExtensionPaths: [path], noSkills: true, noContextFiles: true });
    const host = globalThis as typeof globalThis & { shellProbe?: { jobRegistry: typeof jobRegistry; startDetachedShell: typeof startDetachedShell; stopDetached: typeof stopDetached } };
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    const initial = host.shellProbe!;
    const registry = initial.jobRegistry;
    registry.add({ id: "old", kind: "subagent", sessionId: "parent", ownerSessionId: "root", rootSessionId: "root", startedAt: Date.now(),
      state: "running", agentType: "test", turns: 0, toolCount: 0, summary: "test" });
    const nested = registry.reserve("parent", "root", owner);
    const opening = initial.startDetachedShell({ ...options(), rootSessionId: "root", command: "exec sleep 30" });
    nested.release();
    registry.removeForRoot("root");
    const replacement = registry.reserve("new", "new", owner);
    try {
      const { details } = await opening;
      const { id, pid } = details!.job;
      registry.removeForRoot("root");
      await loader.reload();
      expect(loader.getExtensions().errors).toEqual([]);
      const current = host.shellProbe!;
      expect(current.jobRegistry).not.toBe(registry);
      for (const session of [owner, "parent", "root"]) expect(current.jobRegistry.detachedVisibleTo(session)).toMatchObject([{ id }]);
      for (const session of ["fork", "new"]) expect(current.jobRegistry.detachedVisibleTo(session)).toEqual([]);
      expect(current.jobRegistry.detachedForJob("old")).toMatchObject([{ id }]);
      expect(process.kill(pid, 0)).toBe(true);
      await current.stopDetached(id);
      gone(pid);
      expect(registry.getDetached(id)).toBeUndefined();
    } finally {
      replacement.release();
      delete host.shellProbe;
      for (const { id } of registry.detachedVisibleTo(owner)) await initial.stopDetached(id);
    }
  });

  it.each(["", "\n"])("bounds bytes and preserves a long UTF-8 tail ending with %j", async newline => {
    // Intent: measure actual positional reads, not elapsed time; raw log and UI sanitization are independent.
    const send = vi.spyOn(delivery, "sendToSession");
    const { details: { job } } = await startBackgroundShell({ ...options(), command: "while [ ! -f go ]; do sleep .02; done" });
    const raw = "界".repeat(100000) + "\x1b[31mEND\x1b[0m\x07" + newline;
    await writeFile(job.outputPath, raw);
    const reads = vi.spyOn(fs, "readSync");
    await writeFile(join(cwd, "go"), "");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(reads.mock.calls.map(([, buffer]) => buffer.byteLength)).toEqual([51208]);
    const text = send.mock.calls[0][1].text;
    expect(text).toContain("END");
    expect(text).not.toContain("�");
    expect(text).toContain("shell&lt;&amp;&gt;");
    reads.mockClear();
    const tail = readLogTail(job.outputPath, 1);
    expect(reads.mock.calls.map(([, buffer]) => buffer.byteLength)).toEqual([16384]);
    expect(tail).toEqual([expect.stringMatching(/^界+END ?$/)]);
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
});
