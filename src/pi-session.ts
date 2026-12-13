import { AgentSession, DefaultResourceLoader, type ContextWithSystemEvent, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { PI_BASE_MODULE_INSTANCE_MARKER, TASK_TOOL_NAME } from "./subagent/constants.js";

type Messages = ContextWithSystemEvent["messages"];
type RequestProjection = (messages: Messages) => Messages;
type SessionContext = Pick<ExtensionContext, "sessionManager">;
type Runner = AgentSession["extensionRunner"];
type ToolGuidelines = Readonly<Record<string, readonly string[]>>;
type StartSelectedTools = readonly string[];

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
    if (!existingBindings && bindings.get(this.sessionManager)?.session !== this) {
      bindings.set(this.sessionManager, { session: this });
    }
    const runner = this.extensionRunner;
    if (typeof runner?.emitBeforeAgentStart === "function" && !selectedTools.has(runner)
      && this.resourceLoader.getExtensions().extensions.some((extension) => {
        const task = extension.tools.get(TASK_TOOL_NAME)?.definition;
        return task && Object.hasOwn(task, PI_BASE_MODULE_INSTANCE_MARKER);
      })) {
      const emit = runner.emitBeforeAgentStart;
      // Pi serializes runs and clones the options before the first hook. Capture pre-hook snapshots.
      runner.emitBeforeAgentStart = function (trigger, options) {
        if (!existingGuidelines) guidelines.set(runner, options.toolGuidelines);
        selectedTools.set(runner, options.selectedTools ? [...options.selectedTools] : undefined);
        return emit.call(this, trigger, options);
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
