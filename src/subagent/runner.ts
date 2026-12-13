import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentSwitchResult, SubagentSwitchRollback } from "../agent-support.js";
import { finishJob, finishJobAfter, startJob, stopOwnedJobs, type EndIntent, type StopOutcome } from "../jobs/control.js";
import { continueWithJobResults, hasPendingJobWake, setPendingInput, wakeSession } from "../jobs/delivery.js";
import { newJobId, sessionRef } from "../jobs/ids.js";
import { shortJobLabel } from "../jobs/records.js";
import { hasUnfinishedJobs, jobRegistry, type Reservation, type StopReason, type SubagentJob } from "../jobs/registry.js";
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
  timedOut?: boolean;
  cleanup?: "confirmed" | "unconfirmed";
  report?: string;
  partialReport?: string;
  error?: string;
}

export interface SubagentSession {
  sessionId: string;
  agentType?: string;
  prompt(text: string, onEntered: () => void, canEnter?: () => boolean): Promise<void>;
  setStep?(decide: (append: Append, info?: { yieldedWait?: boolean }) => "continue" | "end" | undefined, fail: (error: unknown) => void): void;
  reenter?(canEnter: () => boolean, commit: (append: Append) => boolean): Promise<void>;
  switchAgent?(agentType: string): Promise<SubagentSwitchResult | SubagentSwitchRollback>;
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
  let handle: SubagentSession | undefined;
  let handedOff = false;
  let signal = args.signal;
  try {
    reservation = jobRegistry.reserve(owner, readRootSessionId(ctx) || owner, args.sessionId);
    signal = signal ? AbortSignal.any([signal, reservation.signal]) : reservation.signal;
    const common = { ctx, signal, childDepth: args.childDepth };
    opening = args.sessionId
      ? factory.resume({ ...common, sessionId: args.sessionId, agentType: args.agentType, validateAgent: args.validateAgent })
      : factory.spawn({ ...common, agentType: args.agentType! });
    handle = await waitForOpen(opening, signal);
    signal.throwIfAborted();
    reservation.bind(handle.sessionId);
    handedOff = true;
    return await execute(handle, args, reservation, signal);
  } catch (error) {
    if (!handedOff) {
      if (handle) {
        const disposal = Promise.resolve().then(() => handle!.dispose());
        if (args.sessionId) jobRegistry.releaseAfter(args.sessionId, disposal);
        reservation?.release();
        try {
          await disposal;
        } catch (disposeError) {
          const baseError = signal?.aborted ? cancelled(args.sessionId).error! : describe(error);
          return {
            sessionId: args.sessionId ?? "",
            state: "error",
            cleanup: "unconfirmed",
            error: `${baseError}\nStop unconfirmed. ${describe(disposeError)}`,
          };
        }
      } else {
        if (opening) {
          if (signal?.aborted) {
            const late = opening.then(resolved => resolved.dispose(), () => undefined);
            if (args.sessionId) jobRegistry.releaseAfter(args.sessionId, late);
            else void late.catch(() => undefined);
          } else {
            void opening.catch(() => undefined);
          }
        }
        reservation?.release();
      }
    }
    return signal?.aborted ? cancelled(args.sessionId) : { sessionId: args.sessionId ?? "", state: "error", error: describe(error) };
  }
}

async function reenter(handle: SubagentSession, job: SubagentJob, queue: SteerQueue) {
  const head = queue.peek();
  if (!head) return;
  const role = head.agentType ?? job.agentType;
  const eligible = () => job.state === "running" && queue.peek() === head;
  const before = queue.delivered.length;
  let rollback: SubagentSwitchRollback | undefined;
  if (role !== job.agentType) {
    if (!handle.switchAgent) {
      head.finish({ delivered: false, reason: "failed", error: `The subagent could not switch to "${role}". Agent switching unavailable.` });
      return;
    }
    let switched: SubagentSwitchResult | SubagentSwitchRollback;
    try {
      switched = await handle.switchAgent(role);
    } catch (error) {
      const message = `The subagent could not switch to "${role}". ${describe(error)}`;
      head.finish({ delivered: false, reason: "failed", error: message });
      throw Error(message);
    }
    if (typeof switched === "function") {
      rollback = switched;
    } else if (switched.ok) {
      rollback = switched.rollback;
    } else {
      const message = `The subagent could not switch to "${role}". ${switched.error}`;
      head.finish({ delivered: false, reason: "failed", error: message });
      if (switched.rollback === "confirmed") return;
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
    summary: shortJobLabel(args.title ?? "") || shortJobLabel(args.prompt.split(/\r?\n/, 1)[0]) || shortJobLabel(args.prompt),
  };
  let started = false;
  let queue: SteerQueue | undefined;
  let timeout: string | undefined;
  let failure: string | undefined;
  let terminalFailure = false;
  let cancelledLocally = false;
  let aborting: Promise<void> | undefined;
  let exited!: () => void;
  const execution = new Promise<void>(resolve => { exited = resolve; });
  let offPending: (() => void) | undefined;
  let activity: ReturnType<typeof monitor> | undefined;
  let viewInstalled = false;
  let abortListenerAdded = false;
  let lastTurnYieldedWait = false;
  const running = () => failure === undefined && !timeout && !aborting && (started && job ? job.state === "running" : !signal.aborted);
  const pending = () => !!queue?.peek() || !running();
  const hasResults = () => hasPendingJobWake(sessionId) || handle.hasUnreadResults?.();
  function result(value: RunResult): RunResult {
    if (value.state !== "completed" && activity?.partial) value.partialReport = activity.partial;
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
  function cancelLocal(fromSignal = false) {
    if (aborting || (started && job)) return;
    if (fromSignal && !timeout && failure === undefined) cancelledLocally = true;
    const stopping = stopOwnedJobs(sessionId, "owner_stopped");
    void abort();
    aborting = stopping.finally(abort).then(() => undefined);
    void aborting.catch(() => undefined);
    wakeSession(sessionId);
    jobRegistry.changed();
  }
  const onAbort = () => cancelLocal(true);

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
      const nextQueue = new SteerQueue(job, next => activity?.restart(next));
      queue = nextQueue;
      try {
        jobRegistry.batch(() => {
          startJob(job, {
            abort(intent) {
              closeSteers(intent);
              void abort();
            },
            stop,
            // The stop may fail after the child already produced useful evidence.
            cleanupFailureBlock: error => formatRunResult({
              sessionId, state: "error", cleanup: "unconfirmed", partialReport: activity?.partial,
              error: [failure ?? timeout, error].filter(Boolean).join("\n"),
            }, args.prompt, { ...job, outcome: "failed" }, queue?.delivered),
          }, reservation);
          started = true;
        });
      } catch (error) {
        nextQueue.close("failed");
        queue = undefined;
        throw error;
      }
      try {
        args.onStarted!(job);
      } catch (error) {
        fail(error);
        throw error;
      }
    }
    try { args.onRegistered?.(sessionId); } catch { /* Best effort. */ }
  }
  function appendReminder(append: Append) {
    const reminder = activity?.reminder();
    if (!reminder) return;
    try {
      if (!append("pi-base-turn-budget", reminder.content)) return;
    } catch {
      return;
    }
    reminder.markSent();
    activity?.progress({ kind: "status", text: reminder.text });
    return "continue" as const;
  }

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
  function close(value: RunResult, existingCleanupErrors: readonly string[] = []) {
    const finished = result(value);
    queue?.close("failed");
    const disposal = Promise.resolve().then(() => handle.dispose());
    jobRegistry.releaseAfter(sessionId, disposal);
    if (job && started) finishJob(job.id, "completed", finished.block!);
    reservation.release();
    return disposal.then(() => finished, error => {
      const disposeMessage = describe(error);
      const detail = existingCleanupErrors.length
        ? (existingCleanupErrors.includes(disposeMessage) ? value.error : `${value.error}\n${disposeMessage}`)
        : [value.error, `Stop unconfirmed. ${disposeMessage}`].filter(Boolean).join("\n");
      return result({
        sessionId,
        state: "error",
        cleanup: "unconfirmed",
        error: detail,
      });
    });
  }
  try {
    offPending = setPendingInput(sessionId, pending);
    activity = monitor(handle, args, job, message => {
      if (!running()) return;
      timeout = message;
      if (started && job) finishJobAfter(job.id, "timed_out", stop);
      else cancelLocal(false);
    });
    if (handle.view) {
      views.set(sessionId, handle.view);
      viewInstalled = true;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    abortListenerAdded = true;
    if (signal.aborted) cancelLocal(true);
    handle.setStep?.((append, info) => {
      lastTurnYieldedWait = Boolean(info?.yieldedWait);
      if (!running()) return "end";
      if (activity?.terminal) return undefined; // Let Pi finish native retries.
      if (job && queue) {
        if (queue.commit(append, job.agentType)) return "continue";
        if (queue.peek()) return "end";
      }
      if (info?.yieldedWait) return undefined;
      return appendReminder(append);
    }, fail);
    activity.progress({ kind: "status", text: `started ${type} session ${sessionId}` });
    await handle.prompt(args.prompt, entered, running);
    if (running() && job && !started) throw Error("Subagent prompt did not enter the conversation.");
    while (running()) {
      if (activity.terminal) {
        terminalFailure = Boolean(activity.terminal.aborted);
        throw Error(activity.terminal.error);
      }
      if (queue?.next() && job) {
        const before = queue.delivered.length;
        await reenter(handle, job, queue);
        // A withdrawn placeholder can leave an aborted assistant snapshot, not a failed task.
        if (before === queue.delivered.length && running()) activity.withdrawn();
        continue;
      }
      if (hasPendingJobWake(sessionId)) {
        if (!await continueWithJobResults(sessionId) && hasPendingJobWake(sessionId) && !pending()) throw Error("Cannot continue with pending job results.");
        continue;
      }
      if (handle.hasUnreadResults?.() && handle.reenter) {
        // The original role still owes a response. Startup also drains any new receipts once.
        const skipBudgetReminder = lastTurnYieldedWait;
        lastTurnYieldedWait = false;
        await handle.reenter(running, append => { if (!skipBudgetReminder) appendReminder(append); return true; });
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
    if (viewInstalled) views.delete(sessionId);
    offPending?.();
    activity?.dispose();
    if (abortListenerAdded) signal.removeEventListener("abort", onAbort);
  }
  if (started && job) {
    const end = await job.ending!.done;
    const combinedError = end.error
      ? [failure ?? timeout, end.error].filter(Boolean).join("\n")
      : failure ?? timeout;
    return result(end.outcome === "cancelled"
      ? cancelled(sessionId)
      : {
        sessionId,
        state: "error",
        timedOut: end.outcome === "timed_out",
        cleanup: end.cleanup === "unconfirmed" ? "unconfirmed" : "confirmed",
        error: combinedError,
      });
  }
  const cleanupErrors: string[] = [];
  const recordCleanupError = (error: unknown) => {
    const message = describe(error);
    if (message && !cleanupErrors.includes(message)) cleanupErrors.push(message);
  };
  if (!aborting && hasUnfinishedJobs(sessionId)) {
    try { await stopOwnedJobs(sessionId, "owner_stopped"); }
    catch (error) { recordCleanupError(error); }
  }
  if (aborting) {
    try { await aborting; }
    catch (error) { recordCleanupError(error); }
  }
  if (abortPromise) await abortPromise;
  if (abortError) recordCleanupError(abortError);
  const triggerCancelled = cancelledLocally || (!timeout && failure === undefined && signal.aborted);
  const terminalAbort = !timeout && !!activity?.terminal?.aborted && (failure === undefined || terminalFailure);
  const base: RunResult = timeout
    ? { sessionId, state: "error", timedOut: true, cleanup: "confirmed", error: timeout }
    : triggerCancelled
      ? { ...cancelled(sessionId), cleanup: "confirmed" }
      : terminalAbort
        ? { sessionId, state: "cancelled", cleanup: "confirmed", error: failure ?? activity!.terminal!.error }
        : { sessionId, state: "error", error: failure ?? activity?.terminal?.error };
  if (cleanupErrors.length) {
    const cleanupMessage = `Stop unconfirmed. ${cleanupErrors.join("; ")}`;
    return close({
      sessionId,
      state: "error",
      cleanup: "unconfirmed",
      error: [base.error, cleanupMessage].filter(Boolean).join("\n"),
    }, cleanupErrors);
  }
  return close(base);
}
