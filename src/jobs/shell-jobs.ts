import { open, mkdir, readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from "@earendil-works/pi-coding-agent";
import { resolveSignalExitCode, spawnShellCommand } from "../bash-operations.js";
import { createGracefulTerminator, DEFAULT_FORCE_KILL_AFTER_MS } from "../process-termination.js";
import { finishJob, startJob, type JobControl } from "./control.js";
import { newJobId } from "./ids.js";
import { jobTable, type DetachedProcess, type ShellJob, type StopReason } from "./registry.js";
import { registerProcessGroup } from "./guardian.js";

const DEFAULT_TIMEOUT_SECONDS = 1800;
const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
let logsCleaned = false;

export interface ShellJobOptions {
  command: string;
  spawnCommand?: typeof spawnShellCommand;
  cwd: string;
  ownerSessionId: string;
  rootSessionId: string;
  shellPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutSeconds?: number;
}

export interface DetachedShellOptions extends Omit<ShellJobOptions, "timeoutSeconds"> {}

const logRoot = () => join(tmpdir(), "pi-base-jobs");
async function prepareLog(ownerSessionId: string, id: string): Promise<string> {
  const directory = join(logRoot(), ownerSessionId);
  if (!ownerSessionId || ownerSessionId === "." || ownerSessionId === ".." || /[/\\]/.test(ownerSessionId)) {
    throw new Error("Invalid shell job owner session ID.");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return join(directory, `${id}.log`);
}

async function readOutput(path: string): Promise<{ content: string; hint: string }> {
  const tailLimit = DEFAULT_MAX_BYTES + 8;
  const tailChunks: Buffer[] = [];
  let tailBytes = 0;
  let totalBytes = 0;
  let newlineCount = 0;
  let lastByte: number | undefined;
  try {
    const { size } = await stat(path);
    if (size === 0) return { content: "", hint: "" };
    // A descendant can still be writing: read a snapshot, not a growing stream.
    for await (const value of createReadStream(path, { end: size - 1 })) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      totalBytes += chunk.length;
      for (const byte of chunk) if (byte === 0x0a) newlineCount++;
      if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
      tailChunks.push(chunk);
      tailBytes += chunk.length;
      while (tailBytes > tailLimit && tailChunks.length > 0) {
        const excess = tailBytes - tailLimit;
        const first = tailChunks[0]!;
        if (first.length <= excess) {
          tailChunks.shift();
          tailBytes -= first.length;
        } else {
          tailChunks[0] = first.subarray(excess);
          tailBytes -= excess;
        }
      }
    }
  } catch { /* An absent or concurrently removed log has empty output. */ }

  let tail = Buffer.concat(tailChunks, tailBytes);
  let firstByte = 0;
  while (firstByte < tail.length && (tail[firstByte]! & 0xc0) === 0x80) firstByte++;
  if (firstByte > 0) tail = tail.subarray(firstByte);
  const result = truncateTail(tail.toString("utf8"), { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  const totalLines = totalBytes === 0 ? 0 : newlineCount + (lastByte === 0x0a ? 0 : 1);
  const truncated = totalBytes > DEFAULT_MAX_BYTES || totalLines > DEFAULT_MAX_LINES;
  const hint = truncated
    ? `[Showing lines ${totalLines - result.outputLines + 1}-${totalLines} of ${totalLines}. Full output: ${path}]`
    : "";
  return { content: result.content, hint };
}

function summaryOf(command: string): string {
  return command.split(/\r?\n/, 1)[0] ?? "";
}

function shellResult(job: ShellJob, state: "completed" | "failed" | "timed_out" | "cancelled", exitCode?: number, output = "", hint = "", timeoutSeconds?: number): string {
  const attributes = [`job_id="${job.id}"`, `state="${state}"`, ...(exitCode !== undefined && exitCode !== 0 ? [`exit_code="${exitCode}"`] : [])];
  const timeoutText = state === "timed_out"
    ? `\nKilled after reaching timeout_seconds (${timeoutSeconds}). If it needs longer, rerun it with a larger timeout_seconds.`
    : "";
  return `<shell_result ${attributes.join(" ")}>\n<command>${job.command}</command>\n<output>\n${output}${hint ? `${output ? "\n" : ""}${hint}` : ""}\n</output>${timeoutText}\n</shell_result>`;
}

function groupExists(pid: number): boolean {
  try { process.kill(process.platform === "win32" ? pid : -pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function groupHasLiveProcesses(pgid: number): Promise<boolean> {
  if (!groupExists(pgid)) return false;
  if (process.platform !== "linux") return true;
  const entries = await readdir("/proc").catch(() => undefined);
  if (!entries) return true;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const statLine = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "");
    const closeParen = statLine.lastIndexOf(")");
    if (closeParen < 0) continue;
    const fields = statLine.slice(closeParen + 2).split(" ");
    if (fields[0] !== "Z" && fields[0] !== "X" && Number(fields[2]) === pgid) return true;
  }
  return false;
}

function waitForGroupExit(pgid: number, unref = false, maxWaitMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    const deadline = Date.now() + maxWaitMs;
    const poll = async () => {
      if (!await groupHasLiveProcesses(pgid) || Date.now() >= deadline) resolve();
      else { const timer = setTimeout(() => { void poll(); }, 50); if (unref) timer.unref(); }
    };
    void poll();
  });
}

function spawnOptions(options: ShellJobOptions | DetachedShellOptions, output: number | "pipe", detached: boolean) {
  return {
    shellPath: options.shellPath,
    env: options.env,
    detached,
    output,
  };
}

function exitCode(child: ChildProcess): number {
  return child.exitCode ?? resolveSignalExitCode(child.signalCode);
}

function runTaskkill(args: string[]): void {
  try {
    const killer = spawn("taskkill", args, { stdio: "ignore", detached: true });
    killer.on("error", () => undefined);
    killer.unref();
  } catch { /* Best-effort process-tree termination. */ }
}

export async function startBackgroundShell(options: ShellJobOptions) {
  const id = newJobId();
  const outputPath = await prepareLog(options.ownerSessionId, id);
  const file = await open(outputPath, "ax", 0o600);
  let child: ChildProcess;
  try { child = (options.spawnCommand ?? spawnShellCommand)(options.command, options.cwd, spawnOptions(options, file.fd, process.platform !== "win32")); }
  catch (error) { await file.close(); throw error; }
  child.on("error", () => undefined);
  await file.close();
  const pid = child.pid;
  if (typeof pid !== "number") throw new Error("Shell process did not provide a PID.");
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const startedAt = Date.now();
  const job: ShellJob = {
    id, kind: "shell", ownerSessionId: options.ownerSessionId, rootSessionId: options.rootSessionId,
    startedAt, summary: summaryOf(options.command), command: options.command, workdir: options.cwd,
    pid, outputPath, deadlineAt: startedAt + timeoutSeconds * 1000, state: "running",
  };
  const terminator = createGracefulTerminator(child, { killTree: true, forceKillAfterMs: DEFAULT_FORCE_KILL_AFTER_MS });
  const unregister = process.platform === "win32" ? () => undefined : registerProcessGroup(pid);
  let timedOut = false;
  let stopped = false;
  let timeoutHandle: NodeJS.Timeout | undefined;
  let finishPromise: Promise<void> | undefined;
  const finish = () => finishPromise ??= (async () => {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    unregister();
    const code = exitCode(child);
    const { content, hint } = await readOutput(outputPath);
    finishJob(id, timedOut ? "timed_out" : code === 0 ? "completed" : "failed",
      shellResult(job, timedOut ? "timed_out" : code === 0 ? "completed" : "failed", code, content, hint, timeoutSeconds));
    terminator.cleanup();
  })();
  startJob(job, { stop: async (reason: StopReason) => {
    stopped = true;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    terminator.terminate();
    if (reason === "session_closed") {
      child.unref();
      // Keep the terminator's force-kill escalation alive after the job table is released.
      void waitForGroupExit(pid, true).finally(() => { unregister(); terminator.cleanup(); });
      // Shutdown must not wait on a process or scan a potentially large log.
      return shellResult(job, "cancelled");
    }
    await waitForGroupExit(pid);
    unregister();
    terminator.cleanup();
    const { content, hint } = await readOutput(outputPath);
    return shellResult(job, "cancelled", undefined, content, hint);
  } } satisfies JobControl);
  let leaderEndHandled = false;
  const handleLeaderEnd = () => {
    if (stopped || leaderEndHandled) return;
    leaderEndHandled = true;
    if (timedOut) void waitForGroupExit(pid).then(finish);
    else { unregister(); void finish(); }
  };
  child.once("exit", handleLeaderEnd);
  child.once("close", handleLeaderEnd);
  timeoutHandle = setTimeout(() => {
    if (job.state !== "running") return;
    timedOut = true;
    terminator.terminate();
  }, timeoutSeconds * 1000);
  timeoutHandle.unref();
  // A finite session may be waiting on a promise alone. Keep the managed child
  // referenced so the process can deliver its receipt before Node exits.
  if (child.exitCode !== null || child.signalCode !== null) handleLeaderEnd();
  return {
    content: `Started background job ${id}. Output: ${outputPath}\nIts result arrives in a <shell_result> message, even after you end your turn. Meanwhile, continue with work that does not depend on it, or end your turn; do not poll, sleep, or rerun it.`,
    details: { job: { id, kind: "shell" as const, summary: job.summary, outputPath } },
  };
}

export async function startDetachedShell(options: DetachedShellOptions) {
  const id = newJobId();
  const outputPath = await prepareLog(options.ownerSessionId, id);
  const file = await open(outputPath, "ax", 0o600);
  let child: ChildProcess;
  try { child = (options.spawnCommand ?? spawnShellCommand)(options.command, options.cwd, spawnOptions(options, file.fd, true)); }
  catch (error) { await file.close(); throw error; }
  child.on("error", () => undefined);
  await file.close();
  if (typeof child.pid !== "number") throw new Error("Detached process did not provide a PID.");
  const pid = child.pid;
  let observationTimer: NodeJS.Timeout | undefined;
  const exit = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.unref();
  await Promise.race([exit, new Promise<void>((resolve) => { observationTimer = setTimeout(resolve, 1000); })]);
  if (observationTimer) clearTimeout(observationTimer);
  if (child.exitCode !== null || child.signalCode !== null) {
    const { content, hint } = await readOutput(outputPath);
    return { content: `The process exited within 1 second with code ${exitCode(child)} and is not running.\nOutput:\n${content}${hint ? `\n${hint}` : ""}`, details: undefined };
  }
  const processRecord: DetachedProcess = {
    id, ownerSessionId: options.ownerSessionId, rootSessionId: options.rootSessionId,
    command: options.command, workdir: options.cwd, pid, outputPath, startedAt: Date.now(),
  };
  jobTable.addDetached(processRecord);
  child.once("exit", () => jobTable.removeDetached(id));
  return {
    content: `Started detached process ${id} (PID ${pid}). Output: ${outputPath}\nIt has no time limit, sends no result, and keeps running after this session ends. Cancel it with jobs when you no longer need it.`,
    details: { job: { id, kind: "detached" as const, summary: summaryOf(options.command), outputPath, pid: child.pid } },
  };
}

export async function stopDetached(id: string): Promise<void> {
  const detached = jobTable.getDetached(id);
  if (!detached) return;
  if (process.platform === "win32") {
    runTaskkill(["/T", "/PID", String(detached.pid)]);
    const escalation = setTimeout(() => {
      runTaskkill(["/F", "/T", "/PID", String(detached.pid)]);
    }, DEFAULT_FORCE_KILL_AFTER_MS);
    await waitForGroupExit(detached.pid);
    clearTimeout(escalation);
  } else {
    try { process.kill(-detached.pid, "SIGTERM"); } catch { /* The group may have exited. */ }
    const escalation = setTimeout(() => {
      try { process.kill(-detached.pid, "SIGKILL"); } catch { /* The group may have exited. */ }
    }, DEFAULT_FORCE_KILL_AFTER_MS);
    await waitForGroupExit(detached.pid);
    clearTimeout(escalation);
  }
  jobTable.removeDetached(id);
}

export async function cleanJobLogsOnce(): Promise<void> {
  if (logsCleaned) return;
  logsCleaned = true;
  const root = logRoot();
  let sessions;
  try { sessions = await readdir(root, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const cutoff = Date.now() - LOG_RETENTION_MS;
  for (const session of sessions) {
    if (!session.isDirectory()) continue;
    const directory = join(root, session.name);
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
      const path = join(directory, entry.name);
      try { const info = await stat(path); if (info.isFile() && info.mtimeMs < cutoff) await rm(path); }
      catch { /* Concurrent process cleanup is harmless. */ }
    }
    try { await rmdir(directory); } catch { /* Keep directories that still contain logs. */ }
  }
}
