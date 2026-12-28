import { once } from "node:events";
import { lstat, open, mkdir, readdir, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { DEFAULT_MAX_BYTES, truncateTail } from "@earendil-works/pi-coding-agent";
import { resolveSignalExitCode, spawnShellCommand } from "../bash-operations.js";
import { BACKGROUND_TIMEOUT_SECONDS } from "../timeout.js";
import { escapeJobXmlText } from "../xml.js";
import { finishJobAfter, isQuitIntent, startJob, type JobCleanup } from "./control.js";
import { newJobId } from "./ids.js";
import { jobRegistry, type JobOutcome, type ShellJob } from "./registry.js";
import { registerProcessGroup } from "./guardian.js";
import { readSuffix } from "./log-tail.js";
import { releaseWhenGone, terminateGroup } from "./termination.js";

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
  signal?: AbortSignal;
}

export interface DetachedShellOptions extends Omit<ShellJobOptions, "timeoutSeconds"> {}

const logRoot = () => join(tmpdir(), "pi-base-jobs");

// Both path components may predate this process. Never follow a link or trust a shared writable directory.
async function safeLogDirectory(path: string): Promise<boolean> {
  const info = await lstat(path);
  return info.isDirectory() && (!process.geteuid || (info.uid === process.geteuid() && (info.mode & 0o022) === 0));
}

async function prepareLog(ownerSessionId: string, id: string): Promise<string> {
  if (!ownerSessionId || ownerSessionId === "." || ownerSessionId === ".." || /[/\\]/.test(ownerSessionId)) {
    throw new Error("Invalid shell job owner session ID.");
  }
  const root = logRoot();
  const directory = join(root, ownerSessionId);
  for (const path of [root, directory]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!await safeLogDirectory(path)) throw new Error(`Unsafe job log directory: ${path}`);
  }
  return join(directory, `${id}.log`);
}

function readOutput(path: string): string {
  try {
    const { text, partial } = readSuffix(path, DEFAULT_MAX_BYTES + 8);
    const { content, truncated, totalLines, outputLines } = truncateTail(text);
    if (!partial && !truncated) return content;
    const range = partial ? "the end of the output" : `lines ${totalLines - outputLines + 1}-${totalLines} of ${totalLines}`;
    return `${content}\n[Showing ${range}. Full output: ${path}]`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `[Output unavailable: ${reason}. Log: ${path}]`;
  }
}

function summaryOf(command: string): string {
  return command.split(/\r?\n/, 1)[0] ?? "";
}

function shellResult(job: ShellJob, state: JobOutcome, code?: number, error?: string, cleanup?: JobCleanup): string {
  const attributes = [`job_id="${job.id}"`, `state="${state}"`, ...(code !== undefined && state !== "unknown" ? [`exit_code="${code}"`] : [])];
  const lines = [`<shell_result ${attributes.join(" ")}>`, `<command>${escapeJobXmlText(job.command)}</command>`,
    `<output>\n${escapeJobXmlText(readOutput(job.outputPath))}\n</output>`];
  const intent = job.ending?.intent;
  if (intent?.kind === "timed_out") lines.push(`Reached timeout_seconds (${(job.deadlineAt - job.startedAt) / 1000}).`);
  if (error) lines.push(`<error>${escapeJobXmlText(error)}</error>`);
  else {
    if (cleanup === "deferred_on_quit") lines.push("Shutdown requested on exit; process termination not yet confirmed.");
    else if (cleanup === "confirmed" || state === "timed_out" || state === "cancelled") lines.push("Process group shutdown confirmed.");
    lines.push(`Log: ${escapeJobXmlText(job.outputPath)}`);
  }
  return [...lines, "</shell_result>"].join("\n");
}

function exitCode(child: ChildProcess): number {
  return child.exitCode ?? resolveSignalExitCode(child.signalCode);
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

interface Launch {
  id: string;
  child: ChildProcess;
  pid: number;
  outputPath: string;
  startedAt: number;
  unregister(): void;
}

async function observe(child: ChildProcess, signal: AbortSignal): Promise<void> {
  if (exited(child)) return;
  const done = new AbortController();
  const timer = setTimeout(() => done.abort(), 1000);
  try { await once(child, "exit", { signal: AbortSignal.any([signal, done.signal]) }); }
  catch (error) { if (!done.signal.aborted) throw error; }
  finally { clearTimeout(timer); }
}

/** Keep ownership of startup resources until the synchronous registry handoff. */
async function launch<T>(options: ShellJobOptions, detached: boolean, register: (launch: Launch) => T): Promise<T> {
  const id = newJobId();
  const opening = jobRegistry.reserve(options.ownerSessionId, options.rootSessionId, undefined, "shell");
  const signal = options.signal ? AbortSignal.any([opening.signal, options.signal]) : opening.signal;
  let child: ChildProcess | undefined;
  let unregister: () => void = () => {};
  let outputPath: string | undefined;
  try {
    signal.throwIfAborted();
    const path = await prepareLog(options.ownerSessionId, id);
    const file = await open(path, "ax", 0o600);
    outputPath = path;
    let startedAt: number;
    try {
      signal.throwIfAborted();
      child = (options.spawnCommand ?? spawnShellCommand)(options.command, options.cwd, {
        shellPath: options.shellPath, env: options.env, detached: detached || process.platform !== "win32", output: file.fd,
      });
      await once(child, "spawn"); // rejects with the original OS error, including ENOENT
      startedAt = Date.now();
      if (!child.pid) throw new Error("Shell process did not provide a PID.");
      if (!detached) unregister = registerProcessGroup(child.pid);
    } finally { await file.close(); }
    signal.throwIfAborted();
    if (detached) await observe(child, signal);
    signal.throwIfAborted();
    const launch = { id, child, pid: child.pid, outputPath, startedAt, unregister };
    return jobRegistry.batch(() => {
      opening.release();
      return register(launch);
    });
  } catch (error) {
    if (child?.pid) {
      const pid = child.pid;
      child.unref();
      try { await terminateGroup(pid); }
      catch (failure) {
        releaseWhenGone(pid, unregister);
        throw new Error(`${error}; could not confirm cleanup of ${id}, PID ${pid}, log ${outputPath}: ${failure}`);
      }
    }
    unregister();
    if (outputPath) await rm(outputPath, { force: true }).catch(() => undefined);
    throw error;
  } finally { opening.release(); }
}

async function stopManaged({ child, pid, unregister }: Launch, quitting: boolean): Promise<void> {
  if (quitting) child.unref();
  try { await terminateGroup(pid, quitting); unregister(); }
  catch (error) {
    child.unref();
    releaseWhenGone(pid, unregister);
    throw error;
  }
}

export function startBackgroundShell(options: ShellJobOptions) {
  return launch(options, false, (processInfo) => {
    const { id, child, pid, outputPath, startedAt, unregister } = processInfo;
    const timeoutSeconds = options.timeoutSeconds ?? BACKGROUND_TIMEOUT_SECONDS;
    const job: ShellJob = {
      id, kind: "shell", ownerSessionId: options.ownerSessionId, rootSessionId: options.rootSessionId,
      startedAt, summary: summaryOf(options.command), command: options.command, workdir: options.cwd,
      pid, outputPath, deadlineAt: startedAt + timeoutSeconds * 1000, state: "running",
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", checkExit);
      child.off("close", checkExit);
    };
    const checkExit = () => {
      if (job.state !== "running" || !exited(child)) return;
      const code = exitCode(child);
      const outcome = code === 0 ? "completed" : "failed";
      finishJobAfter(id, outcome, async () => {
        cleanup();
        unregister();
        return { block: shellResult(job, outcome, code), cleanup: "not_required" };
      });
    };
    const timer = setTimeout(() => {
      checkExit();
      finishJobAfter(id, "timed_out", async () => {
        cleanup();
        await stopManaged(processInfo, false);
        return {
          block: shellResult(job, "timed_out", exited(child) ? exitCode(child) : undefined, undefined, "confirmed"),
          cleanup: "confirmed",
        };
      });
    }, timeoutSeconds * 1000).unref();
    child.once("exit", checkExit);
    child.once("close", checkExit);
    try {
      startJob(job, {
        checkExit,
        cleanupFailureBlock: (error, state) => shellResult(job, state, exited(child) ? exitCode(child) : undefined, error),
        async stop(reason, cause) {
          cleanup();
          const stopIntent = job.ending?.intent ?? { kind: "cancel", by: reason, cause };
          // Only POSIX has a process-group guardian to complete cleanup after process exit.
          const deferOnQuit = isQuitIntent(stopIntent) && process.platform !== "win32";
          const stopping = stopManaged(processInfo, deferOnQuit);
          if (deferOnQuit) void stopping.catch(() => undefined); // guardian retains the group on failure
          else await stopping;
          const resultCleanup: JobCleanup = deferOnQuit ? "deferred_on_quit" : "confirmed";
          return {
            block: shellResult(job, "cancelled", exited(child) ? exitCode(child) : undefined, undefined, resultCleanup),
            cleanup: resultCleanup,
          };
        },
      });
    } catch (error) { cleanup(); throw error; }
    checkExit();
    return {
      content: `Started background shell job ${id}. Output: ${outputPath}\nExpect <shell_result> asynchronously on completion, failure, or timeout.`,
      details: { job: { id, kind: "shell" as const, summary: job.summary, outputPath } },
    };
  });
}

const detachedWatches = new Map<string, () => void>();

function clearDetachedWatch(id: string): void {
  detachedWatches.get(id)?.();
  detachedWatches.delete(id);
}

function watchDetached(child: ChildProcess, id: string): void {
  child.unref();
  child.once("exit", () => {
    const record = jobRegistry.getDetached(id);
    if (!record) return;
    const remove = () => {
      detachedWatches.delete(id);
      jobRegistry.removeDetached(id);
    };
    const verify = () => {
      clearDetachedWatch(id);
      detachedWatches.set(id, releaseWhenGone(record.pid, remove));
    };
    if (record.stopping) void record.stopping.catch(verify);
    else if (record.cleanupError) verify();
    else remove();
  });
}

export function startDetachedShell(options: DetachedShellOptions) {
  const owners = jobRegistry.ownership(options.ownerSessionId);
  return launch(options, true, ({ id, child, pid, outputPath, startedAt }) => {
    if (exited(child)) {
      const code = exitCode(child);
      return { content: `The process exited within 1 second with code ${code} and is not running.\nOutput:\n${readOutput(outputPath)}`,
        details: undefined, isError: code !== 0 };
    }
    jobRegistry.addDetached({
      id, ownerSessionId: options.ownerSessionId, rootSessionId: options.rootSessionId,
      command: options.command, workdir: options.cwd, pid, outputPath, startedAt,
    }, owners);
    watchDetached(child, id);
    return {
      content: `Started detached process ${id} (PID ${pid}). Output: ${outputPath}\nIt runs independently of this session, has no time limit and sends no completion result. Readiness was not checked.`,
      details: { job: { id, kind: "detached" as const, summary: summaryOf(options.command), outputPath, pid } },
    };
  });
}

export function stopDetached(id: string): Promise<void> {
  const record = jobRegistry.getDetached(id);
  if (!record) return Promise.resolve();
  if (record.stopping) return record.stopping;
  delete record.cleanupError;
  record.stopping = Promise.resolve().then(() => terminateGroup(record.pid)).then(() => {
    clearDetachedWatch(id);
    jobRegistry.removeDetached(id);
  }, error => {
    delete record.stopping;
    record.cleanupError = `Could not confirm shutdown of ${id} (PID ${record.pid}). It may still be running. Log: ${record.outputPath}. ${error}`;
    jobRegistry.changed();
    throw new Error(record.cleanupError);
  });
  jobRegistry.changed();
  return record.stopping;
}

export async function cleanJobLogsOnce(): Promise<void> {
  if (logsCleaned) return;
  logsCleaned = true;
  const root = logRoot();
  let sessions;
  try {
    if (!await safeLogDirectory(root)) return;
    sessions = await readdir(root, { withFileTypes: true });
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const cutoff = Date.now() - LOG_RETENTION_MS;
  for (const session of sessions) {
    if (!session.isDirectory()) continue;
    const directory = join(root, session.name);
    if (!await safeLogDirectory(directory).catch(() => false)) continue;
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
      const id = entry.name.slice(0, -4);
      if (jobRegistry.get(id) || jobRegistry.getDetached(id)) continue;
      const path = join(directory, entry.name);
      try { const info = await lstat(path); if (info.isFile() && info.mtimeMs < cutoff) await rm(path); }
      catch { /* Concurrent process cleanup is harmless. */ }
    }
    try { await rmdir(directory); } catch { /* Keep directories that still contain logs. */ }
  }
}
