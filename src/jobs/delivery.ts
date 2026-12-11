import type {
  AgentBeforeSettleEvent, CustomMessageEntryDraft, ExtensionAPI, ExtensionContext, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { readJobStart, type JobResultDetails } from "./records.js";
import { jobTable } from "./registry.js";

type SessionMode = ExtensionContext["mode"];
type SessionInput = { customType: string; text: string; endedJobIds: string[] }
  & Partial<Omit<JobResultDetails, "endedJobIds">>;
type InputSource = (sessionId: string) => CustomMessageEntryDraft[];
type HoldVeto = (sessionId: string) => boolean;
interface PendingInput {
  draft: CustomMessageEntryDraft;
  wake: boolean;
  endedJobIds?: string[];
}
interface Binding {
  pi: ExtensionAPI;
  mode: SessionMode;
  ctx?: ExtensionContext;
  outbox: PendingInput[];
  recheck?: () => void;
  wakePending?: boolean;
}

const sessions = new Map<string, Binding>();
const inputSources = new Set<InputSource>();
const holdVetos = new Set<HoldVeto>();
const holders = new Set<Binding>();
let signalStop: Promise<unknown> | undefined;
let stopOnSignal: (() => Promise<unknown>) | undefined;

function handleSignal(): void {
  signalStop ??= stopOnSignal?.().catch((error: unknown) => {
    console.error("Could not stop background jobs on shutdown:", error);
  }).finally(() => { signalStop = undefined; });
}

export function attachSession(sessionId: string, pi: ExtensionAPI, mode: SessionMode): void {
  detachSession(sessionId);
  sessions.set(sessionId, { pi, mode, outbox: [] });
}

export function detachSession(sessionId: string): void {
  const binding = sessions.get(sessionId);
  sessions.delete(sessionId);
  binding?.recheck?.();
}

export function sendToSession(sessionId: string, input: SessionInput, { wake }: { wake: boolean }): void {
  const binding = sessions.get(sessionId);
  if (!binding) return;
  const { customType, text, ...details } = input;
  binding.outbox.push({
    draft: { type: "custom_message", customType, content: text, display: true, details },
    wake, endedJobIds: details.endedJobIds,
  });
  if (binding.recheck) binding.recheck();
  else if (!binding.wakePending && (binding.ctx?.isIdle() ?? true)) flushIdle(sessionId, binding, !isFinite(binding));
}

export function addInputSource(fn: InputSource): () => void {
  inputSources.add(fn);
  return () => { inputSources.delete(fn); };
}

export function addHoldVeto(fn: HoldVeto): () => void {
  holdVetos.add(fn);
  return () => { holdVetos.delete(fn); };
}

export function wakeSession(sessionId: string): void {
  sessions.get(sessionId)?.recheck?.();
}

// Pi reports idle inside agent_settled even after queuing a triggerTurn for after the handlers.
export function hasPendingJobWake(sessionId: string): boolean {
  return sessions.get(sessionId)?.wakePending === true;
}

function isFinite(binding: Binding): boolean {
  return binding.mode === "print" || binding.mode === "json";
}

function canResume(sessionId: string): boolean {
  return jobTable.currentSubagentJob(sessionId)?.state !== "stopping"
    && ![...holdVetos].some((veto) => veto(sessionId));
}

function drain(sessionId: string, binding: Binding, resume: boolean): PendingInput[] {
  const pending = binding.outbox.splice(0);
  if (binding.ctx && pending.some(({ endedJobIds }) => endedJobIds?.length)) {
    // Use the whole branch, not just the portion visible after compaction.
    const starts = new Set(binding.ctx.sessionManager.getBranch().flatMap((entry) => {
      if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
      const start = readJobStart(entry.message.details);
      return start ? [start.id] : [];
    }));
    // A combined receipt is one record: never write it to a branch missing one of its starts.
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i]!.endedJobIds?.some((id) => !starts.has(id))) pending.splice(i, 1);
    }
  }
  if (resume) {
    for (const input of inputSources) {
      for (const draft of input(sessionId)) pending.push({ draft, wake: true });
    }
  }
  return pending;
}

function flushIdle(sessionId: string, binding: Binding, allowWake: boolean): void {
  const resume = canResume(sessionId);
  const pending = drain(sessionId, binding, resume);
  const wake = allowWake && resume && pending.some((input) => input.wake);
  // Persist earlier inputs before starting one run with the final message.
  if (wake && binding.ctx) binding.wakePending = true;
  pending.forEach(({ draft: { type: _type, ...message } }, index) => {
    binding.pi.sendMessage(message, { triggerTurn: wake && index === pending.length - 1 });
  });
}

function boundaryResult(event: TurnEndEvent | AgentBeforeSettleEvent, pending: PendingInput[], resume: boolean) {
  if (pending.length === 0) return undefined;
  return { entries: [...event.entries, ...pending.map(({ draft }) => draft)], continue: event.continue || resume };
}

async function beforeSettle(sessionId: string, binding: Binding, event: AgentBeforeSettleEvent) {
  const pending: PendingInput[] = [];
  try {
    for (;;) {
      if (sessions.get(sessionId) !== binding) return boundaryResult(event, pending, false);
      const resume = canResume(sessionId) && event.outcome !== "aborted";
      pending.push(...drain(sessionId, binding, resume));
      const shouldContinue = resume && pending.some((input) => input.wake);
      if (event.continue || shouldContinue || !resume || !isFinite(binding) || jobTable.owned(sessionId).length === 0) {
        return boundaryResult(event, pending, shouldContinue);
      }

      const changed = new Promise<void>((resolve) => { binding.recheck = resolve; });
      if (!holders.has(binding)) {
        holders.add(binding);
        if (holders.size === 1) {
          process.on("SIGTERM", handleSignal);
          process.on("SIGHUP", handleSignal);
        }
        jobTable.setWaiting(sessionId, true);
      }
      await changed;
    }
  } finally {
    binding.recheck = undefined;
    if (holders.delete(binding)) {
      if (holders.size === 0) {
        process.off("SIGTERM", handleSignal);
        process.off("SIGHUP", handleSignal);
      }
      jobTable.setWaiting(sessionId, false);
    }
  }
}

/** Wire the host boundaries once per extension instance. */
export function registerJobDelivery(pi: ExtensionAPI, stop: () => Promise<unknown>): void {
  stopOnSignal = stop;
  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    attachSession(id, pi, ctx.mode);
    sessions.get(id)!.ctx = ctx;
  });
  pi.on("session_shutdown", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    if (sessions.get(id)?.pi === pi) detachSession(id);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    const binding = sessions.get(ctx.sessionManager.getSessionId());
    if (binding?.pi === pi) binding.wakePending = false;
  });
  pi.on("turn_end", (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const binding = sessions.get(id);
    if (binding?.pi !== pi) return;
    const resume = canResume(id) && event.outcome !== "aborted";
    const pending = drain(id, binding, resume);
    return boundaryResult(event, pending, resume && pending.some(({ wake }) => wake));
  });
  pi.on("agent_before_settle", (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const binding = sessions.get(id);
    if (binding?.pi === pi) return beforeSettle(id, binding, event);
  });
  pi.on("agent_settled", (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const binding = sessions.get(id);
    // Pi defers triggerTurn until after settlement handlers and awaits that run. This is safe
    // even in print/json, unlike starting a run asynchronously once a finite session is idle.
    if (binding?.pi === pi && !binding.wakePending) flushIdle(id, binding, !event.aborted);
  });
}
