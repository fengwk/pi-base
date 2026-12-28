import type {
  AgentBeforeSettleEvent, CustomMessageEntryDraft, ExtensionAPI, ExtensionContext, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  commitCustomMessageDrafts,
  getAllQueuedMessages,
  getDeliverySession,
  guardQuietCustomAppends,
  isSessionDisposed,
  observeAgentSettled,
  onCompactionInterrupt,
  onIdleEditorEscape,
  onQueuedCustomMessage,
  onSessionAbort,
  registerDeferredWakeGate,
  setBeforeWorkingRequestHook,
  type AgentSettlementFrame,
  type AgentSettlementObserver,
  type AgentSettlementOutcome,
} from "../pi-session.js";
import { isRootSession } from "../subagent/depth.js";
import { readBranchJobRecords, type JobResultDetails, type JobResultSummary } from "./records.js";
import { hasUnfinishedJobs, jobRegistry } from "./registry.js";

type SessionInput = { customType: string; text: string; endedJobIds: string[] }
  & Partial<Omit<JobResultDetails, "endedJobIds">>;
type HoldOutcome = "recheck" | "abort";
interface DeliveryOptions {
  wake: boolean;
  /** Rebuild a batch when branch reconciliation drops already recorded or missing jobs. */
  select?: (ids: ReadonlySet<string>) => SessionInput;
}
interface Receipt extends DeliveryOptions {
  input: SessionInput;
  attempts: number;
  wakeAttempts: number;
}
interface WakeAttempt {
  item: Receipt;
  jobIds: readonly string[];
  details: Omit<SessionInput, "customType" | "text">;
  piggybackedWake?: boolean;
}
interface Binding {
  id: string;
  pi: ExtensionAPI;
  mode: ExtensionContext["mode"];
  ctx?: ExtensionContext;
  sdk?: ReturnType<typeof getDeliverySession>;
  settlement?: AgentSettlementObserver;
  unsubscribe?: () => void;
  outbox: Receipt[];
  recheck?: (outcome?: HoldOutcome) => void;
  pendingInput?: () => boolean;
  wakePending?: WakeAttempt;
  idleWait?: boolean;
  closing?: boolean;
  wakePaused?: boolean;
  /** User messages already queued when pause began do not count as fresh input on later delivery. */
  pausedQueued?: WeakSet<object>;
  runAborted?: boolean;
  offRunAbort?: () => void;
  interruptingCompact?: Promise<unknown>;
  phase?: "running" | "settling";
  stopOnSignal?: () => Promise<unknown>;
}

const sessions = new Map<string, Binding>();
const holders = new Set<Binding>();
let signalStop: Promise<unknown> | undefined;

function handleSignal(): void {
  if (signalStop) return;
  for (const binding of sessions.values()) binding.closing = true;
  const stops = new Set<() => Promise<unknown>>();
  for (const binding of holders) {
    if (binding.stopOnSignal) stops.add(binding.stopOnSignal);
  }
  const runs = [...stops].map((stop) => {
    try {
      return Promise.resolve(stop());
    } catch (error) {
      return Promise.reject(error);
    }
  });
  signalStop = Promise.all(runs).catch((error: unknown) => {
    console.error("Could not stop background jobs on shutdown:", error);
  }).finally(() => {
    signalStop = undefined;
    for (const binding of holders) binding.recheck?.();
  });
}

function clearRunAbort(b: Binding): void {
  b.offRunAbort?.();
  b.offRunAbort = undefined;
  b.runAborted = false;
}

function handleRunAbort(b: Binding): void {
  if (sessions.get(b.id) !== b) return;
  b.runAborted = true;
  b.recheck?.("abort");
}

function ensureRunAbortObserver(b: Binding): void {
  if (b.offRunAbort || !b.ctx || (!finite(b) && !child(b))) return;
  b.offRunAbort = onSessionAbort(b.ctx, () => handleRunAbort(b));
}

export function missingJobReceiptBinding(pi: Pick<ExtensionAPI, "registerTool">, ctx: Pick<ExtensionContext, "sessionManager">): string | undefined {
  if (!ctx.sessionManager) return;
  const sdk = getDeliverySession(ctx);
  // Only enforce this SDK lifecycle requirement on observed sessions, not partial contexts.
  if (!sdk) return;
  const binding = sessions.get(ctx.sessionManager.getSessionId());
  if (binding?.sdk === sdk && binding.pi === pi && !binding.closing) return;
  return "Call await session.bindExtensions(...) before starting jobs that deliver asynchronous results.";
}

export function attachSession(id: string, pi: ExtensionAPI, mode: ExtensionContext["mode"]): void {
  detachSession(id);
  sessions.set(id, { id, pi, mode, outbox: [] });
}

export function detachSession(id: string): void {
  const binding = sessions.get(id);
  sessions.delete(id);
  if (!binding) return;
  binding.wakePending = undefined;
  clearRunAbort(binding);
  binding.unsubscribe?.();
  binding.recheck?.("recheck");
}

export function beginJobShutdown(id: string, pi: ExtensionAPI): (() => void) | undefined {
  const binding = sessions.get(id);
  if (binding?.pi !== pi) return;
  binding.closing = true;
  binding.recheck?.("recheck");
  return () => {
    if (sessions.get(id) !== binding) return;
    try {
      binding.wakePending = undefined;
      // A synchronous SDK close can overtake a held boundary (tools already finished). Commit
      // ready receipts now, before Pi invalidates ctx. When a turn/tool is still streaming
      // outside a hold, defer through Pi's quiet queue so receipts never split toolCall -> toolResult.
      if (binding.recheck && binding.sdk?.isStreaming) {
        commitReadyReceipts(binding);
        if (binding.outbox.length) report(binding, "shutdown before commit");
      } else if (binding.sdk?.isStreaming) {
        void queueQuietReceiptsOnClose(binding).catch((error: unknown) => report(binding, error));
      } else {
        void flush(binding, false);
        if (binding.outbox.length) report(binding, "shutdown before commit");
      }
    } finally {
      detachSession(id);
    }
  };
}

export function sendToSession(id: string, input: SessionInput, options: DeliveryOptions): void {
  const binding = sessions.get(id);
  if (!binding) return;
  const receipt: Receipt = { input, ...options, attempts: 0, wakeAttempts: 0 };
  binding.outbox.push(receipt);
  if (binding.recheck) binding.recheck("recheck");
  else schedule(binding);
}

export function setPendingInput(id: string, check: () => boolean): () => void {
  const binding = sessions.get(id);
  if (!binding) return () => {};
  binding.pendingInput = check;
  return () => { if (binding.pendingInput === check) binding.pendingInput = undefined; };
}

export function wakeSession(id: string): void {
  sessions.get(id)?.recheck?.("recheck");
}

function child(b: Binding): boolean {
  return !!b.pendingInput || !!jobRegistry.currentSubagentJob(b.id) || (!!b.ctx && !isRootSession(b.ctx));
}

function finite(b: Binding): boolean {
  return b.mode === "print" || b.mode === "json";
}

function active(b: Binding): boolean {
  return !b.closing && !b.wakePaused && jobRegistry.currentSubagentJob(b.id)?.state !== "stopping";
}

export function isJobWakePaused(id: string): boolean {
  return sessions.get(id)?.wakePaused === true;
}

function markWakePaused(b: Binding): void {
  const queued = b.ctx ? getAllQueuedMessages(b.ctx) : undefined;
  if (queued?.length) {
    b.pausedQueued ??= new WeakSet();
    for (const message of queued) b.pausedQueued.add(message);
  }
  if (b.wakePaused) return;
  b.wakePaused = true;
  jobRegistry.changed();
}

/** Pause automatic root continuation (idle Esc/RPC abort or panel stop-all) and flush queued wakes quietly. */
export function pauseJobWake(id: string): void {
  const b = sessions.get(id);
  if (!b || b.closing || child(b)) return;
  markWakePaused(b);
  b.recheck?.("recheck");
  // schedule() already gates on streaming/idle and flushes quietly while paused. Never reconcile
  // here: an active tool's start Entry is not on the branch yet and reconcile would drop its receipt.
  schedule(b);
}

function resumeJobWake(id: string, message?: object): void {
  const b = sessions.get(id);
  if (!b?.wakePaused) return;
  if (message && b.pausedQueued?.has(message)) return;
  b.wakePaused = false;
  b.pausedQueued = undefined;
  jobRegistry.changed();
}

export function hasPendingJobWake(id: string): boolean {
  const b = sessions.get(id);
  return !!b && active(b) && (!!b.wakePending || b.outbox.some(item => item.wake));
}

/** The active registry no longer owns these IDs, but the transcript may not contain them yet. */
export function pendingJobOutcomes(id: string): ReadonlyMap<string, JobResultSummary | undefined> {
  const outcomes = new Map<string, JobResultSummary | undefined>();
  for (const { input } of sessions.get(id)?.outbox ?? []) {
    for (const jobId of input.endedJobIds) outcomes.set(jobId, undefined);
    for (const job of input.jobs ?? []) outcomes.set(job.id, job);
  }
  return outcomes;
}

function report(b: Binding, error: unknown): void {
  const message = `Could not deliver background job results: ${error}`;
  if (!isSessionDisposed(b.pi) && b.ctx?.hasUI) b.ctx.ui.notify(message, "error");
  else console.error(message);
}

function isWakeCommitted(
  attempt: WakeAttempt,
  branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>,
  starts: { has(id: string): boolean },
  ended: ReadonlySet<string>,
): boolean {
  if (attempt.jobIds.length) {
    return attempt.jobIds.every(id => ended.has(id) || !starts.has(id));
  }
  return branch.some(entry => entry.type === "custom_message" && entry.details === attempt.details);
}

// Read the whole branch only at safe boundaries: while a tool runs its start may not exist yet.
// Keep offered drafts until Pi actually commits them. Another extension may replace any subset.
function reconcile(b: Binding): void {
  if (!b.ctx || (!b.outbox.length && !b.wakePending)) return;
  const branch = b.ctx.sessionManager.getBranch();
  const { starts, ended } = readBranchJobRecords(branch);
  if (b.wakePending && isWakeCommitted(b.wakePending, branch, starts, ended)) {
    b.wakePending = undefined;
  }
  if (!b.outbox.length) return;
  const seen = new Set(ended);
  b.outbox = b.outbox.filter(item => {
    const ids = item.input.endedJobIds;
    if (!ids.length) return true;
    const keep = new Set(ids.filter(id => starts.has(id) && !seen.has(id)));
    if (!keep.size) return false;
    if (keep.size !== ids.length) {
      if (!item.select) return false;
      item.input = item.select(keep);
    }
    for (const id of keep) seen.add(id);
    return true;
  });
}

function batch(b: Binding): Receipt[] {
  reconcile(b);
  const pendingItem = b.wakePending?.item;
  b.outbox = b.outbox.filter(item => {
    if (item === pendingItem || item.attempts < 2) return true;
    report(b, `no committed record for ${item.input.endedJobIds.join(", ")}`);
    return false;
  });
  return b.outbox.filter(item => item !== pendingItem);
}

function offer(b: Binding, items: Receipt[], wakeItem?: Receipt): void {
  for (const item of items) {
    if (item === wakeItem) item.wakeAttempts++;
    else item.attempts++;
  }
  // Test-only sessions without a manager and untracked inputs have no job record to confirm.
  b.outbox = b.outbox.filter(item => (!item.attempts && !item.wakeAttempts) || (b.ctx && item.input.endedJobIds.length));
}

function message({ input: { customType, text, ...details } }: Receipt) {
  return { customType, content: text, display: true, details };
}

function onWakeFinished(b: Binding, attempt: WakeAttempt, outcome: AgentSettlementOutcome): void {
  if (sessions.get(b.id) !== b) return;
  if (!b.sdk?.isStreaming) reconcile(b);
  if (b.wakePending !== attempt) return;
  b.wakePending = undefined;
  if (!outcome.ok && !b.closing) report(b, outcome.error);
  if (sessions.get(b.id) !== b || b.closing) return;
  if (attempt.piggybackedWake && active(b) && (!finite(b) || b.phase === "settling")
    && !b.outbox.some(item => item.wake && item.wakeAttempts === 0)) {
    // A brand-new wake receipt was silently flushed into this Run before it failed to start.
    // Fund one recovery wake for the remaining uncommitted wake receipt without rewriting committed ones.
    const retry = [...b.outbox].reverse().find(item => item.wake);
    if (retry) retry.wakeAttempts = 0;
  }
  if (b.outbox.some(item => item.wake && item.wakeAttempts === 0)) {
    schedule(b);
  }
}

function send(b: Binding, item: Receipt, triggerTurn: boolean): Promise<void> {
  const payload = message(item);
  if (!b.sdk) {
    b.pi.sendMessage(payload, { triggerTurn });
    return Promise.resolve();
  }
  let attempt: WakeAttempt | undefined;
  let settlement: AgentSettlementFrame | undefined;
  if (triggerTurn && b.ctx) {
    settlement = b.settlement?.current();
    attempt = {
      item,
      jobIds: [...item.input.endedJobIds],
      details: payload.details,
    };
    const currentAttempt = attempt;
    registerDeferredWakeGate(b.ctx, payload, () => {
      if (sessions.get(b.id) !== b) return { action: "drop" };
      reconcile(b);
      if (b.wakePending !== currentAttempt) return { action: "drop" };
      if (b.interruptingCompact || b.sdk?.isCompacting) {
        b.wakePending = undefined;
        currentAttempt.item.wakeAttempts = 0;
        if (!currentAttempt.item.input.endedJobIds.length && !b.outbox.includes(currentAttempt.item)) {
          b.outbox.unshift(currentAttempt.item);
        }
        schedule(b);
        return { action: "drop" };
      }
      if (!active(b)) {
        b.wakePending = undefined;
        if (!currentAttempt.item.input.endedJobIds.length) void send(b, currentAttempt.item, false);
        void flush(b, false);
        return { action: "drop" };
      }
      if (currentAttempt.item.input.endedJobIds.length && !b.outbox.includes(currentAttempt.item)) {
        b.wakePending = undefined;
        return { action: "drop" };
      }
      const refreshed = message(currentAttempt.item);
      currentAttempt.jobIds = [...currentAttempt.item.input.endedJobIds];
      currentAttempt.details = refreshed.details;
      return { action: "proceed", message: refreshed };
    });
    b.wakePending = attempt;
  }
  let sent: Promise<void>;
  try {
    sent = Promise.resolve(b.sdk.sendCustomMessage(payload, { triggerTurn }));
  } catch (error) {
    sent = Promise.reject(error);
  }
  if (attempt) {
    const currentAttempt = attempt;
    if (settlement) {
      void settlement.done.then((outcome) => onWakeFinished(b, currentAttempt, outcome));
      void sent.catch((error: unknown) => onWakeFinished(b, currentAttempt, { ok: false, error }));
    } else if (b.phase === "settling") {
      // Unsupported host version without _emitAgentSettled observation: never guess from sent resolving.
      void sent.catch((error: unknown) => onWakeFinished(b, currentAttempt, { ok: false, error }));
    } else {
      void sent.then(
        () => onWakeFinished(b, currentAttempt, { ok: true }),
        (error: unknown) => onWakeFinished(b, currentAttempt, { ok: false, error }),
      );
    }
    return sent;
  }
  // Background quiet sends have no caller to catch failures.
  void sent.catch((error: unknown) => {
    if (sessions.get(b.id) !== b) return;
    if (!b.sdk?.isStreaming) reconcile(b);
    // Retry a rejected quiet append once while still idle. Pi flushes startup messages
    // outside its Run's try/finally, so deferring a known bad write there can wedge abort().
    if (!triggerTurn && item.attempts === 1 && b.ctx?.isIdle() && b.outbox.includes(item)) {
      item.attempts++;
      void send(b, item, false);
      reconcile(b);
      return;
    }
    if (item.attempts >= 2) b.outbox = b.outbox.filter(other => other !== item);
    report(b, error);
  });
  return sent;
}

// Queue ready receipts onto Pi's streaming pending list without claiming synchronous persistence
// or falsely reporting "shutdown before commit" when Pi defers the write until turn_end/finally.
function queueQuietReceiptsOnClose(b: Binding): Promise<unknown> {
  // While streaming, tool results (job starts) may not have been appended to the branch yet.
  // Skip only receipts already recorded as ended here, and defer full start/end filtering to
  // guardQuietCustomAppends at Pi's safe flush boundary.
  const manager = b.ctx?.sessionManager;
  const seen = manager ? new Set(readBranchJobRecords(manager.getBranch()).ended) : new Set<string>();
  const items: Receipt[] = [];
  for (const item of b.outbox) {
    const ids = item.input.endedJobIds;
    if (!ids.length) {
      items.push(item);
      continue;
    }
    const keep = new Set(ids.filter(id => !seen.has(id)));
    if (!keep.size) continue;
    if (keep.size !== ids.length) {
      if (!item.select) continue;
      item.input = item.select(keep);
    }
    for (const id of keep) seen.add(id);
    items.push(item);
  }
  b.outbox = items;
  if (!items.length) return Promise.resolve();
  const payloads = items.map(message);
  if (b.ctx && manager) {
    const fallbacks = new Map(payloads.flatMap((payload, index) => {
      const item = items[index]!;
      if (!payload.details.endedJobIds.length) return [];
      return [[payload.details, () => {
        const { starts, ended } = readBranchJobRecords(manager.getBranch());
        const ids = payload.details.endedJobIds.filter(id => starts.has(id) && !ended.has(id));
        if (!ids.length) return;
        if (ids.length === payload.details.endedJobIds.length || !item.select) return payload;
        return message({ ...item, input: item.select(new Set(ids)) });
      }] as const];
    }));
    guardQuietCustomAppends(b.ctx, fallbacks);
  }
  const sends = payloads.map((payload) => {
    if (!b.sdk) {
      b.pi.sendMessage(payload, { triggerTurn: false });
      return Promise.resolve();
    }
    try {
      return Promise.resolve(b.sdk.sendCustomMessage(payload, { triggerTurn: false }));
    } catch (error) {
      return Promise.reject(error);
    }
  });
  return Promise.all(sends);
}

// Start synchronously: quiet appends precede the one triggering message. Never await a Run
// inside Pi's own boundary handlers (agent_settled defers that Run until all handlers return).
function flush(b: Binding, allowWake: boolean): Promise<void> | undefined {
  const items = batch(b);
  if (!items.length) return undefined;
  if (!allowWake && b.wakePending && items.some(item => item.wake && item.wakeAttempts === 0)) {
    b.wakePending.piggybackedWake = true;
  }
  const wake = allowWake && active(b) && items.some(item => item.wake && item.wakeAttempts === 0);
  const wakeItem = wake ? items.at(-1) : undefined;
  // A batch carrying a wake transfers its wake authorization to the carrier envelope
  // even when that last envelope itself originated from a quiet stop.
  if (wakeItem) wakeItem.wake = true;
  offer(b, items, wakeItem);
  let run: Promise<void> | undefined;
  for (const item of items) {
    const trigger = item === wakeItem;
    const sent = send(b, item, trigger);
    if (trigger) run = sent;
  }
  if (sessions.get(b.id) === b && !b.sdk?.isStreaming) reconcile(b);
  return run;
}

function schedule(b: Binding): void {
  // SDK idle becomes true before agent_settled handlers know whether the Run was aborted.
  if (!b.outbox.length || b.wakePending || b.interruptingCompact || b.phase === "running" || b.sdk?.isStreaming) return;
  if (b.ctx && !b.ctx.isIdle()) {
    if (!b.sdk?.isCompacting || b.idleWait) return;
    b.idleWait = true;
    void b.sdk.waitForIdle().then(() => {
      if (sessions.get(b.id) !== b) return;
      b.idleWait = false;
      schedule(b);
    });
    return;
  }
  if (b.ctx && child(b)) {
    reconcile(b);
    if (hasPendingJobWake(b.id)) return;
  }
  void flush(b, !finite(b) || b.phase === "settling");
}

/** The child runner, not a settlement callback, decides between steer and a new receipt Run. */
export async function continueWithJobResults(id: string): Promise<boolean> {
  const b = sessions.get(id);
  if (!b?.ctx?.isIdle() || b.wakePending || b.pendingInput?.() || !hasPendingJobWake(id)) return false;
  const run = flush(b, true);
  if (!run) return false;
  await run;
  return true;
}

function commitReadyReceipts(b: Binding): boolean {
  if (!b.ctx) return false;
  const pending = batch(b);
  if (!pending.length) return false;
  if (b.wakePending && pending.some(item => item.wake && item.wakeAttempts === 0)) {
    b.wakePending.piggybackedWake = true;
  }
  offer(b, pending);
  const drafts = pending.map((item): CustomMessageEntryDraft => ({ type: "custom_message", ...message(item) }));
  try {
    if (!commitCustomMessageDrafts(b.ctx, drafts)) return false;
    reconcile(b);
    return true;
  } catch (error) {
    report(b, error);
    return false;
  }
}

function flushBeforeWorkingRequest(b: Binding, signal?: AbortSignal): boolean {
  if (sessions.get(b.id) !== b || !b.ctx || signal?.aborted || b.closing || b.interruptingCompact || b.sdk?.isCompacting) {
    return false;
  }
  return commitReadyReceipts(b);
}

function boundaryResult(
  b: Binding,
  event: TurnEndEvent | AgentBeforeSettleEvent,
  pending: Receipt[],
  resume: boolean,
) {
  if (!pending.length) return;
  offer(b, pending);
  const drafts = pending.map((item): CustomMessageEntryDraft => ({ type: "custom_message", ...message(item) }));
  return {
    entries: [...event.entries, ...drafts],
    continue: event.continue || (resume && pending.some(item => item.wake)),
  };
}

async function holdWhile(
  b: Binding,
  signal: AbortSignal | undefined,
  shouldHold: () => boolean,
): Promise<HoldOutcome> {
  let off: (() => void) | undefined;
  let offSignal: (() => void) | undefined;
  let offLocalAbort: (() => void) | undefined;
  const nested = child(b);
  const isAborted = () => !!signal?.aborted || !!b.runAborted;
  try {
    for (;;) {
      if (isAborted()) return "abort";
      if (!shouldHold()) return "recheck";
      if (!offSignal && signal) {
        const onAbort = () => { b.recheck?.("abort"); };
        signal.addEventListener("abort", onAbort, { once: true });
        offSignal = () => { signal.removeEventListener("abort", onAbort); };
      } else if (!signal && !b.offRunAbort && !offLocalAbort && b.ctx) {
        offLocalAbort = onSessionAbort(b.ctx, () => handleRunAbort(b));
      }
      if (isAborted()) return "abort";
      const outcome = await new Promise<HoldOutcome>((resolve) => {
        b.recheck = (next = "recheck") => resolve(next);
        if (!off) {
          if (!nested) {
            holders.add(b);
            if (holders.size === 1) {
              process.on("SIGTERM", handleSignal);
              process.on("SIGHUP", handleSignal);
            }
          }
          off = jobRegistry.onChange(() => { if (!hasUnfinishedJobs(b.id)) b.recheck?.("recheck"); });
          jobRegistry.setWaiting(b.id, true);
        }
      });
      b.recheck = undefined;
      if (sessions.get(b.id) !== b || outcome === "abort" || isAborted()) {
        return outcome === "abort" || isAborted() ? "abort" : "recheck";
      }
    }
  } finally {
    b.recheck = undefined;
    offSignal?.();
    offLocalAbort?.();
    off?.();
    if (holders.delete(b) && !holders.size) {
      process.off("SIGTERM", handleSignal);
      process.off("SIGHUP", handleSignal);
    }
    if (off && !sessions.get(b.id)?.recheck) jobRegistry.setWaiting(b.id, false);
  }
}

function hasQueuedInput(b: Binding): boolean {
  // Triggered extension messages use agent-core directly and are absent from the user queue.
  return !!(b.ctx?.hasPendingMessages() || b.sdk?.agent.hasQueuedMessages());
}

async function beforeSettle(b: Binding, event: AgentBeforeSettleEvent, signal?: AbortSignal) {
  let pending = batch(b);
  const nested = child(b);
  const isAborted = () => !!signal?.aborted || !!b.runAborted;
  const canResume = () =>
    !isAborted() && active(b) && event.outcome === "completed" && !b.pendingInput?.() && !hasQueuedInput(b);
  const outcome = await holdWhile(b, signal, () => {
    if (sessions.get(b.id) !== b) return false;
    pending = batch(b);
    return canResume() && !event.continue && !pending.some(item => item.wake) && (finite(b) || nested) && hasUnfinishedJobs(b.id);
  });
  // Shutdown owns its final flush. A plain detach still owes the drafts it drained.
  if (sessions.get(b.id) !== b) return b.closing ? undefined : boundaryResult(b, event, pending, false);
  pending = batch(b);
  return boundaryResult(b, event, pending, outcome !== "abort" && canResume());
}

export function registerJobDelivery(pi: ExtensionAPI, stop?: () => Promise<unknown>): void {
  function current(ctx: ExtensionContext) {
    if (isSessionDisposed(pi)) return;
    const b = sessions.get(ctx.sessionManager.getSessionId());
    return b?.pi === pi ? b : undefined;
  }
  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    attachSession(id, pi, ctx.mode);
    const b = sessions.get(id)!;
    b.ctx = ctx;
    b.sdk = getDeliverySession(ctx);
    b.settlement = observeAgentSettled(ctx);
    b.stopOnSignal = isRootSession(ctx) ? stop : undefined;
    const offCompact = isRootSession(ctx) ? onCompactionInterrupt(ctx, operation => {
      b.interruptingCompact = operation;
      const done = () => {
        if (sessions.get(id) !== b || b.interruptingCompact !== operation) return;
        b.interruptingCompact = undefined;
        schedule(b);
      };
      void operation.then(done, done);
    }, () => !!b.runAborted) : undefined;
    const offIdleAbort = isRootSession(ctx) ? onSessionAbort(ctx, ({ duringCompact }) => {
      if (sessions.get(id) !== b || b.closing || child(b) || duringCompact || b.interruptingCompact || b.sdk?.isCompacting) return;
      if (!b.sdk?.isStreaming) pauseJobWake(id);
    }) : undefined;
    const offIdleEscape = isRootSession(ctx) && ctx.mode === "tui" ? onIdleEditorEscape(ctx, () => {
      if (sessions.get(id) !== b || b.closing || child(b) || b.interruptingCompact || b.sdk?.isCompacting || b.sdk?.isBashRunning) return;
      if (b.ctx?.isIdle()) pauseJobWake(id);
    }) : undefined;
    const unsubscribe = b.sdk?.subscribe(event => {
      if (sessions.get(id) !== b) return;
      if (event.type === "queue_update") b.recheck?.("recheck");
      if (event.type === "agent_start") {
        if (b.phase !== "running") b.runAborted = false;
        b.phase = "running";
        ensureRunAbortObserver(b);
      }
      // A non-error, non-aborted assistant message_end proves the provider actually answered
      // after receiving any receipts piggybacked into this Run.
      if (
        event.type === "message_end"
        && event.message.role === "assistant"
        && event.message.stopReason !== "error"
        && event.message.stopReason !== "aborted"
        && b.wakePending
      ) {
        b.wakePending.piggybackedWake = false;
      }
      if (event.type === "agent_settled") {
        clearRunAbort(b);
        b.phase = undefined;
      }
      if (event.type === "entry_appended" && event.entry.type === "custom_message" && (b.outbox.length || b.wakePending)) {
        const { ended } = readBranchJobRecords([event.entry]);
        if (b.outbox.length) {
          b.outbox = b.outbox.filter(({ input }) => !input.endedJobIds.length || input.endedJobIds.some(jobId => !ended.has(jobId)));
        }
        if (b.wakePending && (b.wakePending.jobIds.length
          ? b.wakePending.jobIds.every(jobId => ended.has(jobId))
          : event.entry.details === b.wakePending.details)) {
          b.wakePending = undefined;
        }
      }
    });
    const offBeforeRequest = setBeforeWorkingRequestHook(ctx, (signal) => flushBeforeWorkingRequest(b, signal));
    const offQueuedCustom = onQueuedCustomMessage(ctx, () => b.recheck?.());
    b.unsubscribe = () => {
      unsubscribe?.();
      offQueuedCustom();
      offCompact?.();
      offIdleAbort?.();
      offIdleEscape?.();
      offBeforeRequest();
      b.settlement?.dispose();
      b.settlement = undefined;
    };
  });
  pi.on("session_tree", (_event, ctx) => {
    const b = current(ctx);
    if (!b) return;
    reconcile(b);
  });
  pi.on("message_end", (event, ctx) => {
    // Unlike input or before_agent_start, this excludes handled prompts and includes delivered steers.
    if (event.message.role !== "user") return;
    const b = current(ctx);
    if (b) resumeJobWake(b.id, event.message);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    const b = current(ctx);
    if (!b) return;
    // Pi queues these before the starting message. Any in-flight wake is confirmed only after commit.
    void flush(b, false);
  });
  pi.on("turn_end", (event, ctx) => {
    const b = current(ctx);
    // An interrupted step cannot continue. Keep its receipts out of the summary for the post-compact Run.
    if (!b || b.interruptingCompact) return;
    const resume = active(b) && event.outcome === "completed" && !b.pendingInput?.();
    return boundaryResult(b, event, batch(b), resume);
  });
  pi.on("agent_before_settle", (event, ctx) => {
    const b = current(ctx);
    if (b && !b.interruptingCompact) return beforeSettle(b, event, ctx.signal);
  });
  pi.on("agent_settled", (event, ctx) => {
    const b = current(ctx);
    if (!b) return;
    clearRunAbort(b);
    // Interrupt the root Run, not its jobs. A later custom Run must not silently re-arm delivery.
    if (event.aborted && !b.closing && !b.interruptingCompact && !child(b)) {
      markWakePaused(b);
    }
    reconcile(b);
    b.phase = "settling";
    schedule(b);
  });
}
