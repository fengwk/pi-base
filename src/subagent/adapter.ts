import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager,
  type AgentSession, type CreateAgentSessionOptions, type ExtensionContext, type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { AGENT_STATE_ENTRY, beginSubagentSwitch, type AgentRuntimeConfig } from "../agent-support.js";
import type { ContextFilePolicy } from "../pi-session.js";
import { PI_BASE_MODULE_INSTANCE_MARKER, TASK_TOOL_NAME } from "./constants.js";
import { DEPTH_ENTRY, ROOT_SESSION_ENTRY, readRootSessionId, rootSessionEntryData } from "./depth.js";
import { hasActiveJobWait } from "../jobs/delivery.js";
import { JOB_RESULT_MESSAGE } from "../jobs/records.js";
import { JOB_WAIT_TOOL_NAME } from "../schemas/jobs.js";
import { collectFromMessages, record } from "./monitor.js";
import { createLiveViewSource, findSubagentSessionPath, readPersistedAgentType, subagentSessionDir } from "./session-view.js";
import type { SubagentSession, SubagentSessionFactory } from "./runner.js";
import type { Append } from "./steer.js";

export const PI_BASE_MODULE_INSTANCE_TOKEN = Object.freeze({});
const RESUME_ROLLBACK_ENTRY = "pi-base-subagent-resume-rollback";
const extensionPath = resolve(fileURLToPath(new URL("../../index.ts", import.meta.url)));

/** Instance-local Pi seams. Both ordinary and restarted Runs commit against the canonical session. */
export function adaptChild(session: AgentSession, cwd: string, agentType: string,
  shutdown: () => Promise<void>, switchAgent?: SubagentSession["switchAgent"],
  onCommit?: () => void): SubagentSession {
  const { agent, sessionManager: manager } = session;
  const sessionId = manager.getSessionId();
  const view = createLiveViewSource(session, cwd);
  const finish = agent.finishTurn, prepare = agent.prepareRequest;
  let step: Parameters<NonNullable<SubagentSession["setStep"]>>[0] | undefined;
  let fail: ((error: unknown) => void) | undefined;
  let ending = false;
  let failure: unknown;
  let disposed = false;
  // A withdrawn steer can leave a committed receipt or a tool result without its next request.
  // Only a real request (guard below), not a provisional role switch, consumes those results.
  let unread = false;
  const offReceipt = session.subscribe(event => {
    const entry = event.type === "entry_appended" && event.entry.type === "custom_message" ? event.entry
      : event.type === "message_end" && event.message.role === "custom" ? event.message : undefined;
    if (entry?.customType !== JOB_RESULT_MESSAGE || !record(entry.details)) return;
    if (!entry.details.reason || entry.details.cause === "jobs_panel") unread = true;
  });
  const append: Append = (type, content, details) => manager.appendCustomMessageEntry(type, content, true, details);
  function refresh() {
    session.refreshContext();
    view.refresh();
  }
  const finishTurn: typeof finish = async (input, signal) => {
    const decision = await finish?.call(agent, input, signal);
    if (signal?.aborted || !step) return decision || undefined;
    const waiting = hasActiveJobWait(sessionId);
    const singleSuccessfulWait = input.toolResults.length === 1
      && input.toolResults[0]?.toolName === JOB_WAIT_TOOL_NAME
      && !input.toolResults[0]?.isError
      && record(input.toolResults[0]?.details)
      && Array.isArray((input.toolResults[0]!.details as Record<string, unknown>).waitFor);
    try {
      const action = step(append, { yieldedWait: waiting || singleSuccessfulWait });
      if (action === "continue") refresh();
      if (action === "end") {
        ending = true;
        if (input.toolResults.length) unread = true;
      }
      if (action) return { action };
      return unread && !waiting ? { action: "continue" } : decision || undefined;
    } catch (error) {
      // Pi may convert adapter errors to messages; preserve the original failure for the runner.
      failure = error;
      fail?.(error);
      ending = true;
      return { action: "end" };
    }
  };
  agent.finishTurn = finishTurn;
  const guard: NonNullable<typeof prepare> = async (request, signal) => {
    if (ending) {
      failure ??= Error("Pi continued the old role after a requested Run boundary.");
      fail?.(failure);
      agent.abort();
      throw failure;
    }
    unread = false;
    const prepared = (await prepare!.call(agent, request, signal)) ?? undefined;
    unread = false;
    return prepared;
  };
  agent.prepareRequest = guard;

  async function run(canEnter: () => boolean, commit: () => boolean, text?: string) {
    const marker = `pi-base-trigger-${randomUUID()}`;
    const original = agent.prompt;
    let entered = false, committed = false;
    ending = false;
    const withdrawn = Error("Subagent input withdrawn.");
    const prompt: typeof original = function (messages) {
      if (agent.prompt === prompt) agent.prompt = original;
      if (!canEnter()) throw withdrawn;
      if (!Array.isArray(messages)) throw Error("Expected prepared Pi messages.");
      const rest = messages.filter(m => m.role !== "custom" || m.customType !== marker);
      if (text === undefined && rest.length !== messages.length - 1) throw Error("Missing or duplicate child trigger.");
      entered = true;
      return agent.prompt(rest);
    };
    const first: typeof guard = (request, signal) => {
      // Pi copies the function into its loop config. Restoring the instance method alone
      // won't prevent later tool steps in this same Run from consuming the steer again.
      if (committed) return guard(request, signal);
      if (agent.prepareRequest === first) agent.prepareRequest = guard;
      try {
        if (!entered || signal?.aborted || !canEnter() || !commit()) throw withdrawn;
        committed = true;
        if (text === undefined) refresh();
      } catch (error) {
        if (error !== withdrawn) { failure = error; fail?.(error); }
        agent.abort();
        throw error;
      }
      return guard(request, signal);
    };
    agent.prompt = prompt;
    agent.prepareRequest = first;
    try {
      if (text === undefined) {
        await session.sendCustomMessage({ customType: marker, content: "", display: false }, { triggerTurn: true });
      } else await session.prompt(text, { expandPromptTemplates: false });
    } catch (error) {
      if (error !== withdrawn) throw error;
    } finally {
      if (agent.prompt === prompt) agent.prompt = original;
      if (agent.prepareRequest === first) agent.prepareRequest = guard;
    }
    ending = false;
    if (failure) throw failure;
    if (!committed && canEnter()) throw Error("Subagent prompt did not enter the conversation.");
  }

  let baseline: Set<string> | undefined;
  const fresh = () => manager.getBranch().filter(entry => !baseline?.has(entry.id));
  return {
    sessionId, agentType,
    setStep: (callback, onFailure) => { step = callback; fail = onFailure; },
    switchAgent: switchAgent ?? (type => beginSubagentSwitch(sessionId, type)),
    async prompt(text, onEntered, canEnter = () => true) {
      const previous = new Set(manager.getBranch().map(entry => entry.id));
      baseline ??= previous;
      await run(canEnter, () => {
        if (!manager.getBranch().some(entry => !previous.has(entry.id) && entry.type === "message" && entry.message.role === "user")) throw Error("No new user entry was persisted.");
        onEntered();
        onCommit?.();
        return true;
      }, text);
    },
    reenter: (canEnter, commit) => run(canEnter, () => commit(append)),
    collect() {
      if (failure) throw failure;
      return collectFromMessages(fresh().flatMap(entry => entry.type === "message" ? [entry.message] : []));
    },
    hasUnreadResults: () => unread && !hasActiveJobWait(sessionId),
    pending: () => !session.isIdle || session.pendingMessageCount > 0,
    subscribe: listener => session.subscribe(listener),
    view: view.source,
    abort: () => session.abort(),
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (agent.finishTurn === finishTurn) agent.finishTurn = finish;
      if (agent.prepareRequest === guard) agent.prepareRequest = prepare;
      offReceipt();
      view.dispose();
      await shutdown();
    },
  };
}

export interface RealSubagentFactoryOptions {
  getContextFilePolicy?: (ctx: ExtensionContext) => ContextFilePolicy | undefined;
  resolveAgentRuntimeConfig?: (agentType: string) => AgentRuntimeConfig | undefined;
  resolveModelMaxRetries?: (cwd: string) => number | undefined;
}

function readLastCustomData<T>(
  entries: readonly SessionEntry[],
  customType: string,
  extract: (data: Record<string, unknown>) => T | undefined,
): T | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "custom" && entry.customType === customType && record(entry.data)) {
      const value = extract(entry.data);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

export function createRealSubagentFactory(options: RealSubagentFactoryOptions = {}): SubagentSessionFactory {
  async function build(ctx: ExtensionContext, sm: SessionManager, type: string, depth: number, resume: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const config = options.resolveAgentRuntimeConfig?.(type);
    let model = ctx.model;
    if (config?.model) {
      const { provider, modelId } = config.model;
      model = ctx.modelRegistry.find(provider, modelId);
      if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) throw Error(`Agent "${type}": model ${provider}/${modelId} is unavailable or has no configured auth.`);
    }
    const policy = options.getContextFilePolicy?.(ctx);
    const agentDir = policy?.agentDir ?? getAgentDir();
    const settingsManager = SettingsManager.create(ctx.cwd, agentDir);
    settingsManager.setProjectTrusted(ctx.isProjectTrusted());
    const maxRetries = options.resolveModelMaxRetries?.(ctx.cwd);
    if (maxRetries !== undefined) settingsManager.applyOverrides({ retry: { maxRetries } });
    const resourceLoader = new DefaultResourceLoader({
      cwd: ctx.cwd, agentDir, settingsManager,
      ...(policy?.noContextFiles ? { noContextFiles: true } : {}),
      extensionFactories: [
        { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
        { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
        { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
      ],
    });
    await resourceLoader.reload();
    signal?.throwIfAborted();
    const priorBranch = resume ? sm.getBranch() : [];
    const priorEntries = resume ? (typeof sm.getEntries === "function" ? sm.getEntries() : priorBranch) : [];
    const priorLeafId = resume
      ? (typeof sm.getLeafId === "function" ? sm.getLeafId() : priorBranch.at(-1)?.id ?? null)
      : null;
    const priorContext = resume ? sm.buildSessionContext() : undefined;
    const existing = Boolean(resume && priorContext && priorContext.messages.length > 0);
    const priorAgentType = resume ? readPersistedAgentType(priorBranch) : undefined;
    const priorDepth = readLastCustomData<number>(priorEntries, DEPTH_ENTRY, data =>
      typeof data.depth === "number" && Number.isInteger(data.depth) ? data.depth : undefined);
    const priorRoot = readLastCustomData<string>(priorEntries, ROOT_SESSION_ENTRY, data =>
      typeof data.rootSessionId === "string" && data.rootSessionId.trim() ? data.rootSessionId.trim() : undefined);
    const modelRuntime = (ctx.modelRegistry as unknown as { runtime?: CreateAgentSessionOptions["modelRuntime"] })?.runtime;
    const { session, extensionsResult } = await createAgentSession({
      cwd: ctx.cwd, agentDir, resourceLoader, sessionManager: sm, model, thinkingLevel: config?.thinkingLevel,
      ...(modelRuntime ? { modelRuntime } : {}), settingsManager,
    });
    let binding = false;
    let provisionalActive = false;
    let startupCommitted = false;
    let provisionalAgentPersisted = false;
    let offSystemTag: (() => void) | undefined;
    const rawGetEntries = typeof sm.getEntries === "function" ? sm.getEntries.bind(sm) : undefined;
    const rawGetBranch = sm.getBranch.bind(sm);

    function clearProvisional() {
      offSystemTag?.();
      offSystemTag = undefined;
      if (!provisionalActive) return;
      provisionalActive = false;
      if (rawGetEntries) sm.getEntries = rawGetEntries;
      sm.getBranch = rawGetBranch;
    }

    function restorePriorSelection() {
      if (!resume || startupCommitted) return;
      const currentLeafId = typeof sm.getLeafId === "function"
        ? sm.getLeafId()
        : (rawGetBranch().at(-1)?.id ?? null);
      const entriesBefore = rawGetEntries ? rawGetEntries() : rawGetBranch();
      const leafAdvanced = currentLeafId !== priorLeafId;
      if (!leafAdvanced && entriesBefore.length === priorEntries.length) return;

      if (leafAdvanced) {
        // Append-only branch rewind: point the active leaf back to priorLeafId and append a
        // rollback marker so reopening never replays uncommitted prompts or truncates .jsonl.
        if (priorLeafId !== null) sm.branch(priorLeafId);
        else sm.resetLeaf();
        sm.appendCustomEntry(RESUME_ROLLBACK_ENTRY, {
          reason: "uncommitted_resume",
          ...(currentLeafId ? { fromLeafId: currentLeafId } : {}),
        });
      }

      const entries = rawGetEntries ? rawGetEntries() : rawGetBranch();
      if (priorAgentType && readPersistedAgentType(entries) !== priorAgentType) {
        sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: priorAgentType });
      }
      const currentDepth = readLastCustomData<number>(entries, DEPTH_ENTRY, data =>
        typeof data.depth === "number" && Number.isInteger(data.depth) ? data.depth : undefined);
      if (priorDepth !== undefined && currentDepth !== priorDepth) {
        sm.appendCustomEntry(DEPTH_ENTRY, { depth: priorDepth });
      }
      const currentRoot = readLastCustomData<string>(entries, ROOT_SESSION_ENTRY, data =>
        typeof data.rootSessionId === "string" && data.rootSessionId.trim() ? data.rootSessionId.trim() : undefined);
      if (priorRoot && currentRoot !== priorRoot) {
        sm.appendCustomEntry(ROOT_SESSION_ENTRY, rootSessionEntryData(priorRoot));
      }
    }

    async function shutdown() {
      let emitError: unknown;
      let restoreError: unknown;
      try {
        if (binding) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } catch (error) {
        emitError = error;
      } finally {
        clearProvisional();
        try {
          restorePriorSelection();
        } catch (error) {
          restoreError = error;
        }
        session.dispose();
      }
      if (emitError !== undefined && restoreError !== undefined) {
        throw new AggregateError(
          [emitError, restoreError],
          `${emitError instanceof Error ? emitError.message : String(emitError)}; ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
        );
      }
      if (restoreError !== undefined) throw restoreError;
      if (emitError !== undefined) throw emitError;
    }
    try {
      signal?.throwIfAborted();
      // Path alone cannot distinguish a stale Jiti module and its disconnected registries.
      if (!extensionsResult.extensions.some(extension => {
        const definition = extension.tools.get(TASK_TOOL_NAME)?.definition as unknown as Record<PropertyKey, unknown> | undefined;
        return resolve(extension.resolvedPath) === extensionPath && definition?.[PI_BASE_MODULE_INSTANCE_MARKER] === PI_BASE_MODULE_INSTANCE_TOKEN;
      })) throw Error(`Cannot start the subagent because its resource loader did not reuse this pi-base module instance (${extensionPath}). ` +
        "Child sessions do not inherit source-only `pi -e` loading.");
      const root = readRootSessionId(ctx);
      let onCommit: (() => void) | undefined;
      if (!resume) {
        sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: type });
        sm.appendCustomEntry(DEPTH_ENTRY, { depth });
        if (root) sm.appendCustomEntry(ROOT_SESSION_ENTRY, rootSessionEntryData(root));
      } else {
        const timestamp = new Date().toISOString();
        const makeProvisionalEntries = (parentId: string | null) => {
          const entries: SessionEntry[] = [];
          let prev = parentId;
          const push = (customType: string, data: unknown) => {
            const id = `pi-base-provisional-${customType}`;
            entries.push({ type: "custom", customType, data, id, parentId: prev, timestamp } as SessionEntry);
            prev = id;
          };
          push(AGENT_STATE_ENTRY, { name: type });
          push(DEPTH_ENTRY, { depth });
          if (root) push(ROOT_SESSION_ENTRY, rootSessionEntryData(root));
          return entries;
        };
        provisionalActive = true;
        if (rawGetEntries) {
          sm.getEntries = () => {
            const base = rawGetEntries();
            return provisionalActive ? [...base, ...makeProvisionalEntries(sm.getLeafId?.() ?? base.at(-1)?.id ?? null)] : base;
          };
        }
        sm.getBranch = (fromId?: string) => {
          const base = rawGetBranch(fromId);
          if (!provisionalActive || (fromId !== undefined && fromId !== sm.getLeafId?.())) return base;
          return [...base, ...makeProvisionalEntries(base.at(-1)?.id ?? null)];
        };
        onCommit = () => {
          if (startupCommitted) return;
          clearProvisional();
          if (!provisionalAgentPersisted) {
            sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: type });
            provisionalAgentPersisted = true;
          }
          sm.appendCustomEntry(DEPTH_ENTRY, { depth });
          if (existing && config?.model) {
            const current = sm.buildSessionContext().model;
            if (!current || current.provider !== config.model.provider || current.modelId !== config.model.modelId) {
              sm.appendModelChange(config.model.provider, config.model.modelId);
            }
          }
          if (existing && config?.thinkingLevel) {
            const branch = rawGetBranch();
            const lastThinking = [...branch].reverse().find(entry => entry.type === "thinking_level_change");
            if (!lastThinking || lastThinking.thinkingLevel !== config.thinkingLevel) {
              sm.appendThinkingLevelChange(config.thinkingLevel);
            }
          }
          if (root) sm.appendCustomEntry(ROOT_SESSION_ENTRY, rootSessionEntryData(root));
          startupCommitted = true;
        };
      }
      binding = true;
      await session.bindExtensions({});
      if (resume) {
        offSystemTag = session.subscribe(event => {
          if (startupCommitted || provisionalAgentPersisted) return;
          if (event.type !== "message_end" || event.message.role !== "system") return;
          if (type !== priorAgentType) {
            sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: type });
            provisionalAgentPersisted = true;
          }
        });
      }
      return adaptChild(session, ctx.cwd, type, shutdown, undefined, onCommit);
    } catch (error) {
      try {
        await shutdown();
      } catch (shutdownError) {
        throw new AggregateError(
          [error, shutdownError],
          `${error instanceof Error ? error.message : String(error)}; Cleanup failed: ${shutdownError instanceof Error ? shutdownError.message : String(shutdownError)}`,
        );
      }
      throw error;
    }
  }
  return {
    async spawn({ ctx, agentType, childDepth, signal }) {
      return build(ctx, SessionManager.create(ctx.cwd, subagentSessionDir(ctx.cwd)), agentType, childDepth, false, signal);
    },
    async resume({ ctx, sessionId, agentType, childDepth, validateAgent, signal }) {
      const path = findSubagentSessionPath(ctx.cwd, sessionId);
      if (!path) throw Error(`subagent session "${sessionId}" not found`);
      const sm = SessionManager.open(path, dirname(path));
      if (sm.getSessionId() !== sessionId) throw Error("Subagent session header ID mismatch.");
      const type = agentType ?? readPersistedAgentType(sm.getBranch());
      if (!type) throw Error(`subagent session "${sessionId}" has no recorded agent type`);
      validateAgent?.(type);
      return build(ctx, sm, type, childDepth, true, signal);
    },
  };
}
