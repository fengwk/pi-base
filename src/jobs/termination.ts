import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_FORCE_KILL_AFTER_MS } from "../process-termination.js";

const windows = process.platform === "win32";

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(windows ? pid : -pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** A positive group probe can be discounted only if we actually found just zombies. */
async function groupAlive(pid: number, signal?: AbortSignal): Promise<boolean> {
  if (!signalGroup(pid, 0)) return false;
  if (process.platform !== "linux") return true;
  let found = false;
  const entries = await fs.readdir("/proc").catch(() => []);
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    signal?.throwIfAborted();
    let line: string;
    try { line = await fs.readFile(`/proc/${entry}/stat`, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return true;
    }
    const end = line.lastIndexOf(")");
    const fields = line.slice(end + 2).split(" ");
    if (end < 0 || !fields[2]) return true;
    if (Number(fields[2]) !== pid) continue;
    found = true;
    if (fields[0] !== "Z" && fields[0] !== "X") return true;
  }
  return !found && signalGroup(pid, 0);
}

/** After unconfirmed cleanup, retain only a passive watch, never another kill loop. */
export function releaseWhenGone(pid: number, release: () => void): void {
  const check = async () => {
    if (await groupAlive(pid).catch(() => true)) setTimeout(check, 1000).unref();
    else release();
  };
  void check();
}

async function taskkill(pid: number, force: boolean, signal: AbortSignal): Promise<void> {
  const args = [...(force ? ["/F"] : []), "/T", "/PID", String(pid)];
  const killer = spawn("taskkill", args, { signal, windowsHide: true, stdio: "ignore" });
  killer.unref();
  const [code] = await once(killer, "exit");
  if (code !== 0) throw new Error(`taskkill failed for PID ${pid} (exit ${code}).`);
}

/** TERM, escalation and proof of exit share a single deadline, independent of leader events. */
export async function terminateGroup(pid: number, quitting = false): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  let deadline: NodeJS.Timeout | undefined;
  let escalation: NodeJS.Timeout | undefined;
  let forced: Promise<void> | undefined;
  let treeStopped = !windows;
  let taskError: unknown;
  const request = async (force: boolean) => {
    if (!windows) {
      signalGroup(pid, force ? "SIGKILL" : "SIGTERM");
    } else {
      // A vanished root alone is not evidence that taskkill stopped the tree.
      if (force && !signalGroup(pid, 0)) return;
      try { await taskkill(pid, force, signal); treeStopped = true; }
      catch (error) { taskError = error; }
    }
  };
  try {
    const limit = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(taskError ?? new Error(`Could not confirm exit of process group ${pid} within 5 seconds.`)), 5000);
      escalation = setTimeout(() => {
        forced = request(true);
        void forced.catch(reject);
      }, DEFAULT_FORCE_KILL_AFTER_MS);
      if (quitting) { deadline.unref(); escalation.unref(); }
    });
    const stop = async () => {
      await request(false);
      while (await groupAlive(pid, signal)) await delay(50, undefined, { signal, ref: !quitting });
      if (forced) await forced;
      if (!treeStopped) throw taskError ?? new Error(`Could not confirm tree shutdown for PID ${pid}.`);
    };
    await Promise.race([limit, stop()]);
  } finally {
    clearTimeout(deadline);
    clearTimeout(escalation);
    controller.abort();
  }
}
