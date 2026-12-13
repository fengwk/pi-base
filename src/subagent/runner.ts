import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { finishJob, finishJobAfter, hasUnfinishedJobs, startJob, stopOwnedJobs, type EndIntent, type StopOutcome } from "../jobs/control.js";
import { continueWithJobResults, hasPendingJobWake, setPendingInput, wakeSession } from "../jobs/delivery.js";
import { newJobId, sessionRef } from "../jobs/ids.js";
import { shortJobLabel } from "../jobs/records.js";
import { jobRegistry, type Reservation, type StopReason, type SubagentJob } from "../jobs/registry.js";
import { formatRunResult } from "./receipt.js";
import { readRootSessionId } from "./depth.js";
import { monitor } from "./monitor.js";
import type { SubagentViewSource } from "./session-view.js";
import { SteerQueue, type Append } from "./steer.js";

export { PI_BASE_MODULE_INSTANCE_MARKER } from "./constants.js";
export { createRealSubagentFactory, PI_BASE_MODULE_INSTANCE_TOKEN, type RealSubagentFactoryOptions } from "./adapter.js";
export { formatRunResult };
export { collectFromMessages } from "./monitor.js";
export { getPersistedSubagentView, subagentSessionDir, validSessionId, type PersistedSubagentViewResult,
  type SubagentViewSource, type SubagentViewModel, type SubagentViewMessage, type SubagentAssistantMessage,
  type SubagentActiveTool, type SubagentCompletedTool } from "./session-view.js";

export interface RunResult {
  sessionId: string;
  block?: string;
  state: "completed" | "error" | "cancelled";
  report?: string;
  partialReport?: string;
  error?: string;
}

export interface SubagentSession {
  sessionId: string;
  agentType?: string;
  prompt(text: string, onEntered: () => void, canEnter?: () => boolean): Promise<void>;
  setStep?(decide: (append: Append) => "continue" | "end" | undefined, fail: (error: unknown) => void): void;
  reenter?(canEnter: () => boolean, commit: (append: Append) => boolean): Promise<void>;
  switchAgent?(agentType: string): Promise<() => Promise<void>>;
  pending?(): boolean;
  hasUnreadResults?(): boolean;
  collect(): { report?: string; toolCount: number };
  subscribe?(listener: (event: unknown) => void): () => void;
  view?: SubagentViewSource;
  abort(): void | Promise<void>;
  dispose(): void | Promise<void>;
}
interface Open { ctx: ExtensionContext; childDepth: number; signal?: AbortSignal }
export interface SubagentSessionFactory {
  spawn(params: Open & { agentType: string }): Promise<SubagentSession>;
  resume(params: Open & { sessionId: string; agentType?: string; validateAgent?: (type: string) => void }): Promise<SubagentSession>;
}
export interface SubagentProgressUpdate {
  kind: "status" | "tool" | "assistant";
  text: string;
  turns?: number;
  toolCalls?: number;
}
export interface RunSubagentArgs {
  agentType?: string;
  onStarted?: (job: SubagentJob) => void;
  validateAgent?: (type: string) => void;
  prompt: string;
  title?: string;
  sessionId?: string;
  childDepth: number;
  idleTimeoutMs?: number;
  maxTurns?: number;
  signal?: AbortSignal;
  onRegistered?: (sessionId: string) => void;
  onProgress?: (update: SubagentProgressUpdate) => void;
}

const views = new Map<string, SubagentViewSource>();
export function getLiveSubagentView(sessionId: string) { return views.get(sessionId); }
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);
function cancelled(sessionId = ""): RunResult {
  return { sessionId, state: "cancelled", error: sessionId
    ? `Task cancelled for session ${sessionRef(sessionId)}.`
    : "Task cancelled before the subagent started." };
}

export function waitForOpen<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(Error("Operation aborted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Reserve synchronously. Cancellation frees capacity but not the right to reopen a late factory's file. */
export async function runSubagent(ctx: ExtensionContext, args: RunSubagentArgs, factory: SubagentSessionFactory): Promise<RunResult> {
  if (args.signal?.aborted) return cancelled(args.sessionId);
  const owner = ctx.sessionManager.getSessionId();
  let reservation: Reservation | undefined;
  let opening: Promise<SubagentSession> | undefined;
  let signal = args.signal;
  try {
    reservation = jobRegistry.reserve(owner, readRootSessionId(ctx) || owner, args.sessionId);
    signal = signal ? AbortSignal.any([signal, reservation.signal]) : reservation.signal;
    const common = { ctx, signal, childDepth: args.childDepth };
    opening = args.sessionId
      ? factory.resume({ ...common, sessionId: args.sessionId, agentType: args.agentType, validateAgent: args.validateAgent })
      : factory.spawn({ ...common, agentType: args.agentType! });
    const handle = await waitForOpen(opening, signal);
    signal.throwIfAborted();
    reservation.bind(handle.sessionId);
    return execute(handle, args, reservation, signal);
  } catch (error) {
    if (opening) {
      const late = opening.then(handle => handle.dispose(), () => undefined);
      if (args.sessionId) jobRegistry.releaseAfter(args.sessionId, late);
      else void late.catch(() => undefined);
    }
    reservation?.release();
    return signal?.aborted ? cancelled(args.sessionId) : { sessionId: args.sessionId ?? "", state: "error", error: describe(error) };
  }
}

async function reenter(handle: SubagentSession, job: SubagentJob, queue: SteerQueue) {
  const head = queue.peek();
  if (!head) return;
  const role = head.agentType ?? job.agentType;
  const eligible = () => job.state === "running" && queue.peek() === head;
  const before = queue.delivered.length;
  let rollback: (() => Promise<void>) | undefined;
  if (role !== job.agentType) {
    try {
      if (!handle.switchAgent) throw Error("Agent switching unavailable.");
      rollback = await handle.switchAgent(role);
    } catch (error) {
      const message = `The subagent could not switch to "${role}". ${describe(error)}`;
      head.finish({ delivered: false, reason: "failed", error: message });
      throw Error(message);
    }
  }
  try {
    if (!eligible()) return;
    if (!handle.reenter) throw Error("Child session cannot restart a Run.");
    await handle.reenter(eligible, append => queue.commit(append, role, head));
  } finally {
    if (queue.delivered.length === before) await rollback?.();
  }
  if (eligible()) throw Error("Child Run returned without committing its pending input.");
}

async function execute(handle: SubagentSession, args: RunSubagentArgs, reservation: Reservation, signal: AbortSignal): Promise<RunResult> {
  const { sessionId } = handle;
  const type = handle.agentType ?? args.agentType;
  const job: SubagentJob | undefined = args.onStarted && {
    id: newJobId(), kind: "subagent", ownerSessionId: reservation.ownerSessionId, rootSessionId: reservation.rootSessionId,
    sessionId, agentType: type!, state: "running", turns: 0, toolCount: 0, startedAt: Date.now(),
    summary: shortJobLabel(args.title ?? "") || args.prompt.split(/\r?\n/, 1)[0],
  };
  let started = false;
  let queue: SteerQueue | undefined;
  let timeout: string | undefined;
  let failure: string | undefined;
  let aborting: Promise<void> | undefined;
  let exited!: () => void;
  const execution = new Promise<void>(resolve => { exited = resolve; });
  const running = () => failure === undefined && !timeout && !aborting && (started && job ? job.state === "running" : !signal.aborted);
  const pending = () => !!queue?.peek() || !running();
  const hasResults = () => hasPendingJobWake(sessionId) || handle.hasUnreadResults?.();
  const offPending = setPendingInput(sessionId, pending);
  const activity = monitor(handle, args, job, message => {
    if (!running()) return;
    timeout = message;
    if (started && job) finishJobAfter(job.id, "timed_out", stop);
    else cancelLocal();
  });
  if (handle.view) views.set(sessionId, handle.view);
  function result(value: RunResult): RunResult {
    if (value.state !== "completed" && activity.partial) value.partialReport = activity.partial;
    value.block = formatRunResult(value, args.prompt, job, queue?.delivered);
    return value;
  }
  let abortError: Error | undefined;
  let abortPromise: Promise<void> | undefined;
  function abort(): Promise<void> {
    if (abortPromise) return abortPromise;
    const failed = (error: unknown) => { abortError = Error(describe(error)); };
    try { abortPromise = Promise.resolve(handle.abort()).catch(failed); }
    catch (error) { failed(error); abortPromise = Promise.resolve(); }
    return abortPromise;
  }
  function closeSteers(intent?: EndIntent): void {
    const rejection = !intent || intent.kind !== "cancel" ? "failed" : intent.by === "user" ? "stopped" : "cancelled";
    queue?.close(rejection);
  }
  function cancelLocal() {
    if (aborting || (started && job)) return;
    const stopping = stopOwnedJobs(sessionId, "owner_stopped");
    void abort();
    aborting = stopping.finally(abort).then(() => undefined);
    void aborting.catch(() => undefined);
    wakeSession(sessionId);
    jobRegistry.changed();
  }
  signal.addEventListener("abort", cancelLocal, { once: true });

  // The control layer invokes this only after descendants have stopped. Never await job.ending here.
  async function stop(reason?: StopReason): Promise<StopOutcome> {
    queue?.close(!reason ? "failed" : reason === "user" ? "stopped" : "cancelled");
    const cleanup = Promise.all([execution, abort()]).then(() => handle.dispose());
    jobRegistry.releaseAfter(sessionId, cleanup);
    await cleanup;
    if (abortError) throw abortError;
    return {
      block: result(reason ? { sessionId, state: "cancelled" } : { sessionId, state: "error", error: timeout ?? failure }).block!,
      cleanup: "confirmed",
    };
  }
  function fail(error: unknown) {
    if (!running()) return;
    failure = describe(error);
    if (started && job) finishJobAfter(job.id, "failed", stop);
  }
  function entered() {
    if (started || !running()) return;
    if (type) args.validateAgent?.(type);
    else if (job) throw Error("Missing child agent type.");
    if (job) {
      queue = new SteerQueue(job, activity.restart);
      jobRegistry.batch(() => {
        startJob(job, {
          abort(intent) {
            closeSteers(intent);
            void abort();
          },
          stop,
          // The stop may fail after the child already produced useful evidence.
          cleanupFailureBlock: error => formatRunResult({
            sessionId, state: "error", partialReport: activity.partial,
            error: [failure ?? timeout, error].filter(Boolean).join("\n"),
          }, args.prompt, { ...job, outcome: "failed" }, queue?.delivered),
        }, reservation);
        started = true;
      });
      args.onStarted!(job);
    }
    try { args.onRegistered?.(sessionId); } catch { /* Best effort. */ }
  }
  function appendReminder(append: Append) {
    const reminder = activity.reminder();
    if (!reminder) return;
    try { append("pi-base-turn-budget", reminder.content); } catch { /* Advisory only. */ }
    activity.progress({ kind: "status", text: reminder.text });
    return "continue" as const;
  }
  handle.setStep?.(append => {
    if (!running()) return "end";
    if (activity.terminal) return undefined; // Let Pi finish native retries.
    if (job && queue) {
      if (queue.commit(append, job.agentType)) return "continue";
      if (queue.peek()) return "end";
    }
    return appendReminder(append);
  }, fail);

  function waitForWork(): Promise<void> {
    return new Promise<void>(resolve => {
      const check = () => {
        if (!pending() && !hasResults() && (hasUnfinishedJobs(sessionId) || handle.pending?.())) return;
        off();
        unsubscribe?.();
        resolve();
      };
      const off = jobRegistry.onChange(check);
      const unsubscribe = handle.subscribe?.(check);
      jobRegistry.setWaiting(sessionId, true);
      check();
    }).finally(() => jobRegistry.setWaiting(sessionId, false));
  }
  function close(value: RunResult) {
    const finished = result(value);
    queue?.close("failed");
    const disposal = Promise.resolve().then(() => handle.dispose());
    jobRegistry.releaseAfter(sessionId, disposal);
    if (job && started) finishJob(job.id, "completed", finished.block!);
    reservation.release();
    return disposal.then(() => finished, error => result({ sessionId, state: "error", error: describe(error) }));
  }
  try {
    activity.progress({ kind: "status", text: `started ${type} session ${sessionId}` });
    await handle.prompt(args.prompt, entered, running);
    if (running() && job && !started) throw Error("Subagent prompt did not enter the conversation.");
    while (running()) {
      if (activity.terminal) throw Error(activity.terminal.error);
      if (queue?.next() && job) {
        const before = queue.delivered.length;
        await reenter(handle, job, queue);
        // A withdrawn placeholder can leave an aborted assistant snapshot, not a failed task.
        if (before === queue.delivered.length && running()) activity.withdrawn();
        continue;
      }
      if (handle.hasUnreadResults?.() && handle.reenter) {
        // The original role still owes a response. Startup also drains any new receipts once.
        await handle.reenter(running, append => { appendReminder(append); return true; });
        continue;
      }
      if (hasPendingJobWake(sessionId)) {
        if (!await continueWithJobResults(sessionId) && hasPendingJobWake(sessionId) && !pending()) throw Error("Cannot continue with pending job results.");
        continue;
      }
      if (hasUnfinishedJobs(sessionId) || handle.pending?.()) {
        await waitForWork();
        continue;
      }
      if (activity.needsResponse) throw Error("Subagent Run ended with an unfinished tool step.");
      const { report, toolCount } = handle.collect();
      if (job) job.toolCount = Math.max(job.toolCount, toolCount);
      // No callbacks or yields between this last check and publishing the receipt.
      if (pending() || hasUnfinishedJobs(sessionId) || hasResults() || handle.pending?.()) continue;
      const done = close({ sessionId, state: "completed", report });
      activity.progress({ kind: "status", text: "completed" });
      return done;
    }
  } catch (error) {
    fail(error);
  } finally {
    exited();
    views.delete(sessionId);
    offPending();
    activity.dispose();
    signal.removeEventListener("abort", cancelLocal);
  }
  if (started && job) {
    const end = await job.ending!.done;
    if (end.error) failure = end.error;
    return result(end.outcome === "cancelled" ? cancelled(sessionId) : { sessionId, state: "error", error: failure ?? timeout });
  }
  try {
    if (!aborting && hasUnfinishedJobs(sessionId)) await stopOwnedJobs(sessionId, "owner_stopped");
    await aborting;
    if (abortError) throw abortError;
  } catch (error) { failure = describe(error); }
  const value = signal.aborted ? cancelled(sessionId) : {
    sessionId, state: !timeout && activity.terminal?.aborted ? "cancelled" as const : "error" as const, error: timeout ?? failure,
  };
  return close(value);
}
