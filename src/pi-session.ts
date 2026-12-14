import type { RetryPolicy } from "@earendil-works/pi-ai";
import {
  AgentSession, DefaultResourceLoader, type ContextWithSystemEvent, type CustomMessageEntryDraft,
  type ExtensionAPI, type ExtensionContext, type SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";

import { PI_BASE_MODULE_INSTANCE_MARKER, TASK_TOOL_NAME } from "./subagent/constants.js";

type Messages = ContextWithSystemEvent["messages"];
type RequestProjection = (messages: Messages) => Messages;
type SessionContext = Pick<ExtensionContext, "sessionManager">;
type Runner = AgentSession["extensionRunner"];
type ToolGuidelines = Readonly<Record<string, readonly string[]>>;
type StartSelectedTools = readonly string[];
type StartToolsClamp = (options: { selectedTools: string[] }, before: readonly string[] | undefined) => void;
type CustomMessagePayload = Parameters<AgentSession["sendCustomMessage"]>[0];

export type DeferredCustomMessageDecision =
  | { action: "proceed"; message?: CustomMessagePayload }
  | { action: "drop" };

interface DeferredMessageGateEntry {
  armed: boolean;
  onDeferred: () => DeferredCustomMessageDecision;
}

type PiBaseExtensionRecord = {
  tools: Map<string, { definition?: object }>;
  handlers?: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
};

type ReloadRunner = {
  extensions?: readonly PiBaseExtensionRecord[];
  createContext?: () => ExtensionContext;
};

export interface ContextFilePolicy {
  agentDir: string;
  noContextFiles?: boolean;
}

export type AgentSettlementOutcome =
  | { ok: true }
  | { ok: false; error: unknown };

export interface AgentSettlementFrame {
  readonly token: symbol;
  readonly done: Promise<AgentSettlementOutcome>;
}

export interface AgentSettlementObserver {
  current(): AgentSettlementFrame | undefined;
  dispose(): void;
}

interface ProjectionHandle {
  agent: AgentSession["agent"];
  tryRestore(): boolean;
  deactivate(): void;
}

interface SessionBinding {
  session: AgentSession;
  active?: boolean;
  projectRequest?: RequestProjection;
  projectionHandle?: ProjectionHandle;
  prepareRunCleanup?: () => void;
  clampStartTools?: StartToolsClamp;
  startedRunner?: Runner;
  reloadFallbackCleanup?: () => void;
  deferredGates?: WeakMap<object, DeferredMessageGateEntry>;
  deferredGateCleanup?: () => void;
  beforeWorkingRequestCleanup?: () => void;
  finiteTurnHoldCleanup?: () => void;
  onQueuedCustom?: () => void;
}

type PrepareRunSession = {
  _prepareRun?: (this: AgentSession, ...args: unknown[]) => unknown;
};

const BINDINGS = Symbol.for("pi-base.session-bindings");
const START_TOOL_GUIDELINES = Symbol.for("pi-base.start-tool-guidelines");
const START_SELECTED_TOOLS = Symbol.for("pi-base.start-selected-tools");

type SessionPrototype = {
  _bindExtensionCore?: (this: AgentSession, ...args: unknown[]) => void;
  [BINDINGS]?: WeakMap<object, SessionBinding>;
  [START_TOOL_GUIDELINES]?: WeakMap<Runner, ToolGuidelines | undefined>;
  [START_SELECTED_TOOLS]?: WeakMap<Runner, StartSelectedTools | undefined>;
};

function sessionPrototype(): SessionPrototype {
  return AgentSession.prototype as unknown as SessionPrototype;
}

/**
 * Pi's extension context omits the SDK session's resource loader. Capture the session
 * at core binding (including unbound/headless sessions), without modifying its loader
 * or global defaults. Keep this adapter in one place until Pi exposes the provenance.
 */
export function observePiSessions(): void {
  const prototype = sessionPrototype();
  const bind = prototype._bindExtensionCore;
  if (prototype[START_SELECTED_TOOLS] || typeof bind !== "function") return;
  // Older pi-base instances may already own the binding hook and its live state.
  const existingBindings = prototype[BINDINGS];
  const existingGuidelines = prototype[START_TOOL_GUIDELINES];
  const bindings = existingBindings ?? new WeakMap<object, SessionBinding>();
  const guidelines = existingGuidelines ?? new WeakMap<Runner, ToolGuidelines | undefined>();
  const selectedTools = new WeakMap<Runner, StartSelectedTools | undefined>();
  if (!existingBindings) Object.defineProperty(prototype, BINDINGS, { value: bindings });
  if (!existingGuidelines) Object.defineProperty(prototype, START_TOOL_GUIDELINES, { value: guidelines });
  Object.defineProperty(prototype, START_SELECTED_TOOLS, { value: selectedTools });
  prototype._bindExtensionCore = function (...args) {
    if (!existingBindings) {
      const previous = bindings.get(this.sessionManager);
      if (previous && previous.session !== this) {
        disposeSessionBinding(previous);
      }
      if (previous?.session !== this) {
        const binding: SessionBinding = { session: this, active: true };
        bindings.set(this.sessionManager, binding);
        installPrepareRunCleanup(binding);
        installReloadSessionStartFallback(binding);
        installDeferredCustomMessageGate(binding);
      }
    }
    const sessionManager = this.sessionManager;
    const runner = this.extensionRunner;
    if (typeof runner?.emitBeforeAgentStart === "function" && !selectedTools.has(runner)
      && this.resourceLoader.getExtensions().extensions.some((extension) => {
        const task = extension.tools.get(TASK_TOOL_NAME)?.definition;
        return task && Object.hasOwn(task, PI_BASE_MODULE_INSTANCE_MARKER);
      })) {
      const emit = runner.emitBeforeAgentStart;
      // Pi serializes runs and clones the options before the first hook. Capture pre-hook snapshots
      // and apply any post-hook tool ceiling clamp before Pi builds the request loadout.
      runner.emitBeforeAgentStart = async function (trigger, options) {
        if (!existingGuidelines) guidelines.set(runner, options.toolGuidelines);
        const before = options.selectedTools ? [...options.selectedTools] : undefined;
        selectedTools.set(runner, before);
        const result = await emit.call(this, trigger, options);
        const activeBinding = bindings.get(sessionManager);
        if (
          activeBinding?.active !== false
          && activeBinding?.session.extensionRunner === runner
          && activeBinding.clampStartTools
          && result?.systemPromptOptions
        ) {
          activeBinding.clampStartTools(result.systemPromptOptions, before);
        }
        return result;
      };
      if (!existingGuidelines) guidelines.set(runner, undefined);
      selectedTools.set(runner, undefined);
    }
    return bind.apply(this, args);
  };
}

function getBinding(ctx: SessionContext): SessionBinding | undefined {
  return sessionPrototype()[BINDINGS]?.get(ctx.sessionManager);
}

type SessionEvents = Pick<ExtensionAPI, "on">;
type CloseHandler = (ctx: ExtensionContext, reason: SessionShutdownEvent["reason"] | "dispose") => void | Promise<void>;
const closeHandlers = new WeakMap<SessionEvents, CloseHandler[] | "disposed">();

/** Pi can still emit settlement events after direct SDK disposal invalidates every ctx getter. */
export function isSessionDisposed(pi: SessionEvents): boolean {
  return closeHandlers.get(pi) === "disposed";
}

/** Keep Pi's normal shutdown order. Only a direct, synchronous AgentSession.dispose()
 * skips session_shutdown; release our own resources before that instance invalidates ctx. */
export function onSessionClose(pi: SessionEvents, handler: CloseHandler): void {
  pi.on("session_shutdown", (event, ctx) => handler(ctx, event.reason));
  const handlers = closeHandlers.get(pi);
  if (handlers && handlers !== "disposed") {
    handlers.push(handler);
    return;
  }
  const callbacks = [handler];
  closeHandlers.set(pi, callbacks);
  let restore: (() => void) | undefined;
  pi.on("session_shutdown", () => restore?.());
  pi.on("session_start", (_event, ctx) => {
    restore?.();
    const binding = getBinding(ctx);
    if (!binding || binding.active === false || typeof binding.session.dispose !== "function") return;
    closeHandlers.set(pi, callbacks);
    const { session } = binding;
    const hadOwn = Object.hasOwn(session, "dispose");
    const original = session.dispose;
    const dispose = function (this: AgentSession) {
      if (this === session && restore === cleanup && binding.active !== false) {
        cleanup();
        closeHandlers.set(pi, "disposed");
        const report = (error: unknown) => console.error("Could not clean up disposed session:", error);
        for (const callback of callbacks) {
          try { callback(ctx, "dispose")?.catch(report); }
          catch (error) { report(error); }
        }
      }
      return original.call(this);
    };
    const cleanup = () => {
      restore = undefined;
      if (session.dispose !== dispose) return;
      if (hadOwn) session.dispose = original;
      else delete (session as Partial<AgentSession>).dispose;
    };
    session.dispose = dispose;
    restore = cleanup;
  });
}

export function getSessionRunner(ctx: SessionContext): Runner | undefined {
  return getBinding(ctx)?.session.extensionRunner;
}

export function getStartToolGuidelines(ctx: SessionContext): ToolGuidelines | undefined {
  const runner = getSessionRunner(ctx);
  return runner && sessionPrototype()[START_TOOL_GUIDELINES]?.get(runner);
}

export function getStartSelectedTools(ctx: SessionContext): StartSelectedTools | undefined {
  const runner = getSessionRunner(ctx);
  return runner && sessionPrototype()[START_SELECTED_TOOLS]?.get(runner);
}

/** Only public SDK operations missing from ExtensionContext, scoped to its bound session. */
export function getDeliverySession(ctx: SessionContext): Pick<AgentSession,
  "isStreaming" | "isCompacting" | "waitForIdle" | "subscribe" | "sendCustomMessage" | "abort">
  & { agent: Pick<AgentSession["agent"], "hasQueuedMessages"> } | undefined {
  return getBinding(ctx)?.session;
}

/** Pi's manual compact() aborts the active Run *before* publishing compaction_start.
 * Observe that one entry point on the bound session, never abort() itself. */
export function onCompactionInterrupt(
  ctx: SessionContext,
  listener: (operation: Promise<unknown>) => void,
  wasAlreadyAborted?: () => boolean,
): (() => void) | undefined {
  const session = getBinding(ctx)?.session;
  if (!session || typeof session.compact !== "function") return undefined;
  const hadOwn = Object.hasOwn(session, "compact");
  const original = session.compact;
  let active = true;
  const compact: typeof original = function (this: AgentSession, ...args) {
    if (!active) return original.apply(this, args);
    // An earlier Esc/RPC/before-settle abort may still be unwinding. Compact did not initiate it.
    const interruptsRun = session.isStreaming && !session.agent.signal?.aborted && !wasAlreadyAborted?.();
    const operation = original.apply(this, args);
    if (interruptsRun) listener(operation);
    return operation;
  };
  session.compact = compact;
  return () => {
    if (!active) return;
    active = false;
    if (session.compact === compact) {
      if (hadOwn) session.compact = original;
      else delete (session as Partial<AgentSession>).compact;
    }
  };
}

/**
 * Observe abort() on a bound session without awaiting its return value.
 * Used per-Run while agent_before_settle lacks a host AbortSignal so abort()/dispose()
 * can exit a held wait instead of deadlocking on waitForIdle().
 */
export function onSessionAbort(ctx: SessionContext, listener: () => void): (() => void) | undefined {
  const session = getBinding(ctx)?.session;
  if (!session || typeof session.abort !== "function") return undefined;
  const hadOwn = Object.hasOwn(session, "abort");
  const original = session.abort;
  let active = true;
  const abort: typeof original = function (this: AgentSession, ...args) {
    if (!active) return original.apply(this, args);
    let notified = false;
    const notify = () => {
      if (notified) return;
      notified = true;
      listener();
    };
    try {
      const operation = original.apply(this, args);
      notify();
      return operation;
    } catch (error) {
      notify();
      throw error;
    }
  };
  session.abort = abort;
  return () => {
    if (!active) return;
    active = false;
    if (session.abort === abort) {
      if (hadOwn) session.abort = original;
      else delete (session as Partial<AgentSession>).abort;
    }
  };
}

type SettledSession = {
  _emitAgentSettled?: (this: AgentSession, ...args: unknown[]) => unknown;
};

/**
 * Observe the outer _emitAgentSettled() Promise on a bound session instance so deferred
 * agent_settled wakes reconcile only after the enclosing host settlement chain finishes
 * or rejects. Degrades to undefined when a host version does not expose _emitAgentSettled.
 */
export function observeAgentSettled(ctx: SessionContext): AgentSettlementObserver | undefined {
  const session = getBinding(ctx)?.session as unknown as SettledSession | undefined;
  if (!session || typeof session._emitAgentSettled !== "function") return undefined;
  const hadOwn = Object.hasOwn(session, "_emitAgentSettled");
  const original = session._emitAgentSettled;
  const stack: AgentSettlementFrame[] = [];
  let active = true;

  const wrapped = function (this: AgentSession, ...args: unknown[]): unknown {
    if (!active) return original.apply(this, args);
    let resolveDone!: (outcome: AgentSettlementOutcome) => void;
    const done = new Promise<AgentSettlementOutcome>((resolve) => { resolveDone = resolve; });
    const frame: AgentSettlementFrame = { token: Symbol("agent_settled"), done };
    stack.push(frame);
    let settled = false;
    const finish = (outcome: AgentSettlementOutcome) => {
      if (settled) return;
      settled = true;
      const index = stack.lastIndexOf(frame);
      if (index >= 0) stack.splice(index, 1);
      resolveDone(outcome);
    };

    let operation: unknown;
    try {
      operation = original.apply(this, args);
    } catch (error) {
      finish({ ok: false, error });
      throw error;
    }

    if (operation && typeof (operation as PromiseLike<unknown>).then === "function") {
      void (operation as PromiseLike<unknown>).then(
        () => finish({ ok: true }),
        (error: unknown) => finish({ ok: false, error }),
      );
      return operation;
    }

    finish({ ok: true });
    return operation;
  };

  session._emitAgentSettled = wrapped;

  return {
    current: () => (active ? stack.at(-1) : undefined),
    dispose: () => {
      if (!active) return;
      active = false;
      stack.length = 0;
      if (session._emitAgentSettled === wrapped) {
        if (hadOwn) session._emitAgentSettled = original;
        else delete session._emitAgentSettled;
      }
    },
  };
}

export function onRetryScheduled(ctx: SessionContext, listener: () => void): (() => void) | undefined {
  return getBinding(ctx)?.session.subscribe((event) => {
    if (event.type === "auto_retry_start") listener();
  });
}

export function getSessionRetrySettings(ctx: SessionContext): RetryPolicy | undefined {
  const settings = getBinding(ctx)?.session.settingsManager?.getRetrySettings?.();
  if (
    !settings
    || typeof settings.enabled !== "boolean"
    || typeof settings.maxRetries !== "number"
    || !Number.isFinite(settings.maxRetries)
    || typeof settings.baseDelayMs !== "number"
    || !Number.isFinite(settings.baseDelayMs)
  ) {
    return undefined;
  }
  return settings;
}

export function getContextFilePolicy(ctx: SessionContext): ContextFilePolicy | undefined {
  const loader = getBinding(ctx)?.session.resourceLoader;
  if (!(loader instanceof DefaultResourceLoader)) return undefined;
  // These are runtime fields of Pi's default loader, not part of ResourceLoader's public API.
  const { agentDir, noContextFiles } = loader as unknown as Partial<ContextFilePolicy>;
  if (typeof agentDir === "string" && typeof noContextFiles === "boolean") return { agentDir, noContextFiles };
  return undefined;
}

function clearRequestPromptProjection(binding: SessionBinding): void {
  binding.projectRequest = undefined;
  binding.clampStartTools = undefined;
  if (binding.projectionHandle?.tryRestore()) {
    binding.projectionHandle = undefined;
  }
}

function disposeSessionBinding(binding: SessionBinding): void {
  binding.active = false;
  binding.projectRequest = undefined;
  binding.clampStartTools = undefined;
  binding.projectionHandle?.deactivate();
  binding.projectionHandle = undefined;
  binding.prepareRunCleanup?.();
  binding.prepareRunCleanup = undefined;
  binding.reloadFallbackCleanup?.();
  binding.reloadFallbackCleanup = undefined;
  binding.deferredGateCleanup?.();
  binding.deferredGateCleanup = undefined;
  binding.beforeWorkingRequestCleanup?.();
  binding.beforeWorkingRequestCleanup = undefined;
  binding.finiteTurnHoldCleanup?.();
  binding.finiteTurnHoldCleanup = undefined;
}

type BoundaryCommitSession = {
  _commitBoundaryDrafts?: (drafts: readonly CustomMessageEntryDraft[]) => void;
};

/**
 * Commit custom message drafts onto the bound session branch, refreshing finalized context and
 * emitting entry_appended (via Pi's own boundary commit helper when present, with public fallback).
 */
export function commitCustomMessageDrafts(
  ctx: SessionContext,
  drafts: readonly CustomMessageEntryDraft[],
): boolean {
  if (!drafts.length) return false;
  const session = getBinding(ctx)?.session;
  if (!session) return false;
  const internal = session as unknown as BoundaryCommitSession;
  if (typeof internal._commitBoundaryDrafts === "function") {
    internal._commitBoundaryDrafts(drafts);
    return true;
  }
  for (const draft of drafts) {
    session.sessionManager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
  }
  session.refreshContext();
  return true;
}

/** Flush around Pi's working projection, including virtual-model compaction inside prepareRequest.
 * Install only for an attached delivery. A wrapper retained by another extension becomes inert. */
export function setBeforeWorkingRequestHook(
  ctx: SessionContext,
  hook: (signal?: AbortSignal) => boolean,
): () => void {
  const binding = getBinding(ctx);
  if (!binding?.session.agent || binding.active === false) return () => {};
  binding.beforeWorkingRequestCleanup?.();
  const session = binding.session;
  const agent = session.agent;
  const hadOwn = Object.hasOwn(agent, "prepareRequest");
  const original = agent.prepareRequest;
  let active = true;
  const wrapped: NonNullable<typeof original> = async function (this: typeof agent, request, signal) {
    if (active && !signal?.aborted) hook(signal);
    const result = (await original?.call(this, request, signal)) ?? undefined;
    if (active && !signal?.aborted && hook(signal)) {
      session.refreshContext();
      const projection = session.sessionManager.buildSessionProjection();
      return {
        ...result,
        context: {
          ...(result?.context ?? request.context),
          messages: projection.messages,
        },
      };
    }
    return result;
  };
  agent.prepareRequest = wrapped;
  const cleanup = () => {
    if (!active) return;
    active = false;
    binding.beforeWorkingRequestCleanup = undefined;
    if (agent.prepareRequest === wrapped) {
      if (hadOwn) agent.prepareRequest = original;
      else delete agent.prepareRequest;
    }
  };
  binding.beforeWorkingRequestCleanup = cleanup;
  return cleanup;
}

/**
 * Compose `agent.finishTurn` on a bound finite-mode root session right after Pi's own
 * turn_end boundary finishes (and before agent-core drains follow-up queues), so an active
 * `job_wait` can wait for a target receipt or queued follow-up without an extra bare-tool turn.
 */
export function setFiniteRootTurnHold(
  ctx: SessionContext,
  hold: (decision: { action: "continue" | "end" } | undefined, signal?: AbortSignal) => Promise<void>,
  onQueuedCustom: () => void,
): (() => void) | undefined {
  const binding = getBinding(ctx);
  if (!binding || binding.active === false) return undefined;
  const agent = binding.session.agent;
  if (!agent || typeof agent.finishTurn !== "function") return undefined;
  binding.finiteTurnHoldCleanup?.();
  installDeferredCustomMessageGate(binding);
  binding.onQueuedCustom = onQueuedCustom;
  const hadOwn = Object.hasOwn(agent, "finishTurn");
  const original = agent.finishTurn;
  let active = true;
  const wrapped: NonNullable<typeof original> = async function (this: typeof agent, turn, signal) {
    const decision = (await original.call(this, turn, signal)) ?? undefined;
    if (!active || binding.active === false || signal?.aborted) return decision;
    await hold(decision, signal);
    return decision;
  };
  agent.finishTurn = wrapped;
  const cleanup = () => {
    if (!active) return;
    active = false;
    binding.onQueuedCustom = undefined;
    if (agent.finishTurn === wrapped) {
      if (hadOwn) agent.finishTurn = original;
      else delete agent.finishTurn;
    }
  };
  binding.finiteTurnHoldCleanup = cleanup;
  return () => {
    cleanup();
    if (binding.finiteTurnHoldCleanup === cleanup) binding.finiteTurnHoldCleanup = undefined;
  };
}

type QueueReader = () => Promise<AgentSession["messages"]>;
type LoopFactory = {
  createLoopConfig?: (...args: unknown[]) => { getSteeringMessages?: QueueReader; getFollowUpMessages?: QueueReader };
};

/** Pi's continue() drains both queues after an assistant, but only checks steering
 * after a tool result. A completed job_wait has already yielded: let the first
 * poll of that continuation select a late follow-up if there is no steer.
 * Use Pi's own readers (including queue mode and image handling), never move messages. */
export function resumeQueuedWaitInput(ctx: SessionContext, beforeInput: (signal?: AbortSignal) => void): (() => void) | undefined {
  const binding = getBinding(ctx);
  if (!binding || binding.active === false) return;
  const agent = binding.session.agent;
  const host = agent as unknown as LoopFactory;
  const original = host.createLoopConfig;
  if (typeof original !== "function") return;
  const hadOwn = Object.hasOwn(host, "createLoopConfig");
  let active = true;
  const wrapped: typeof original = function (this: LoopFactory, ...args) {
    const config = original.apply(this, args);
    const { getSteeringMessages, getFollowUpMessages } = config;
    if (!active || !getSteeringMessages || !getFollowUpMessages || !agent.hasQueuedMessages()
      || agent.state.messages.at(-1)?.role === "assistant") return config;
    let firstPoll = true;
    return {
      ...config,
      async getSteeringMessages() {
        if (!firstPoll) return getSteeringMessages.call(config);
        firstPoll = false;
        const steer = await getSteeringMessages.call(config);
        if (!active || binding.active === false || agent.signal?.aborted) return steer;
        const input = steer.length ? steer : await getFollowUpMessages.call(config);
        // The next message_start must follow, not precede, the already available receipts.
        if (input.length && active) beforeInput(agent.signal);
        return input;
      },
    };
  };
  host.createLoopConfig = wrapped;
  return () => {
    active = false;
    if (host.createLoopConfig !== wrapped) return;
    if (hadOwn) host.createLoopConfig = original;
    else delete host.createLoopConfig;
  };
}

function installDeferredCustomMessageGate(binding: SessionBinding): void {
  if (binding.deferredGateCleanup) return;
  const session = binding.session;
  if (typeof session.sendCustomMessage !== "function") return;
  const hadOwn = Object.hasOwn(session, "sendCustomMessage");
  const original = session.sendCustomMessage;
  const gates = binding.deferredGates ?? new WeakMap<object, DeferredMessageGateEntry>();
  binding.deferredGates = gates;
  let active = true;
  const wrapped: typeof original = function (this: AgentSession, message, options) {
    if (!active || !message || typeof message !== "object") {
      return original.call(this, message, options);
    }
    const entry = gates.get(message);
    if (!entry) {
      const sent = original.call(this, message, options);
      // Unlike user input, Pi's streaming custom messages go straight to agent-core
      // and never emit queue_update. Only signal a recheck; the queue remains Pi's.
      if (binding.onQueuedCustom && this.agent.hasQueuedMessages()) binding.onQueuedCustom();
      return sent;
    }
    if (!entry.armed) {
      entry.armed = true;
      return original.call(this, message, options);
    }
    gates.delete(message);
    const decision = entry.onDeferred();
    if (decision.action === "drop") return Promise.resolve();
    return original.call(this, decision.message ?? message, options);
  };
  session.sendCustomMessage = wrapped;
  binding.deferredGateCleanup = () => {
    if (!active) return;
    active = false;
    if (session.sendCustomMessage === wrapped) {
      if (hadOwn) session.sendCustomMessage = original;
      else delete (session as Partial<AgentSession>).sendCustomMessage;
    }
  };
}

/**
 * Re-validate a triggerTurn custom message deferred inside Pi's _emitAgentSettled loop
 * right before Pi's deferred callback invokes sendCustomMessage -> _startRun.
 */
export function registerDeferredWakeGate(
  ctx: SessionContext,
  message: CustomMessagePayload,
  onDeferred: () => DeferredCustomMessageDecision,
): void {
  const binding = getBinding(ctx);
  if (!binding || binding.active === false) return;
  installDeferredCustomMessageGate(binding);
  binding.deferredGates?.set(message, { armed: false, onDeferred });
}

async function emitPiBaseReloadStart(session: AgentSession): Promise<void> {
  const runner = session.extensionRunner as unknown as ReloadRunner | undefined;
  if (!runner || !Array.isArray(runner.extensions) || typeof runner.createContext !== "function") return;
  const ctx = runner.createContext();
  for (const ext of runner.extensions) {
    const task = ext.tools.get(TASK_TOOL_NAME)?.definition;
    if (!task || !Object.hasOwn(task, PI_BASE_MODULE_INSTANCE_MARKER)) continue;
    const handlers = ext.handlers?.get("session_start");
    if (!handlers?.length) continue;
    for (const handler of [...handlers]) {
      await handler({ type: "session_start", reason: "reload" }, ctx);
    }
  }
}

function installReloadSessionStartFallback(binding: SessionBinding): void {
  if (binding.reloadFallbackCleanup) return;
  const session = binding.session;
  if (typeof session.reload !== "function") return;
  const hadOwn = Object.hasOwn(session, "reload");
  const original = session.reload;
  let active = true;
  const wrapped: typeof original = async function (this: AgentSession, ...args) {
    if (!active) return original.apply(this, args);
    const hadStarted = binding.startedRunner !== undefined && binding.startedRunner === this.extensionRunner;
    const result = await original.apply(this, args);
    // Pi 1.2.0 skips emitting session_start on reload() when bindExtensions() only passed { mode }.
    // Replay only pi-base's own session_start(reload) handlers if reload created a new runner without starting it.
    if (active && binding.active !== false && hadStarted && binding.startedRunner !== this.extensionRunner) {
      await emitPiBaseReloadStart(this);
    }
    return result;
  };
  session.reload = wrapped;
  binding.reloadFallbackCleanup = () => {
    if (!active) return;
    active = false;
    if (session.reload === wrapped) {
      if (hadOwn) session.reload = original;
      else delete (session as Partial<AgentSession>).reload;
    }
  };
}

export function markSessionStartSeen(ctx: SessionContext): void {
  const binding = getBinding(ctx);
  if (!binding || binding.active === false) return;
  binding.startedRunner = binding.session.extensionRunner;
}

export function setStartToolsClamp(ctx: SessionContext, clamp?: StartToolsClamp): void {
  const binding = getBinding(ctx);
  if (!binding || binding.active === false) return;
  binding.clampStartTools = clamp;
}

function installPrepareRunCleanup(binding: SessionBinding): void {
  if (binding.prepareRunCleanup) return;
  const session = binding.session as unknown as PrepareRunSession;
  if (typeof session._prepareRun !== "function") return;
  const hadOwn = Object.hasOwn(session, "_prepareRun");
  const original = session._prepareRun;
  let active = true;
  const wrapped = function (this: AgentSession, ...args: unknown[]): unknown {
    if (!active) return original.apply(this, args);
    // Clear any stale projection before preparing a run and whenever preparation fails
    // before Pi enters the run's finally/agent_settled cleanup path.
    clearRequestPromptProjection(binding);
    let operation: unknown;
    try {
      operation = original.apply(this, args);
    } catch (error) {
      clearRequestPromptProjection(binding);
      throw error;
    }
    if (operation && typeof (operation as PromiseLike<unknown>).then === "function") {
      return Promise.resolve(operation).catch((error) => {
        if (active) clearRequestPromptProjection(binding);
        throw error;
      });
    }
    return operation;
  };
  session._prepareRun = wrapped;
  binding.prepareRunCleanup = () => {
    if (!active) return;
    active = false;
    if (session._prepareRun === wrapped) {
      if (hadOwn) session._prepareRun = original;
      else delete session._prepareRun;
    }
  };
}

export function setRequestPromptProjection(ctx: SessionContext, projectRequest?: RequestProjection): void {
  const binding = getBinding(ctx);
  if (!binding || binding.active === false) return;
  if (!projectRequest) {
    clearRequestPromptProjection(binding);
    return;
  }
  installPrepareRunCleanup(binding);
  binding.projectRequest = projectRequest;
  const agent = binding.session.agent;
  if (binding.projectionHandle?.agent === agent) return;
  if (binding.projectionHandle) {
    binding.projectionHandle.deactivate();
    binding.projectionHandle = undefined;
  }

  const hadOwn = Object.hasOwn(agent, "transformContext");
  const original = agent.transformContext;
  let active = true;
  // Run after the host has filtered hidden tool declarations and processed extension context hooks.
  const wrapped: NonNullable<typeof original> = async function (this: typeof agent, messages, signal) {
    const projected = original ? await original.call(this, messages, signal) : messages;
    if (!active || binding.active === false || !binding.projectRequest) return projected;
    return binding.projectRequest(projected);
  };
  const tryRestore = (): boolean => {
    if (agent.transformContext !== wrapped) return false;
    active = false;
    if (hadOwn) agent.transformContext = original;
    else delete agent.transformContext;
    return true;
  };
  const deactivate = (): void => {
    active = false;
    tryRestore();
  };
  agent.transformContext = wrapped;
  binding.projectionHandle = { agent, tryRestore, deactivate };
}
