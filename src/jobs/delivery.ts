import type {
  AgentBeforeSettleEvent, CustomMessageEntryDraft, ExtensionAPI, ExtensionContext, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  commitCustomMessageDrafts,
  getDeliverySession,
  isSessionDisposed,
  observeAgentSettled,
  onCompactionInterrupt,
  onSessionAbort,
  registerDeferredWakeGate,
  resumeQueuedWaitInput,
  setBeforeWorkingRequestHook,
  setFiniteRootTurnHold,
  type AgentSettlementFrame,
  type AgentSettlementObserver,
  type AgentSettlementOutcome,
} from "../pi-session.js";
import { isRootSession } from "../subagent/depth.js";
import { JOB_RESULT_MESSAGE, readBranchJobRecords, type JobResultDetails, type JobResultSummary } from "./records.js";
import { hasUnfinishedJobs, jobRegistry } from "./registry.js";
import { findJobWaitStep, parseJobWaitStep } from "./wait-result.js";

type SessionInput = { customType: string; text: string; endedJobIds: string[] }
  & Partial<Omit<JobResultDetails, "endedJobIds">>;
type WaitOutcome = "recheck" | "abort";
type WaitSelection =
  | { kind: "proposed"; callId: string; ids: ReadonlySet<string> }
  | { kind: "waiting"; ids: ReadonlySet<string> };
interface DeliveryOptions {
  wake: boolean;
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
  settlementToken?: symbol;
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
  recheck?: (outcome?: WaitOutcome) => void;
  pendingInput?: () => boolean;
  wakePending?: WakeAttempt;
  wait?: WaitSelection;
  finiteHoldReady?: boolean;
  idleWait?: boolean;
  closing?: boolean;
  wakePaused?: boolean;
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

function clearWait(b: Binding, notify = true): boolean {
  if (!b.wait) return false;
  const wasWaiting = b.wait.kind === "waiting";
  b.wait = undefined;
  if (notify && wasWaiting) jobRegistry.changed();
  return true;
}

function handleRunAbort(b: Binding): void {
  if (sessions.get(b.id) !== b) return;
  b.runAborted = true;
  clearWait(b, true);
  b.recheck?.("abort");
}

function ensureRunAbortObserver(b: Binding): void {
  if (b.offRunAbort || !b.ctx || (!finite(b) && !child(b))) return;
  b.offRunAbort = onSessionAbort(b.ctx, () => handleRunAbort(b));
}

export function attachSession(id: string, pi: ExtensionAPI, mode: ExtensionContext["mode"]): void {
  detachSession(id);
  sessions.set(id, { id, pi, mode, outbox: [] });
}

export function detachSession(id: string): void {
  const binding = sessions.get(id);
  sessions.delete(id);
  if (!binding) return;
  clearWait(binding, true);
  binding.wakePending = undefined;
  clearRunAbort(binding);
  binding.unsubscribe?.();
  binding.recheck?.("recheck");
}

export function beginJobShutdown(id: string, pi: ExtensionAPI): (() => void) | undefined {
  const binding = sessions.get(id);
  if (binding?.pi !== pi) return;
  binding.closing = true;
  clearWait(binding, true);
  binding.recheck?.("recheck");
  return () => {
    if (sessions.get(id) !== binding) return;
    try {
      clearWait(binding, false);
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

/** Single-point wake narrowing for confirmed job_wait selections (§4.3). */
function applyWaitFilterToReceipts(b: Binding, items: readonly Receipt[]): boolean {
  if (b.wait?.kind !== "waiting") return false;
  const targets = b.wait.ids;
  let branchRecords: ReturnType<typeof readBranchJobRecords> | undefined;
  const isValidTargetId = (jobId: string): boolean => {
    if (!targets.has(jobId)) return false;
    if (!b.ctx) return true;
    branchRecords ??= readBranchJobRecords(b.ctx.sessionManager.getBranch());
    return branchRecords.starts.has(jobId) && !branchRecords.ended.has(jobId);
  };
  for (const item of items) {
    const ids = item.input.endedJobIds;
    if (!ids.length) continue;
    const matched = ids.some(isValidTargetId);
    if (matched) {
      clearWait(b, true);
      return true;
    }
    item.wake = false;
    // An earlier settled action can install a new selection before our deferred
    // wake starts. Release the carrier to this batch; the old gate checks identity.
    if (b.wakePending?.item === item) b.wakePending = undefined;
  }
  return false;
}

export function sendToSession(id: string, input: SessionInput, options: DeliveryOptions): void {
  const binding = sessions.get(id);
  if (!binding) return;
  const receipt: Receipt = { input, ...options, attempts: 0, wakeAttempts: 0 };
  binding.outbox.push(receipt);
  applyWaitFilterToReceipts(binding, [receipt]);
  if (binding.recheck) binding.recheck("recheck");
  else schedule(binding);
}

/** Release an active job_wait selection when a non-receipt stop (model cancel / branch_left) confirms target exit. */
export function notifyJobsTerminated(id: string, endedIds: readonly string[]): void {
  const binding = sessions.get(id);
  if (!binding) return;
  if (binding.wait?.kind === "waiting" && endedIds.some((jobId) => binding.wait!.ids.has(jobId))) {
    clearWait(binding, true);
  }
  binding.recheck?.("recheck");
}

export function hasActiveJobWait(id: string): boolean {
  return sessions.get(id)?.wait?.kind === "waiting";
}

export function getActiveWaitTargetCount(id: string): number | undefined {
  const wait = sessions.get(id)?.wait;
  return wait?.kind === "waiting" ? wait.ids.size : undefined;
}

export function canAcceptJobWait(id: string, pi: ExtensionAPI): { ok: true } | { ok: false; reason: string } {
  const binding = sessions.get(id);
  if (!binding || binding.pi !== pi || !binding.ctx || binding.closing || binding.runAborted) {
    return { ok: false, reason: "Explicit waiting is unavailable in this session; end your turn to receive results automatically." };
  }
  if (finite(binding) && !child(binding) && !binding.finiteHoldReady) {
    return { ok: false, reason: "Explicit waiting is unavailable in this host session; end your turn to receive results automatically." };
  }
  return { ok: true };
}

export function proposeJobWait(
  id: string,
  pi: ExtensionAPI,
  callId: string,
  ids: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  const check = canAcceptJobWait(id, pi);
  if (!check.ok) return check;
  const binding = sessions.get(id)!;
  binding.wait = { kind: "proposed", callId, ids: new Set(ids) };
  return { ok: true };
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

function resumeJobWake(id: string): void {
  const b = sessions.get(id);
  if (!b?.wakePaused) return;
  b.wakePaused = false;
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
      settlementToken: settlement?.token,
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
  const items = batch(b);
  if (!items.length) return Promise.resolve();
  offer(b, items);
  const sends = items.map((item) => {
    const payload = message(item);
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

function flushBeforeWorkingRequest(
  b: Binding,
  signal?: AbortSignal,
  options: { consumeWait?: boolean } = {},
): boolean {
  if (sessions.get(b.id) !== b || !b.ctx || signal?.aborted || b.closing || b.interruptingCompact || b.sdk?.isCompacting) {
    return false;
  }
  const committed = commitReadyReceipts(b);
  if (options.consumeWait !== false && b.wait) {
    // Entering an ordinary working request (never summary/preview/withdrawn steer)
    // retires any prior job_wait selection without changing wakePaused.
    clearWait(b, true);
  }
  return committed;
}

function boundaryResult(
  b: Binding,
  event: TurnEndEvent | AgentBeforeSettleEvent,
  pending: Receipt[],
  resume: boolean,
  forceContinue = false,
) {
  if (!pending.length) return;
  offer(b, pending);
  const drafts = pending.map((item): CustomMessageEntryDraft => ({ type: "custom_message", ...message(item) }));
  return {
    entries: [...event.entries, ...drafts],
    continue: event.continue || forceContinue || (resume && pending.some(item => item.wake)),
  };
}

async function holdWhile(
  b: Binding,
  signal: AbortSignal | undefined,
  shouldHold: () => boolean,
  shouldWakeOnRegistryChange: () => boolean = () => !hasUnfinishedJobs(b.id),
): Promise<WaitOutcome> {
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
      const outcome = await new Promise<WaitOutcome>((resolve) => {
        b.recheck = (next = "recheck") => resolve(next);
        if (!off) {
          if (!nested) {
            holders.add(b);
            if (holders.size === 1) {
              process.on("SIGTERM", handleSignal);
              process.on("SIGHUP", handleSignal);
            }
          }
          off = jobRegistry.onChange(() => { if (shouldWakeOnRegistryChange()) b.recheck?.("recheck"); });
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

async function holdFiniteRootTurn(
  b: Binding,
  decision: { action: "continue" | "end" } | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (sessions.get(b.id) !== b || !finite(b) || child(b)) return;
  if (decision?.action === "end" || decision?.action === "continue") return;
  if (b.wait?.kind !== "waiting" || b.recheck) return;
  await holdWhile(
    b,
    signal,
    () =>
      sessions.get(b.id) === b
      && b.wait?.kind === "waiting"
      && active(b)
      && !b.interruptingCompact
      && !b.pendingInput?.()
      && !hasQueuedInput(b)
      && hasUnfinishedJobs(b.id)
      && !b.outbox.some(item => item.wake),
    () => !hasUnfinishedJobs(b.id) || b.wait?.kind !== "waiting",
  );
  // If user follow-up/steer arrived during the hold, commit ready quiet receipts now
  // (after toolResult(wait), before Pi drains the queue) without retiring b.wait until delivery.
  if (
    sessions.get(b.id) === b
    && !signal?.aborted
    && !b.runAborted
    && !b.closing
    && !b.interruptingCompact
    && hasQueuedInput(b)
  ) {
    flushBeforeWorkingRequest(b, signal, { consumeWait: false });
  }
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

function isSingleValidJobWaitTurn(
  event: TurnEndEvent,
  callId: string,
  expectedIds: ReadonlySet<string>,
): boolean {
  const step = parseJobWaitStep(event.message, event.toolResults);
  return !!step && step.callId === callId
    && step.waitFor.length === expectedIds.size
    && step.waitFor.every((id) => expectedIds.has(id));
}

function wasQuietUserStopOnBranch(
  branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>,
  jobId: string,
  isChildSession: boolean,
): boolean {
  if (isChildSession) return false;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "custom_message" || entry.customType !== JOB_RESULT_MESSAGE) continue;
    const details = entry.details as Partial<JobResultDetails> | undefined;
    if (details?.cause === "jobs_panel" && Array.isArray(details.endedJobIds) && details.endedJobIds.includes(jobId)) {
      return true;
    }
  }
  return false;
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
    let offWaitInput: (() => void) | undefined;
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
      if (event.type === "agent_end" || event.type === "agent_settled") {
        offWaitInput?.();
        offWaitInput = undefined;
        if (event.type === "agent_end" && !b.runAborted && !child(b) && findJobWaitStep(event.messages)) {
          offWaitInput = resumeQueuedWaitInput(ctx, signal => flushBeforeWorkingRequest(b, signal, { consumeWait: false }));
        }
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
    const offFiniteHold = finite(b) && isRootSession(ctx)
      ? setFiniteRootTurnHold(ctx, (decision, signal) => holdFiniteRootTurn(b, decision, signal), () => b.recheck?.())
      : undefined;
    b.finiteHoldReady = !!offFiniteHold;
    b.unsubscribe = () => {
      unsubscribe?.();
      offWaitInput?.();
      offCompact?.();
      offBeforeRequest();
      offFiniteHold?.();
      b.finiteHoldReady = false;
      b.settlement?.dispose();
      b.settlement = undefined;
    };
  });
  pi.on("session_tree", (_event, ctx) => {
    const b = current(ctx);
    if (!b) return;
    clearWait(b, true);
    reconcile(b);
  });
  pi.on("message_end", (event, ctx) => {
    // Unlike input or before_agent_start, this excludes handled prompts and includes delivered steers.
    if (event.message.role !== "user") return;
    const b = current(ctx);
    if (b) {
      clearWait(b, true);
      resumeJobWake(b.id);
    }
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
    if (!b) return;
    if (b.interruptingCompact) {
      if (b.wait?.kind === "proposed") b.wait = undefined;
      return;
    }
    let recoverContinue = false;
    if (b.wait?.kind === "proposed") {
      const proposed = b.wait;
      b.wait = undefined;
      // Queued input still needs arbitration: until it is actually committed it must not consume
      // the selection, so establishment only requires an active, completed, non-aborted turn.
      // Recovery/continuation decisions may still treat pending input as unable to continue.
      const canEstablish = active(b) && event.outcome === "completed" && !b.runAborted;
      const canContinueNormally = canEstablish && !b.pendingInput?.();
      const validResult = isSingleValidJobWaitTurn(event, proposed.callId, proposed.ids);
      if (!validResult) {
        if (canContinueNormally && !event.continue) {
          recoverContinue = true;
        }
      } else if (canEstablish && !event.continue) {
        reconcile(b);
        b.wait = { kind: "waiting", ids: proposed.ids };
        const hitInOutbox = applyWaitFilterToReceipts(b, b.outbox);
        if (!hitInOutbox && b.wait?.kind === "waiting") {
          const branch = b.ctx ? b.ctx.sessionManager.getBranch() : undefined;
          const records = branch ? readBranchJobRecords(branch) : undefined;
          const missingTargets: string[] = [];
          for (const id of proposed.ids) {
            const live = jobRegistry.get(id);
            const isOwnedLive = live?.ownerSessionId === b.id && (live.state === "running" || live.state === "stopping");
            const validBranch = !records || (records.starts.has(id) && !records.ended.has(id));
            if (!isOwnedLive || !validBranch) {
              missingTargets.push(id);
            }
          }
          if (missingTargets.length > 0) {
            clearWait(b, false);
            const anyNonQuietMissing = missingTargets.some(
              (id) => !(branch && wasQuietUserStopOnBranch(branch, id, child(b))),
            );
            if (anyNonQuietMissing && canContinueNormally) recoverContinue = true;
          } else {
            jobRegistry.changed();
          }
        }
      }
    }
    const resume = active(b) && event.outcome === "completed" && !b.pendingInput?.();
    const pending = batch(b);
    if (pending.length) {
      return boundaryResult(b, event, pending, resume, recoverContinue);
    }
    if (recoverContinue && !event.continue) {
      return { entries: event.entries, continue: true };
    }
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
    if (event.aborted && !b.closing && !b.interruptingCompact) {
      clearWait(b, true);
      if (!child(b)) {
        b.wakePaused = true;
        jobRegistry.changed();
      }
    }
    reconcile(b);
    b.phase = "settling";
    schedule(b);
  });
}
