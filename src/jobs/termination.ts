import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_FORCE_KILL_AFTER_MS } from "../process-termination.js";

const WATCH_INITIAL_DELAY_MS = 1000;
const WATCH_MAX_DELAY_MS = 30_000;

const isWindows = () => process.platform === "win32";

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(isWindows() ? pid : -pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function scanLinuxProcGroup(
  pid: number,
  signal?: AbortSignal,
): Promise<"alive" | "zombies_only" | "zombies_with_vanished" | "unverified"> {
  let entries: string[];
  try { entries = await fs.readdir("/proc"); }
  catch { return "unverified"; }
  let found = false;
  let vanished = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    signal?.throwIfAborted();
    let line: string;
    try { line = await fs.readFile(`/proc/${entry}/stat`, "utf8"); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") {
        vanished = true;
        continue;
      }
      return "unverified";
    }
    const end = line.lastIndexOf(")");
    const fields = line.slice(end + 2).split(" ");
    if (end < 0 || !fields[2]) return "unverified";
    if (Number(fields[2]) !== pid) continue;
    found = true;
    if (fields[0] !== "Z" && fields[0] !== "X") return "alive";
  }
  if (!found) return "unverified";
  return vanished ? "zombies_with_vanished" : "zombies_only";
}

/** A positive group probe can be discounted only if we actually found just zombies. */
async function groupAlive(pid: number, signal?: AbortSignal): Promise<boolean> {
  if (!signalGroup(pid, 0)) return false;
  if (process.platform !== "linux") return true;
  const first = await scanLinuxProcGroup(pid, signal);
  if (first === "alive") return true;
  if (first === "zombies_only") return false;
  if (first === "zombies_with_vanished") {
    if (!signalGroup(pid, 0)) return false;
    const recheck = await scanLinuxProcGroup(pid, signal);
    if (recheck === "zombies_only" || recheck === "zombies_with_vanished") return false;
    return signalGroup(pid, 0);
  }
  return signalGroup(pid, 0);
}

interface WatchEntry {
  release: () => void;
}

interface PassiveWatch {
  entries: Set<WatchEntry>;
  delayMs: number;
  timer?: NodeJS.Timeout;
  checking: boolean;
  disposed: boolean;
}

const passiveWatches = new Map<number, PassiveWatch>();

/** After unconfirmed cleanup, retain only a passive, backed-off watch; never another kill loop. */
export function releaseWhenGone(pid: number, release: () => void): () => void {
  const entry: WatchEntry = { release };
  let watch = passiveWatches.get(pid);
  if (!watch) {
    watch = { entries: new Set([entry]), delayMs: WATCH_INITIAL_DELAY_MS, checking: false, disposed: false };
    passiveWatches.set(pid, watch);
    const activeWatch = watch;
    const check = async () => {
      if (activeWatch.disposed || activeWatch.checking) return;
      activeWatch.timer = undefined;
      activeWatch.checking = true;
      let alive = true;
      try {
        alive = await groupAlive(pid).catch(() => true);
      } finally {
        activeWatch.checking = false;
      }
      if (activeWatch.disposed) return;
      if (!alive) {
        activeWatch.disposed = true;
        if (passiveWatches.get(pid) === activeWatch) passiveWatches.delete(pid);
        const callbacks = new Set([...activeWatch.entries].map((item) => item.release));
        activeWatch.entries.clear();
        for (const callback of callbacks) {
          try { callback(); } catch { /* One observer failure must not block others. */ }
        }
        return;
      }
      const wait = activeWatch.delayMs;
      activeWatch.delayMs = Math.min(wait * 2, WATCH_MAX_DELAY_MS);
      activeWatch.timer = setTimeout(() => { void check(); }, wait);
      activeWatch.timer.unref?.();
    };
    void check();
  } else {
    watch.entries.add(entry);
  }

  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    if (!watch || watch.disposed) return;
    watch.entries.delete(entry);
    if (watch.entries.size === 0) {
      watch.disposed = true;
      if (watch.timer) {
        clearTimeout(watch.timer);
        watch.timer = undefined;
      }
      if (passiveWatches.get(pid) === watch) passiveWatches.delete(pid);
    }
  };
}

async function taskkill(pid: number, force: boolean, signal: AbortSignal): Promise<void> {
  const args = [...(force ? ["/F"] : []), "/T", "/PID", String(pid)];
  const killer = spawn("taskkill", args, { signal, windowsHide: true, stdio: "ignore" });
  killer.unref();
  const [code, exitSignal] = await once(killer, "exit", { signal });
  if (code !== 0) throw new Error(`taskkill failed for PID ${pid} (exit ${code ?? exitSignal ?? "unknown"}).`);
}

/** TERM, escalation and proof of exit share a single deadline, independent of leader events. */
export async function terminateGroup(pid: number, quitting = false): Promise<void> {
  const win = isWindows();
  const controller = new AbortController();
  const { signal } = controller;
  let deadline: NodeJS.Timeout | undefined;
  let escalation: NodeJS.Timeout | undefined;
  let forced: Promise<void> | undefined;
  let treeStopped = !win;
  let taskError: unknown;
  const request = async (force: boolean) => {
    if (!win) {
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
