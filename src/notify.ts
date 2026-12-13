import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LoadedPiBaseSettings, NotifyConfig } from "./config.js";
import { onRetryScheduled } from "./pi-session.js";
import { JOB_WAIT_TOOL_NAME } from "./schemas/jobs.js";

const DEFAULT_NOTIFY_COMMAND = [resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "notify.sh")];
const SUPPRESS_COMPLETED_DEFAULT_MS = 5_000;
const MAX_TRACKED_ORIGIN_SESSIONS = 256;

export type PiBaseNotifyKind = "permission.requested" | "session.completed" | "session.error";

export interface PiBaseNotifyPayload {
  kind: PiBaseNotifyKind;
  cwd: string;
  projectName: string;
  sessionID: string;
  sessionTitle: string;
}

export interface RegisterNotifySupportOptions {
  loadSettings?: (cwd: string, ctx?: ExtensionContext) => LoadedPiBaseSettings;
  sendNotification?: (payload: PiBaseNotifyPayload, ctx: ExtensionContext) => Promise<void>;
  hasUnfinishedJobs?: (sessionId: string) => boolean;
}

export interface NotifyPermissionAskedInput {
  ctx: ExtensionContext;
  /** Originating session id when a permission prompt is relayed from a subagent. */
  originSessionId?: string;
  /** Unique identifier for the live subagent run instance (separates resumed runs of one session id). */
  originInstanceId?: string;
  /** Originating turn counter when a permission prompt is relayed from a subagent. */
  originTurn?: number;
}

export interface NotifyPermissionRejectedInput {
  ctx: ExtensionContext;
}

export interface NotifySupportHooks {
  onPermissionAsked(input: NotifyPermissionAskedInput): Promise<void>;
  onPermissionRejected(input: NotifyPermissionRejectedInput): void;
  getTurnNumber(ctx: ExtensionContext): number;
  getOriginInstanceId(ctx: ExtensionContext): string;
}

interface PendingAgentEndNotification {
  payload?: PiBaseNotifyPayload;
  unsubscribeRetry?: () => void;
}

export function registerNotifySupport(
  pi: Pick<ExtensionAPI, "on">,
  options: RegisterNotifySupportOptions = {},
): NotifySupportHooks {
  const loadSettings = options.loadSettings;
  const sendNotification = options.sendNotification ?? createShellNotificationSender(loadSettings);
  const suppressCompletedUntil = new Map<string, number>();
  const pendingAgentEndNotifications = new Map<string, PendingAgentEndNotification>();
  // Monotonic per-session turn counter (incremented on every `turn_start`, independent of
  // Pi's per-run 0-based turnIndex) so repeated runs/steers never collide on turn 0.
  const sessionTurnCounters = new Map<string, number>();
  // Unique id per live session run instance so resuming a persisted subagent sessionId does
  // not collide with an earlier finished run's dedup entry on the root host.
  const sessionInstanceIds = new Map<string, string>();
  const fallbackInstanceId = randomUUID();
  // Tracks the last notified turn per `(rootSessionId -> dedupOrigin)`.
  // Direct asks use `rootSessionId` as the origin; relayed subagent asks include the subagent's
  // `originSessionId`, `originInstanceId`, and `originTurn`, so distinct subagents and resumed
  // runs of the same session never suppress each other while repeated asks within the same live
  // instance and turn collapse into one desktop alert.
  const notifiedTurnsByRoot = new Map<string, Map<string, number>>();

  function recordOriginNotified(rootSessionId: string, dedupOrigin: string, turn: number): boolean {
    let origins = notifiedTurnsByRoot.get(rootSessionId);
    if (!origins) {
      origins = new Map<string, number>();
      notifiedTurnsByRoot.set(rootSessionId, origins);
    }
    if (origins.get(dedupOrigin) === turn) return false;
    if (origins.has(dedupOrigin)) {
      origins.delete(dedupOrigin);
    } else if (origins.size >= MAX_TRACKED_ORIGIN_SESSIONS) {
      origins.delete(origins.keys().next().value!);
    }
    origins.set(dedupOrigin, turn);
    return true;
  }

  function takePendingNotification(sessionID: string): PiBaseNotifyPayload | undefined {
    const pending = pendingAgentEndNotifications.get(sessionID);
    pendingAgentEndNotifications.delete(sessionID);
    pending?.unsubscribeRetry?.();
    return pending?.payload;
  }

  pi.on("session_start", async (_event, ctx) => {
    const sessionID = resolveSessionId(ctx);
    if (!sessionID) return;
    sessionTurnCounters.delete(sessionID);
    sessionInstanceIds.set(sessionID, randomUUID());
  });

  pi.on("turn_start", async (_event, ctx) => {
    const sessionID = resolveSessionId(ctx);
    if (!sessionID) return;
    sessionTurnCounters.set(sessionID, (sessionTurnCounters.get(sessionID) ?? 0) + 1);
    notifiedTurnsByRoot.get(sessionID)?.delete(sessionID);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const sessionID = resolveSessionId(ctx);
    if (!sessionID) return;
    sessionTurnCounters.delete(sessionID);
    sessionInstanceIds.delete(sessionID);
    notifiedTurnsByRoot.delete(sessionID);
    suppressCompletedUntil.delete(sessionID);
    takePendingNotification(sessionID);
  });

  // Pi may emit multiple agent_end events before retries or continuations settle.
  pi.on("agent_end", async (event, ctx) => {
    const sessionID = resolveSessionId(ctx);
    if (!sessionID) return;
    takePendingNotification(sessionID);
    const loaded = loadSettings?.(ctx.cwd, ctx);
    if (!shouldNotifyForAgentEnd(loaded?.settings.notify, ctx)) return;

    const kind = resolveAgentEndNotificationKind(event);
    if (!kind) return;

    const payload = buildPayload(kind, ctx);
    if (!payload.sessionID) return;
    const pending: PendingAgentEndNotification = { payload };
    if (kind === "session.error") {
      pending.unsubscribeRetry = onRetryScheduled(ctx, () => {
        // This failed attempt is superseded even if Escape cancels the retry before agent_end.
        pending.payload = undefined;
      });
    }
    pendingAgentEndNotifications.set(payload.sessionID, pending);
  });

  pi.on("agent_settled", async (event, ctx) => {
    const sessionID = resolveSessionId(ctx);
    if (!sessionID) return;
    const payload = takePendingNotification(sessionID);
    if (!payload || event.aborted) return;
    if (payload.kind === "session.completed" && options.hasUnfinishedJobs?.(sessionID)) return;
    const suppressedUntil = suppressCompletedUntil.get(payload.sessionID) ?? 0;
    if (payload.kind === "session.completed" && Date.now() < suppressedUntil) return;
    suppressCompletedUntil.delete(payload.sessionID);

    await sendNotificationBestEffort(sendNotification, payload, ctx);
  });

  return {
    async onPermissionAsked({ ctx, originSessionId, originInstanceId, originTurn }) {
      if (!shouldNotifyForPermissionAsk(loadSettings?.(ctx.cwd, ctx)?.settings.notify, ctx)) return;
      const payload = buildPayload("permission.requested", ctx);
      // Collapse a single originating run instance's tool-call batch within the same turn into
      // one desktop alert while keeping distinct subagents, resumed runs, and later turns independent.
      if (payload.sessionID) {
        const dedupOrigin = resolveDedupOrigin(payload.sessionID, originSessionId, originInstanceId);
        const dedupTurn = typeof originTurn === "number" && Number.isFinite(originTurn)
          ? originTurn
          : (sessionTurnCounters.get(payload.sessionID) ?? 0);
        if (!recordOriginNotified(payload.sessionID, dedupOrigin, dedupTurn)) return;
      }
      await sendNotificationBestEffort(sendNotification, payload, ctx);
    },
    onPermissionRejected({ ctx }) {
      const notify = loadSettings?.(ctx.cwd, ctx)?.settings.notify;
      if (!notify) return;
      const window = suppressCompletedWindowMs(notify);
      if (window <= 0) return;
      const payload = buildPayload("session.completed", ctx);
      if (!payload.sessionID) return;
      suppressCompletedUntil.set(payload.sessionID, Date.now() + window);
    },
    getTurnNumber(ctx) {
      const sessionID = resolveSessionId(ctx);
      return sessionID ? (sessionTurnCounters.get(sessionID) ?? 0) : 0;
    },
    getOriginInstanceId(ctx) {
      const sessionID = resolveSessionId(ctx);
      if (!sessionID) return fallbackInstanceId;
      let instanceId = sessionInstanceIds.get(sessionID);
      if (!instanceId) {
        instanceId = randomUUID();
        sessionInstanceIds.set(sessionID, instanceId);
      }
      return instanceId;
    },
  };
}

function resolveDedupOrigin(
  rootSessionId: string,
  originSessionId?: string,
  originInstanceId?: string,
): string {
  const session = originSessionId?.trim();
  const instance = originInstanceId?.trim();
  if (session && instance) return `${session}\0${instance}`;
  if (instance) return `\0${instance}`;
  if (session) return session;
  return rootSessionId;
}

async function sendNotificationBestEffort(
  sendNotification: (payload: PiBaseNotifyPayload, ctx: ExtensionContext) => Promise<void>,
  payload: PiBaseNotifyPayload,
  ctx: ExtensionContext,
): Promise<void> {
  try {
    await sendNotification(payload, ctx);
  } catch {
    // Notifications are auxiliary and must not interrupt permission or session lifecycles.
  }
}

function createShellNotificationSender(
  loadSettings: ((cwd: string, ctx?: ExtensionContext) => LoadedPiBaseSettings) | undefined,
): (payload: PiBaseNotifyPayload, ctx: ExtensionContext) => Promise<void> {
  return async (payload, ctx) => {
    const notify = loadSettings?.(ctx.cwd, ctx)?.settings.notify;
    if (!notify) return;

    const command = getNotifyCommand();
    if (command.length === 0) return;
    if (!existsSync(command[0]!)) return;

    const [executable, ...args] = command;
    const child = spawn(executable!, args, {
      cwd: ctx.cwd,
      stdio: "ignore",
      env: {
        ...process.env,
        PI_NOTIFY_KIND: payload.kind,
        PI_NOTIFY_PROJECT: payload.projectName,
        PI_NOTIFY_SESSION_ID: payload.sessionID,
        PI_NOTIFY_SESSION_TITLE: payload.sessionTitle,
        PI_NOTIFY_TMUX_PANE: process.env.TMUX_PANE ?? "",
        PI_NOTIFY_WINDOW_ID: process.env.PI_NOTIFY_WINDOW_ID || process.env.WINDOWID || process.env.WINDOW_ID || "",
        PI_NOTIFY_ALACRITTY_WINDOW_ID: process.env.ALACRITTY_WINDOW_ID ?? "",
      },
    });
    child.on("error", () => undefined);
    child.unref();
  };
}

function getNotifyCommand(): string[] {
  return [...DEFAULT_NOTIFY_COMMAND];
}

function suppressCompletedWindowMs(config: NotifyConfig | undefined): number {
  const value = config?.suppressCompletedAfterRejectionMs;
  if (value === undefined) return SUPPRESS_COMPLETED_DEFAULT_MS;
  return value;
}

function shouldNotifyForPermissionAsk(config: NotifyConfig | undefined, ctx: ExtensionContext): boolean {
  return ctx.hasUI && config?.permissionAsked === true;
}

function shouldNotifyForAgentEnd(config: NotifyConfig | undefined, ctx: ExtensionContext): boolean {
  return ctx.hasUI && config?.agentEnd === true;
}

function resolveAgentEndNotificationKind(
  event: AgentEndEvent,
): Exclude<PiBaseNotifyKind, "permission.requested"> | undefined {
  const lastAssistant = findLastAssistantMessage(event.messages);
  const stopReason = lastAssistant?.stopReason;
  if (stopReason === "aborted" || stopReason === "pending") return undefined;
  if (stopReason === "error") return "session.error";
  if (isJobWaitYield(event.messages, lastAssistant)) return undefined;
  return "session.completed";
}

function isJobWaitYield(
  messages: AgentEndEvent["messages"],
  lastAssistant: AssistantMessage | undefined,
): boolean {
  if (!lastAssistant || !Array.isArray(lastAssistant.content)) return false;
  const toolCalls: Array<{ id?: unknown; name?: unknown }> = [];
  for (const part of lastAssistant.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "toolCall") {
      toolCalls.push(part as { id?: unknown; name?: unknown });
    }
  }
  if (toolCalls.length !== 1 || toolCalls[0]!.name !== JOB_WAIT_TOOL_NAME || typeof toolCalls[0]!.id !== "string") {
    return false;
  }
  const callId = toolCalls[0]!.id;
  const assistantIndex = messages.lastIndexOf(lastAssistant);
  for (let i = messages.length - 1; i > assistantIndex; i -= 1) {
    const message = messages[i] as { role?: unknown; toolName?: unknown; toolCallId?: unknown; isError?: unknown; details?: unknown };
    if (message?.role !== "toolResult" || message.toolCallId !== callId) continue;
    if (message.toolName !== JOB_WAIT_TOOL_NAME || message.isError === true) return false;
    const details = message.details;
    return !!details && typeof details === "object" && !Array.isArray(details)
      && Array.isArray((details as { waitFor?: unknown }).waitFor)
      && (details as { waitFor: unknown[] }).waitFor.length > 0;
  }
  return false;
}

function findLastAssistantMessage(messages: AgentEndEvent["messages"]): AssistantMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isAssistantMessage(message)) return message;
  }
  return undefined;
}

function isAssistantMessage(message: unknown): message is AssistantMessage {
  return !!message && typeof message === "object" && (message as { role?: unknown }).role === "assistant";
}

function buildPayload(kind: PiBaseNotifyKind, ctx: ExtensionContext): PiBaseNotifyPayload {
  const projectName = basename(ctx.cwd) || ctx.cwd;
  const sessionID = resolveSessionId(ctx);
  // sessionTitle is rendered into the notification body as
  // `[project] title`. If the session has no name, leave it empty so
  // the bash script can fall back to a project-only body instead of
  // showing the session UUID.
  const sessionName = ctx.sessionManager.getSessionName?.() ?? "";
  const sessionTitle = sessionName.trim();
  return {
    kind,
    cwd: ctx.cwd,
    projectName,
    sessionID,
    sessionTitle,
  };
}

// Stable per-session key used both for the notification payload and for the
// per-turn permission-dedup marker, so both derive the id the same way.
function resolveSessionId(ctx: ExtensionContext): string {
  return String(ctx.sessionManager?.getSessionId?.() ?? basename(ctx.sessionManager?.getSessionFile?.() ?? ""));
}
