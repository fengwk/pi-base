import { AsyncLocalStorage } from "node:async_hooks";
import { AgentSession, DefaultResourceLoader, type ContextWithSystemEvent, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { PI_BASE_MODULE_INSTANCE_MARKER, TASK_TOOL_NAME } from "./subagent/constants.js";

type Messages = ContextWithSystemEvent["messages"];
type RequestProjection = (messages: Messages) => Messages;
type SessionContext = Pick<ExtensionContext, "sessionManager">;
type Runner = AgentSession["extensionRunner"];
type ToolGuidelines = Readonly<Record<string, readonly string[]>>;

export interface ContextFilePolicy {
  agentDir: string;
  noContextFiles?: boolean;
}

interface SessionBinding {
  session: AgentSession;
  projectRequest?: RequestProjection;
  projectionInstalled?: boolean;
}

const BINDINGS = Symbol.for("pi-base.session-bindings");
const START_TOOL_GUIDELINES = Symbol.for("pi-base.start-tool-guidelines");

type SessionPrototype = {
  _bindExtensionCore?: (this: AgentSession, ...args: unknown[]) => void;
  [BINDINGS]?: WeakMap<object, SessionBinding>;
  [START_TOOL_GUIDELINES]?: WeakMap<Runner, ToolGuidelines | undefined>;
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
  if (prototype[START_TOOL_GUIDELINES] || typeof bind !== "function") return;
  // Older pi-base instances may already own the binding hook and its live state.
  const existingBindings = prototype[BINDINGS];
  const bindings = existingBindings ?? new WeakMap<object, SessionBinding>();
  const snapshots = new WeakMap<Runner, ToolGuidelines | undefined>();
  if (!existingBindings) Object.defineProperty(prototype, BINDINGS, { value: bindings });
  Object.defineProperty(prototype, START_TOOL_GUIDELINES, { value: snapshots });
  prototype._bindExtensionCore = function (...args) {
    if (!existingBindings && bindings.get(this.sessionManager)?.session !== this) {
      bindings.set(this.sessionManager, { session: this });
    }
    const runner = this.extensionRunner;
    if (typeof runner?.emitBeforeAgentStart === "function" && !snapshots.has(runner)
      && this.resourceLoader.getExtensions().extensions.some((extension) => {
        const task = extension.tools.get(TASK_TOOL_NAME)?.definition;
        return task && Object.hasOwn(task, PI_BASE_MODULE_INSTANCE_MARKER);
      })) {
      const emit = runner.emitBeforeAgentStart;
      // Pi serializes runs and clones the options before the first hook. Keep only the guideline reference.
      runner.emitBeforeAgentStart = function (trigger, options) {
        snapshots.set(runner, options.toolGuidelines);
        return emit.call(this, trigger, options);
      };
      snapshots.set(runner, undefined);
    }
    return bind.apply(this, args);
  };
}

function getBinding(ctx: SessionContext): SessionBinding | undefined {
  return sessionPrototype()[BINDINGS]?.get(ctx.sessionManager);
}

export function getStartToolGuidelines(ctx: SessionContext): ToolGuidelines | undefined {
  const runner = getBinding(ctx)?.session.extensionRunner;
  return runner && sessionPrototype()[START_TOOL_GUIDELINES]?.get(runner);
}

/** Only public SDK operations missing from ExtensionContext, scoped to its bound session. */
export function getDeliverySession(ctx: SessionContext): Pick<AgentSession,
  "isStreaming" | "isCompacting" | "waitForIdle" | "subscribe" | "sendCustomMessage" | "abort"> | undefined {
  return getBinding(ctx)?.session;
}

/** Pi's manual compact() aborts the active Run *before* publishing compaction_start.
 * Observe that one entry point on the bound session, never abort() itself. */
export function onCompactionInterrupt(ctx: SessionContext, listener: (operation: Promise<unknown>) => void): (() => void) | undefined {
  const session = getBinding(ctx)?.session;
  if (!session) return;
  const original = session.compact;
  const compact: typeof original = (...args) => {
    // An earlier Esc/RPC abort may still be unwinding the stream. Compact did not initiate it.
    const interruptsRun = session.isStreaming && !session.agent.signal?.aborted;
    const operation = original.call(session, ...args);
    if (interruptsRun) listener(operation);
    return operation;
  };
  session.compact = compact;
  return () => { if (session.compact === compact) session.compact = original; };
}

export function onRetryScheduled(ctx: SessionContext, listener: () => void): (() => void) | undefined {
  return getBinding(ctx)?.session.subscribe((event) => {
    if (event.type === "auto_retry_start") listener();
  });
}

export function getContextFilePolicy(ctx: SessionContext): ContextFilePolicy | undefined {
  const loader = getBinding(ctx)?.session.resourceLoader;
  if (!(loader instanceof DefaultResourceLoader)) return undefined;
  // These are runtime fields of Pi's default loader, not part of ResourceLoader's public API.
  const { agentDir, noContextFiles } = loader as unknown as Partial<ContextFilePolicy>;
  if (typeof agentDir === "string" && typeof noContextFiles === "boolean") return { agentDir, noContextFiles };
  return undefined;
}

const sdkResumeScope = new AsyncLocalStorage<object>();
const switchingSdkSessions = new WeakSet<object>();

/** Pi 1.8 reads the destination directory from the outgoing manager, not the SDK profile. */
export async function withSdkResumeDir<T>(
  manager: SessionContext["sessionManager"],
  resolveDirectory: ((preview?: boolean) => string) | undefined,
  resume: () => Promise<T>,
): Promise<T> {
  const getCustomDir = "getCustomSessionDir" in manager ? manager.getCustomSessionDir : undefined;
  // Older hosts already use the selected file's parent directory and do not have this accessor.
  if (!resolveDirectory || typeof getCustomDir !== "function") return resume();
  if (switchingSdkSessions.has(manager)) throw new Error("A session switch is already in progress");
  // Reject an unusable destination before handing control to Pi's fatal-error path.
  resolveDirectory(true);

  const property = "getCustomSessionDir";
  const original = Object.getOwnPropertyDescriptor(manager, property);
  const scope = {};
  // Scope the override to this switch, so other calls on this manager, and other SDK profiles
  // in the same process, keep their own directory. Do not change Pi's directory fields or env.
  Object.defineProperty(manager, property, {
    configurable: true,
    value: () => sdkResumeScope.getStore() === scope ? resolveDirectory() : getCustomDir.call(manager),
  });
  switchingSdkSessions.add(manager);
  try {
    return await sdkResumeScope.run(scope, resume);
  } finally {
    if (original) Object.defineProperty(manager, property, original);
    else Reflect.deleteProperty(manager, property);
    switchingSdkSessions.delete(manager);
  }
}

export function setRequestPromptProjection(ctx: SessionContext, projectRequest?: RequestProjection): void {
  const binding = getBinding(ctx);
  if (!binding) return;
  binding.projectRequest = projectRequest;
  if (!projectRequest || binding.projectionInstalled) return;

  const agent = binding.session.agent;
  const transform = agent.transformContext;
  // Run after the host has filtered hidden tool declarations and processed extension context hooks.
  agent.transformContext = async (messages, signal) => {
    const projected = transform ? await transform(messages, signal) : messages;
    return binding.projectRequest ? binding.projectRequest(projected) : projected;
  };
  binding.projectionInstalled = true;
}
