import { AgentSession, DefaultResourceLoader, type ContextWithSystemEvent, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Messages = ContextWithSystemEvent["messages"];
type RequestProjection = (messages: Messages) => Messages;
type SessionContext = Pick<ExtensionContext, "sessionManager">;
type Runner = AgentSession["extensionRunner"];
type ToolGuidelines = Readonly<Record<string, readonly string[]>>;

interface StartDispatch {
  toolGuidelines: ToolGuidelines;
}

interface RunnerObservation {
  dispatch?: StartDispatch;
}

export interface ContextFilePolicy {
  agentDir: string;
  noContextFiles?: boolean;
}

interface SessionBinding {
  session: AgentSession;
  runner?: RunnerObservation;
  projectRequest?: RequestProjection;
  projectionInstalled?: boolean;
}

const BINDINGS = Symbol.for("pi-base.session-bindings");

type SessionPrototype = {
  _bindExtensionCore?: (this: AgentSession, ...args: unknown[]) => void;
  [BINDINGS]?: WeakMap<object, SessionBinding>;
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
  if (prototype[BINDINGS] || typeof bind !== "function") return;
  const bindings = new WeakMap<object, SessionBinding>();
  const observations = new WeakMap<Runner, RunnerObservation>();
  Object.defineProperty(prototype, BINDINGS, { value: bindings });
  prototype._bindExtensionCore = function (...args) {
    let binding = bindings.get(this.sessionManager);
    if (binding?.session !== this) {
      binding = { session: this };
      bindings.set(this.sessionManager, binding);
    }
    const runner = this.extensionRunner;
    if (typeof runner?.emitBeforeAgentStart === "function") {
      let observation = observations.get(runner);
      if (!observation) {
        const state: RunnerObservation = {};
        const emit = runner.emitBeforeAgentStart;
        // Pi clones the options before invoking hooks. Keep only the original guideline reference.
        runner.emitBeforeAgentStart = function (trigger, options) {
          const dispatch = { toolGuidelines: options.toolGuidelines ?? {} };
          state.dispatch = dispatch;
          const clear = () => {
            if (state.dispatch === dispatch) state.dispatch = undefined;
          };
          try {
            const result = emit.call(this, trigger, options);
            void result.then(clear, clear);
            return result;
          } catch (error) {
            clear();
            throw error;
          }
        };
        observations.set(runner, observation = state);
      }
      binding.runner = observation;
    }
    return bind.apply(this, args);
  };
}

function getBinding(ctx: SessionContext): SessionBinding | undefined {
  return sessionPrototype()[BINDINGS]?.get(ctx.sessionManager);
}

export function getStartToolGuidelines(ctx: SessionContext): ToolGuidelines | undefined {
  return getBinding(ctx)?.runner?.dispatch?.toolGuidelines;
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
