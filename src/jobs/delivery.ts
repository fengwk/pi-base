import type {
  AgentBeforeSettleEvent, CustomMessageEntryDraft, ExtensionAPI, ExtensionContext, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { getDeliverySession, onCompactionInterrupt } from "../pi-session.js";
import { isRootSession } from "../subagent/depth.js";
import { hasUnfinishedJobs } from "./control.js";
import { readBranchJobRecords, type JobResultDetails, type JobResultSummary } from "./records.js";
import { jobRegistry } from "./registry.js";

type SessionInput = { customType: string; text: string; endedJobIds: string[] }
  & Partial<Omit<JobResultDetails, "endedJobIds">>;
interface DeliveryOptions {
  wake: boolean;
  select?: (ids: ReadonlySet<string>) => SessionInput;
}
interface Receipt extends DeliveryOptions {
  input: SessionInput;
  attempts: number;
}
interface Binding {
  id: string;
  pi: ExtensionAPI;
  mode: ExtensionContext["mode"];
  ctx?: ExtensionContext;
  sdk?: ReturnType<typeof getDeliverySession>;
  unsubscribe?: () => void;
  outbox: Receipt[];
  recheck?: () => void;
  pendingInput?: () => boolean;
  wakePending?: Receipt;
  idleWait?: boolean;
  closing?: boolean;
  wakePaused?: boolean;
  interruptingCompact?: Promise<unknown>;
  phase?: "running" | "settling";
}

const sessions = new Map<string, Binding>();
const holders = new Set<Binding>();
let signalStop: Promise<unknown> | undefined;
let stopOnSignal: (() => Promise<unknown>) | undefined;

function handleSignal(): void {
  if (signalStop) return;
  for (const binding of sessions.values()) binding.closing = true;
  signalStop = stopOnSignal?.().catch((error: unknown) => {
    console.error("Could not stop background jobs on shutdown:", error);
  }).finally(() => {
    signalStop = undefined;
    for (const binding of holders) binding.recheck?.();
  });
}

export function attachSession(id: string, pi: ExtensionAPI, mode: ExtensionContext["mode"]): void {
  detachSession(id);
  sessions.set(id, { id, pi, mode, outbox: [] });
}

export function detachSession(id: string): void {
  const binding = sessions.get(id);
  sessions.delete(id);
  binding?.unsubscribe?.();
  binding?.recheck?.();
}

export function beginJobShutdown(id: string, pi: ExtensionAPI): (() => void) | undefined {
  const binding = sessions.get(id);
  if (binding?.pi !== pi) return;
  binding.closing = true;
  binding.recheck?.();
  return () => {
    if (sessions.get(id) !== binding) return;
    try {
      binding.wakePending = undefined;
      void flush(binding, false);
      if (binding.outbox.length) report(binding, "shutdown before commit");
    } finally {
      detachSession(id);
    }
  };
}

export function sendToSession(id: string, input: SessionInput, options: DeliveryOptions): void {
  const binding = sessions.get(id);
  if (!binding) return;
  binding.outbox.push({ input, ...options, attempts: 0 });
  if (binding.recheck) binding.recheck();
  else schedule(binding);
}

export function setPendingInput(id: string, check: () => boolean): () => void {
  const binding = sessions.get(id);
  if (!binding) return () => {};
  binding.pendingInput = check;
  return () => { if (binding.pendingInput === check) binding.pendingInput = undefined; };
}

export function wakeSession(id: string): void {
  sessions.get(id)?.recheck?.();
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

export function resumeJobWake(id: string): void {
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
  if (b.ctx?.hasUI) b.ctx.ui.notify(message, "error");
  else console.error(message);
}

// Read the whole branch only at safe boundaries: while a tool runs its start may not exist yet.
// Keep offered drafts until Pi actually commits them. Another extension may replace any subset.
function reconcile(b: Binding): void {
  if (!b.ctx || !b.outbox.length) return;
  const { starts, ended } = readBranchJobRecords(b.ctx.sessionManager.getBranch());
  b.outbox = b.outbox.filter(item => {
    const ids = item.input.endedJobIds;
    if (!ids.length) return true;
    const keep = new Set(ids.filter(id => starts.has(id) && !ended.has(id)));
    if (!keep.size) return false;
    if (keep.size !== ids.length) {
      if (!item.select) return false;
      item.input = item.select(keep);
    }
    for (const id of keep) ended.add(id);
    return true;
  });
}

function batch(b: Binding): Receipt[] {
  reconcile(b);
  b.outbox = b.outbox.filter(item => {
    if (item === b.wakePending || item.attempts < 2) return true;
    report(b, `no committed record for ${item.input.endedJobIds.join(", ")}`);
    return false;
  });
  return b.outbox.filter(item => item !== b.wakePending);
}

function offer(b: Binding, items: Receipt[]): void {
  for (const item of items) item.attempts++;
  // Test-only sessions without a manager and untracked inputs have no job record to confirm.
  b.outbox = b.outbox.filter(item => !item.attempts || (b.ctx && item.input.endedJobIds.length));
}

function message({ input: { customType, text, ...details } }: Receipt) {
  return { customType, content: text, display: true, details };
}

function send(b: Binding, item: Receipt, triggerTurn: boolean): Promise<void> {
  if (!b.sdk) {
    b.pi.sendMessage(message(item), { triggerTurn });
    return Promise.resolve();
  }
  const sent = b.sdk.sendCustomMessage(message(item), { triggerTurn });
  // Background sends have no caller to catch failures. The child runner also awaits the original Run.
  void sent.catch((error: unknown) => {
    if (sessions.get(b.id) !== b) return;
    if (b.wakePending === item) b.wakePending = undefined;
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

// Start synchronously: quiet appends precede the one triggering message. Never await a Run
// inside Pi's own boundary handlers (agent_settled defers that Run until all handlers return).
function flush(b: Binding, allowWake: boolean): Promise<void> | undefined {
  const items = batch(b);
  offer(b, items);
  const wake = allowWake && active(b) && items.some(item => item.wake);
  if (wake && b.ctx) b.wakePending = items.at(-1);
  let run: Promise<void> | undefined;
  for (const item of items) {
    const trigger = wake && item === items.at(-1);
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

function boundaryResult(b: Binding, event: TurnEndEvent | AgentBeforeSettleEvent, pending: Receipt[], resume: boolean) {
  if (!pending.length) return;
  offer(b, pending);
  const drafts = pending.map((item): CustomMessageEntryDraft => ({ type: "custom_message", ...message(item) }));
  return { entries: [...event.entries, ...drafts], continue: event.continue || (resume && pending.some(item => item.wake)) };
}

async function beforeSettle(b: Binding, event: AgentBeforeSettleEvent) {
  let pending = batch(b);
  let off: (() => void) | undefined;
  try {
    for (;;) {
      const resume = active(b) && event.outcome === "completed" && !b.pendingInput?.() && !b.ctx?.hasPendingMessages();
      const nested = child(b);
      if (!resume || event.continue || pending.some(item => item.wake) || (!finite(b) && !nested) || !hasUnfinishedJobs(b.id)) {
        return boundaryResult(b, event, pending, resume);
      }
      const changed = new Promise<void>((resolve) => { b.recheck = resolve; });
      if (!off) {
        if (!nested) {
          holders.add(b);
          if (holders.size === 1) {
            process.on("SIGTERM", handleSignal);
            process.on("SIGHUP", handleSignal);
          }
        }
        off = jobRegistry.onChange(() => { if (!hasUnfinishedJobs(b.id)) b.recheck?.(); });
        jobRegistry.setWaiting(b.id, true);
      }
      await changed;
      if (sessions.get(b.id) !== b) return boundaryResult(b, event, pending, false);
      pending = batch(b);
    }
  } finally {
    b.recheck = undefined;
    off?.();
    if (holders.delete(b) && !holders.size) {
      process.off("SIGTERM", handleSignal);
      process.off("SIGHUP", handleSignal);
    }
    if (off && !sessions.get(b.id)?.recheck) jobRegistry.setWaiting(b.id, false);
  }
}

export function registerJobDelivery(pi: ExtensionAPI, stop: () => Promise<unknown>): void {
  stopOnSignal = stop;
  function current(ctx: ExtensionContext) {
    const b = sessions.get(ctx.sessionManager.getSessionId());
    return b?.pi === pi ? b : undefined;
  }
  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    attachSession(id, pi, ctx.mode);
    const b = sessions.get(id)!;
    b.ctx = ctx;
    b.sdk = getDeliverySession(ctx);
    const offCompact = !finite(b) && isRootSession(ctx) ? onCompactionInterrupt(ctx, operation => {
      b.interruptingCompact = operation;
      const done = () => {
        if (sessions.get(id) !== b || b.interruptingCompact !== operation) return;
        b.interruptingCompact = undefined;
        schedule(b);
      };
      void operation.then(done, done);
    }) : undefined;
    const unsubscribe = b.sdk?.subscribe(event => {
      if (sessions.get(id) !== b) return;
      if (event.type === "queue_update") b.recheck?.();
      if (event.type === "agent_start") b.phase = "running";
      if (event.type === "agent_settled") b.phase = undefined;
      if (event.type === "entry_appended" && b.outbox.length && event.entry.type === "custom_message") {
        const { ended } = readBranchJobRecords([event.entry]);
        b.outbox = b.outbox.filter(({ input }) => !input.endedJobIds.length || input.endedJobIds.some(id => !ended.has(id)));
      }
    });
    b.unsubscribe = () => { unsubscribe?.(); offCompact?.(); };
  });
  pi.on("message_end", (event, ctx) => {
    // Unlike input or before_agent_start, this excludes handled prompts and includes delivered steers.
    if (event.message.role !== "user") return;
    const b = current(ctx);
    if (b) resumeJobWake(b.id);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    const b = current(ctx);
    if (!b) return;
    if (b.wakePaused && (finite(b) || child(b))) b.wakePaused = false;
    // Pi queues these before the starting message. The trigger itself is already in flight.
    void flush(b, false);
    b.wakePending = undefined;
  });
  pi.on("turn_end", (event, ctx) => {
    const b = current(ctx);
    // An interrupted step cannot continue. Keep its receipts out of the summary for the post-compact Run.
    if (!b || b.interruptingCompact) return;
    return boundaryResult(b, event, batch(b), active(b) && event.outcome === "completed" && !b.pendingInput?.());
  });
  pi.on("agent_before_settle", (event, ctx) => {
    const b = current(ctx);
    if (b && !b.interruptingCompact) return beforeSettle(b, event);
  });
  pi.on("agent_settled", (event, ctx) => {
    const b = current(ctx);
    if (!b) return;
    // Interrupt the Run, not its jobs. A later custom Run must not silently re-arm delivery.
    if (event.aborted && !b.closing && !b.interruptingCompact) {
      b.wakePaused = true;
      jobRegistry.changed();
    }
    b.phase = "settling";
    schedule(b);
  });
}
