import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piBaseExtension, { type PiBaseNotifyPayload } from "../index.js";
import { registerNotifySupport } from "../src/notify.js";
import { askSubagentPermissionHost, clearSubagentPermissionHost } from "../src/subagent/permission-host.js";
import { createTempWorkspace, createToolRegistry } from "./helpers.js";

async function writeProjectSettings(root: string, settings: unknown): Promise<void> {
  const settingsDir = join(root, ".pi");
  await mkdir(settingsDir, { recursive: true });
  await writeFile(join(settingsDir, "pi-base.json"), JSON.stringify(settings), "utf8");
}

let previousGlobalSettingsPath: string | undefined;
let previousAgentDir: string | undefined;

beforeEach(async () => {
  previousGlobalSettingsPath = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const root = await createTempWorkspace();
  const globalPath = join(root, "global-pi-base.json");
  await writeFile(globalPath, JSON.stringify({}), "utf8");
  process.env.PI_BASE_GLOBAL_SETTINGS_PATH = globalPath;

  const agentDir = await createTempWorkspace();
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({}), "utf8");
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  clearSubagentPermissionHost();
  if (previousGlobalSettingsPath === undefined) {
    delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  } else {
    process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobalSettingsPath;
  }
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

describe("notify support", () => {
  it("sends a notification when permission approval is requested", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: { write: "ask" },
      notify: { permissionAsked: true, agentEnd: false },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root, ui: { select: async () => "Yes" } });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/notify.ts", content: "export const notify = true;\n" },
      undefined,
      undefined,
      {
        cwd: root,
        sessionManager: {
          getSessionId: () => "session-1",
          getSessionName: () => "Permission Session",
        },
      },
    );

    expect(payloads).toEqual([
      {
        kind: "permission.requested",
        cwd: root,
        projectName: root.split("/").at(-1) ?? root,
        sessionID: "session-1",
        sessionTitle: "Permission Session",
      },
    ]);
  });

  it("does not let notification delivery failure block a permission decision", async () => {
    // Intent: desktop notification is auxiliary; even if a custom sender fails, the user must still
    // see the permission UI and an allowed mutation must proceed normally.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: { write: "ask" },
      notify: { permissionAsked: true },
    });
    let selects = 0;
    const registry = createToolRegistry({
      hasUI: true,
      cwd: root,
      ui: {
        select: async () => {
          selects += 1;
          return "Yes";
        },
      },
    });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async () => {
          throw new Error("notification unavailable");
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const result = await registry.getTool("write").execute(
      "notify-failure-write",
      { path: "allowed.txt", content: "ok\n" },
      undefined,
      undefined,
      {
        cwd: root,
        sessionManager: {
          getSessionId: () => "notify-failure-session",
          getSessionName: () => "Notify Failure Session",
        },
      },
    );

    expect(result.isError).not.toBe(true);
    expect(selects).toBe(1);
  });

  it("does not send session.completed while the session owns unfinished jobs", async () => {
    // Intent: background work must keep the main session from being reported complete, while
    // the normal notification remains available after the last receipt run clears that ownership.
    let unfinishedJobs = true;
    const checkedSessions: string[] = [];
    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry();
    const ctx = {
      cwd: process.cwd(),
      sessionManager: {
        getSessionId: () => "jobs-notify-session",
        getSessionName: () => "Jobs Notify Session",
      },
    };
    registerNotifySupport(registry.pi as any, {
      loadSettings: () => ({ settings: { notify: { agentEnd: true } } }) as never,
      hasUnfinishedJobs: (sessionId) => {
        checkedSessions.push(sessionId);
        return unfinishedJobs;
      },
      sendNotification: async (payload) => {
        payloads.push(payload);
      },
    });

    await registry.emit("agent_end", { type: "agent_end", messages: [] }, ctx);
    await registry.emit("agent_settled", { type: "agent_settled" }, ctx);
    expect(payloads).toEqual([]);

    unfinishedJobs = false;
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, ctx);
    await registry.emit("agent_settled", { type: "agent_settled" }, ctx);
    expect(payloads).toEqual([expect.objectContaining({
      kind: "session.completed",
      sessionID: "jobs-notify-session",
    })]);
    expect(checkedSessions).toEqual(["jobs-notify-session", "jobs-notify-session"]);
  });

  it("suppresses session.completed only for a structurally successful single job_wait yield", async () => {
    // Intent: notifications share the same single-call/result matcher as delivery. A valid wait
    // result suppresses the completion ping, while an error or details override does not.
    const registry = createToolRegistry({ hasUI: true });
    const payloads: PiBaseNotifyPayload[] = [];
    const notifyPi: Pick<ExtensionAPI, "on"> = {
      on(event: string, handler: (...args: never[]) => unknown) {
        registry.pi.on(event, handler);
        return () => {};
      },
    };
    registerNotifySupport(notifyPi, {
      loadSettings: () => ({ settings: { notify: { agentEnd: true } } }) as never,
      sendNotification: async (payload) => {
        payloads.push(payload);
      },
    });
    const ctxFor = (sessionID: string) => ({
      cwd: process.cwd(),
      hasUI: true,
      sessionManager: { getSessionId: () => sessionID, getSessionName: () => "Wait Notify Session" },
    });
    const assistant = {
      role: "assistant" as const, stopReason: "toolUse" as const, timestamp: 1,
      content: [{ type: "toolCall" as const, id: "call-1", name: "job_wait", arguments: { ids: ["jb_1"] } }],
    };
    const result = (details: unknown, isError = false) => ({
      role: "toolResult" as const, toolCallId: "call-1", toolName: "job_wait", isError, details,
      content: [{ type: "text" as const, text: "waited" }], timestamp: 2,
    });
    const user = { role: "user", content: "go", timestamp: 0 };

    const cases = [
      { sessionID: "wait-notify-valid", messages: [user, assistant, result({ waitFor: ["jb_1"] })] },
      { sessionID: "wait-notify-error", messages: [user, assistant, result({ waitFor: ["jb_1"] }, true)] },
      { sessionID: "wait-notify-overridden", messages: [user, assistant, result({})] },
    ];
    for (const { sessionID, messages } of cases) {
      const ctx = ctxFor(sessionID);
      await registry.emit("agent_end", { type: "agent_end", messages }, ctx);
      await registry.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    }

    expect(payloads.map((payload) => [payload.sessionID, payload.kind])).toEqual([
      ["wait-notify-error", "session.completed"],
      ["wait-notify-overridden", "session.completed"],
    ]);
  });

  it("does not let notification delivery failure reject agent_settled", async () => {
    // Intent: final notifications are best-effort lifecycle side effects and cannot turn a
    // completed agent run into an extension error.
    const root = await createTempWorkspace();
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    registerNotifySupport(registry.pi as any, {
      loadSettings: () => ({ settings: { notify: { agentEnd: true } } }) as never,
      sendNotification: async () => {
        throw new Error("notification unavailable");
      },
    });

    const ctx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "notify-agent-end",
        getSessionName: () => "Notify Agent End",
      },
    };
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, ctx);
    await expect(registry.emit("agent_settled", { type: "agent_settled" }, ctx)).resolves.toBeUndefined();
  });

  it("stays disabled when notify config is omitted", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: { write: "ask" },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root, ui: { select: async () => "Yes" } });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/no-notify.ts", content: "export const silent = true;\n" },
      undefined,
      undefined,
      {
        cwd: root,
        sessionManager: {
          getSessionId: () => "session-0",
          getSessionName: () => "Silent Session",
        },
      },
    );

    const sessionCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-0",
        getSessionName: () => "Silent Session",
      },
    };
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, sessionCtx);
    await registry.emit("agent_settled", { type: "agent_settled" }, sessionCtx);

    expect(payloads).toEqual([]);
  });

  it("sends a notification when a relayed subagent permission approval is requested", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      notify: { permissionAsked: true, agentEnd: false },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root, ui: { select: async () => "Yes" } });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    const rootCtx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "root-session",
        getSessionName: () => "Root Session",
        getEntries: () => [],
        getBranch: () => [],
      },
    };
    await registry.emit("session_start", { reason: "startup" }, rootCtx);

    await askSubagentPermissionHost({
      agentType: "worker",
      depth: 2,
      rootSessionId: "root-session",
      prompt: "Permission request",
    });

    expect(payloads).toEqual([
      {
        kind: "permission.requested",
        cwd: root,
        projectName: root.split("/").at(-1) ?? root,
        sessionID: "root-session",
        sessionTitle: "Root Session",
      },
    ]);
  });

  it("collapses multiple relayed subagent permission asks in the same root turn into one notification", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      notify: { permissionAsked: true, agentEnd: false },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root, ui: { select: async () => "Yes" } });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    const rootCtx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "root-session-turn",
        getSessionName: () => "Root Turn Session",
        getEntries: () => [],
        getBranch: () => [],
      },
    };
    await registry.emit("session_start", { reason: "startup" }, rootCtx);

    await askSubagentPermissionHost({
      agentType: "worker-a",
      depth: 2,
      rootSessionId: "root-session-turn",
      prompt: "Permission request A",
    });
    await askSubagentPermissionHost({
      agentType: "worker-b",
      depth: 2,
      rootSessionId: "root-session-turn",
      prompt: "Permission request B",
    });
    expect(payloads).toHaveLength(1);

    await registry.emit("turn_start", { type: "turn_start" }, rootCtx);
    await askSubagentPermissionHost({
      agentType: "worker-c",
      depth: 2,
      rootSessionId: "root-session-turn",
      prompt: "Permission request C",
    });
    expect(payloads).toHaveLength(2);
    expect(payloads.every((payload) => payload.kind === "permission.requested" && payload.sessionID === "root-session-turn")).toBe(true);
  });

  it("deduplicates relayed subagent permission notifications by origin session and turn without suppressing other subagents", async () => {
    // Intent: concurrent or sequential subagents running under an idle root must not suppress each
    // other's permission alerts, while multiple asks in the same subagent turn collapse into one alert
    // and every operation still prompts for explicit user approval.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: { write: "ask" },
      notify: { permissionAsked: true, agentEnd: false },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    let selectCalls = 0;
    const rootRegistry = createToolRegistry({
      hasUI: true,
      cwd: root,
      ui: {
        select: async () => {
          selectCalls += 1;
          return "Yes";
        },
      },
    });
    piBaseExtension(rootRegistry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    const rootCtx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "root-multi-sub",
        getSessionName: () => "Root Multi Sub",
        getEntries: () => [],
        getBranch: () => [],
      },
    };
    await rootRegistry.emit("session_start", { reason: "startup" }, rootCtx);

    // Two distinct headless subagents relaying to the same root session.
    const subRegistryA = createToolRegistry({ hasUI: false, cwd: root });
    piBaseExtension(subRegistryA.pi as any);
    const subRegistryB = createToolRegistry({ hasUI: false, cwd: root });
    piBaseExtension(subRegistryB.pi as any);

    const makeSubCtx = (sessionId: string) => ({
      cwd: root,
      hasUI: false,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionName: () => sessionId,
        getEntries: () => [
          { type: "custom", customType: "pi-base-subagent-depth", data: { depth: 2 } },
          { type: "custom", customType: "pi-base-subagent-root-session", data: { rootSessionId: "root-multi-sub" } },
        ],
        getBranch: () => [],
      },
    });
    const subCtxA = makeSubCtx("sub-session-a");
    const subCtxB = makeSubCtx("sub-session-b");
    await subRegistryA.emit("session_start", { reason: "startup" }, subCtxA);
    await subRegistryB.emit("session_start", { reason: "startup" }, subCtxB);

    // Subagent A turn 1: two writes -> 2 individual approval prompts, 1 notification.
    await subRegistryA.emit("turn_start", { type: "turn_start", turnIndex: 0 }, subCtxA);
    await subRegistryA.getTool("write").execute("a1", { path: "a1.txt", content: "1\n" }, undefined, undefined, subCtxA);
    await subRegistryA.getTool("write").execute("a2", { path: "a2.txt", content: "2\n" }, undefined, undefined, subCtxA);
    expect(selectCalls).toBe(2);
    expect(payloads).toHaveLength(1);

    // Subagent B turn 1 (same root turn): must NOT be suppressed by Subagent A.
    await subRegistryB.emit("turn_start", { type: "turn_start", turnIndex: 0 }, subCtxB);
    await subRegistryB.getTool("write").execute("b1", { path: "b1.txt", content: "3\n" }, undefined, undefined, subCtxB);
    expect(selectCalls).toBe(3);
    expect(payloads).toHaveLength(2);

    // Subagent A advances to turn 2 (even without a root turn_start) -> notifies again.
    await subRegistryA.emit("turn_start", { type: "turn_start", turnIndex: 1 }, subCtxA);
    await subRegistryA.getTool("write").execute("a3", { path: "a3.txt", content: "4\n" }, undefined, undefined, subCtxA);
    expect(selectCalls).toBe(4);
    expect(payloads).toHaveLength(3);

    // Subagent A starts a new run where Pi resets turnIndex back to 0 -> still treated as a new turn!
    await subRegistryA.emit("turn_start", { type: "turn_start", turnIndex: 0 }, subCtxA);
    await subRegistryA.getTool("write").execute("a4", { path: "a4.txt", content: "5\n" }, undefined, undefined, subCtxA);
    expect(selectCalls).toBe(5);
    expect(payloads).toHaveLength(4);

    // Root's own turn is independent of subagent turns.
    await rootRegistry.getTool("write").execute("r1", { path: "r1.txt", content: "6\n" }, undefined, undefined, rootCtx);
    expect(selectCalls).toBe(6);
    expect(payloads).toHaveLength(5);

    // Root session shutdown resets relayed origin tracking so a reused session id notifies cleanly.
    await rootRegistry.emit("session_shutdown", { reason: "quit" }, rootCtx);
    await rootRegistry.emit("session_start", { reason: "startup" }, rootCtx);
    await askSubagentPermissionHost({
      agentType: "worker",
      depth: 2,
      rootSessionId: "root-multi-sub",
      originSessionId: "sub-session-a",
      originTurn: 3,
      prompt: "Permission after root restart",
    });
    expect(payloads).toHaveLength(6);

    expect(payloads.every((p) => p.kind === "permission.requested" && p.sessionID === "root-multi-sub")).toBe(true);
  });

  it("does not suppress the first permission notification when resuming a subagent with the same sessionId", async () => {
    // Intent: resuming a subagent reopens the same persisted sessionId in a fresh runtime instance
    // whose turn counter restarts at 1; it must alert independently of the finished run while still
    // collapsing multiple asks within the same live instance and turn (4 approvals -> 3 alerts).
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: { write: "ask" },
      notify: { permissionAsked: true, agentEnd: false },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    let selectCalls = 0;
    const rootRegistry = createToolRegistry({
      hasUI: true,
      cwd: root,
      ui: {
        select: async () => {
          selectCalls += 1;
          return "Yes";
        },
      },
    });
    piBaseExtension(rootRegistry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    const rootCtx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "root-resume-dedup",
        getSessionName: () => "Root Resume Dedup",
        getEntries: () => [],
        getBranch: () => [],
      },
    };
    await rootRegistry.emit("session_start", { reason: "startup" }, rootCtx);

    const makeSubCtx = (sessionId: string) => ({
      cwd: root,
      hasUI: false,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionName: () => sessionId,
        getEntries: () => [
          { type: "custom", customType: "pi-base-subagent-depth", data: { depth: 2 } },
          { type: "custom", customType: "pi-base-subagent-root-session", data: { rootSessionId: "root-resume-dedup" } },
        ],
        getBranch: () => [],
      },
    });

    // Run #1 of subagent A: two writes in turn 1 -> 2 confirmations, 1 desktop notification.
    const subRunA1 = createToolRegistry({ hasUI: false, cwd: root });
    piBaseExtension(subRunA1.pi as any);
    const subCtxA1 = makeSubCtx("sub-shared-session");
    await subRunA1.emit("session_start", { reason: "startup" }, subCtxA1);
    await subRunA1.emit("turn_start", { type: "turn_start", turnIndex: 0 }, subCtxA1);
    await subRunA1.getTool("write").execute("a1", { path: "a1.txt", content: "1\n" }, undefined, undefined, subCtxA1);
    await subRunA1.getTool("write").execute("a2", { path: "a2.txt", content: "2\n" }, undefined, undefined, subCtxA1);
    expect(selectCalls).toBe(2);
    expect(payloads).toHaveLength(1);
    await subRunA1.emit("session_shutdown", { reason: "quit" }, subCtxA1);

    // Distinct subagent B: turn 1 -> 3rd confirmation, 2nd desktop notification.
    const subRunB = createToolRegistry({ hasUI: false, cwd: root });
    piBaseExtension(subRunB.pi as any);
    const subCtxB = makeSubCtx("sub-other-session");
    await subRunB.emit("session_start", { reason: "startup" }, subCtxB);
    await subRunB.emit("turn_start", { type: "turn_start", turnIndex: 0 }, subCtxB);
    await subRunB.getTool("write").execute("b1", { path: "b1.txt", content: "3\n" }, undefined, undefined, subCtxB);
    expect(selectCalls).toBe(3);
    expect(payloads).toHaveLength(2);
    await subRunB.emit("session_shutdown", { reason: "quit" }, subCtxB);

    // Run #2 resumes the SAME sessionId ("sub-shared-session") in a fresh extension instance.
    // Its turn 1 first ask must NOT be suppressed by Run #1 -> 4th confirmation, 3rd desktop notification.
    const subRunA2 = createToolRegistry({ hasUI: false, cwd: root });
    piBaseExtension(subRunA2.pi as any);
    const subCtxA2 = makeSubCtx("sub-shared-session");
    await subRunA2.emit("session_start", { reason: "resume" }, subCtxA2);
    await subRunA2.emit("turn_start", { type: "turn_start", turnIndex: 0 }, subCtxA2);
    await subRunA2.getTool("write").execute("a3", { path: "a3.txt", content: "4\n" }, undefined, undefined, subCtxA2);
    expect(selectCalls).toBe(4);
    expect(payloads).toHaveLength(3);

    // A second ask in Run #2's same turn still collapses into Run #2's single alert.
    await subRunA2.getTool("write").execute("a4", { path: "a4.txt", content: "5\n" }, undefined, undefined, subCtxA2);
    expect(selectCalls).toBe(5);
    expect(payloads).toHaveLength(3);

    // Reusing one extension instance across session_shutdown -> session_start with the same sessionId
    // also starts a new live run instance and notifies on its first turn ask.
    await subRunA2.emit("session_shutdown", { reason: "quit" }, subCtxA2);
    await subRunA2.emit("session_start", { reason: "resume" }, subCtxA2);
    await subRunA2.emit("turn_start", { type: "turn_start", turnIndex: 0 }, subCtxA2);
    await subRunA2.getTool("write").execute("a5", { path: "a5.txt", content: "6\n" }, undefined, undefined, subCtxA2);
    expect(selectCalls).toBe(6);
    expect(payloads).toHaveLength(4);

    await subRunA2.emit("session_shutdown", { reason: "quit" }, subCtxA2);
    await rootRegistry.emit("session_shutdown", { reason: "quit" }, rootCtx);
  });

  it("bounds tracked relayed origin sessions for long-lived root sessions", async () => {
    // Intent: spawning many sequential subagents under one root session must not retain unbounded dedup entries.
    const root = await createTempWorkspace();
    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    const hooks = registerNotifySupport(registry.pi as any, {
      loadSettings: () => ({ settings: { notify: { permissionAsked: true } } }) as never,
      sendNotification: async (payload) => {
        payloads.push(payload);
      },
    });
    const ctx: any = {
      cwd: root,
      hasUI: true,
      sessionManager: { getSessionId: () => "long-lived-root", getSessionName: () => "Root" },
    };

    for (let i = 0; i < 260; i += 1) {
      await hooks.onPermissionAsked({ ctx, originSessionId: `sub-${i}`, originTurn: 1 });
    }
    expect(payloads).toHaveLength(260);
    // The earliest subagent entry was evicted once the cap (256) was exceeded, while recent entries remain deduped.
    await hooks.onPermissionAsked({ ctx, originSessionId: "sub-259", originTurn: 1 });
    expect(payloads).toHaveLength(260);
    await hooks.onPermissionAsked({ ctx, originSessionId: "sub-0", originTurn: 1 });
    expect(payloads).toHaveLength(261);
  });

  it("does not let relayed subagent notification failure affect the permission decision", async () => {
    // Intent: desktop notification failures during subagent permission relay must never block approval.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      notify: { permissionAsked: true, agentEnd: false },
    });
    let selects = 0;
    const registry = createToolRegistry({
      hasUI: true,
      cwd: root,
      ui: {
        select: async () => {
          selects += 1;
          return "Yes";
        },
      },
    });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async () => {
          throw new Error("desktop notify boom");
        },
      },
    });
    const rootCtx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "root-notify-err",
        getSessionName: () => "Root Notify Err",
        getEntries: () => [],
        getBranch: () => [],
      },
    };
    await registry.emit("session_start", { reason: "startup" }, rootCtx);

    const allowed = await askSubagentPermissionHost({
      agentType: "worker",
      depth: 2,
      rootSessionId: "root-notify-err",
      originSessionId: "sub-err",
      originTurn: 1,
      prompt: "Permission request",
    });
    expect(allowed).toBe(true);
    expect(selects).toBe(1);
  });

  it("still sends a completion notification in yolo mode when the agent stops", async () => {
    // Intent: yolo removes permission prompts, so permission.requested never fires,
    // but when the agent actually stops the user still needs a desktop ping to come back.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      yolo: true,
      notify: { permissionAsked: true, agentEnd: true },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const sessionCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-yolo",
        getSessionName: () => "Yolo Session",
      },
    };
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, sessionCtx);
    expect(payloads).toEqual([]);
    await registry.emit("agent_settled", { type: "agent_settled" }, sessionCtx);

    expect(payloads).toEqual([{
      kind: "session.completed",
      cwd: root,
      projectName: root.split("/").at(-1) ?? root,
      sessionID: "session-yolo",
      sessionTitle: "Yolo Session",
    }]);
  });

  it("uses the runtime /yolo toggle without suppressing final stop notifications", async () => {
    // Intent: /yolo should keep bypassing permission asks, but once the agent really
    // stops it should still notify so the user knows to come back.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      notify: { agentEnd: true },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const sessionCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-runtime-yolo",
        getSessionName: () => "Runtime Yolo Session",
      },
    };

    await registry.runCommand("yolo", "", { cwd: root });
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, sessionCtx);
    await registry.emit("agent_settled", { type: "agent_settled" }, sessionCtx);
    await registry.runCommand("yolo", "", { cwd: root });
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, sessionCtx);
    await registry.emit("agent_settled", { type: "agent_settled" }, sessionCtx);
    expect(payloads).toEqual([
      {
        kind: "session.completed",
        cwd: root,
        projectName: root.split("/").at(-1) ?? root,
        sessionID: "session-runtime-yolo",
        sessionTitle: "Runtime Yolo Session",
      },
      {
        kind: "session.completed",
        cwd: root,
        projectName: root.split("/").at(-1) ?? root,
        sessionID: "session-runtime-yolo",
        sessionTitle: "Runtime Yolo Session",
      },
    ]);
  });

  it.each([
    { stopReason: "stop", errorMessage: undefined, kind: "session.completed" },
    { stopReason: "error", errorMessage: "fatal provider failure", kind: "session.error" },
  ])("uses the last agent_end ($stopReason) after an intermediate retryable error", async ({ stopReason, errorMessage, kind }) => {
    // The host settles only after the retry loop, so neither attempt may notify on agent_end.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      notify: { agentEnd: true },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const sessionCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-retrying",
        getSessionName: () => "Retrying Session",
      },
    };
    await registry.emit("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "error", errorMessage: "HTTP 429 overloaded", timestamp: 1 }],
    }, sessionCtx);
    expect(payloads).toEqual([]);
    await registry.emit("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason, errorMessage, timestamp: 2 }],
    }, sessionCtx);
    expect(payloads).toEqual([]);
    await registry.emit("agent_settled", { type: "agent_settled", aborted: false }, sessionCtx);
    expect(payloads.map((payload) => payload.kind)).toEqual([kind]);
  });

  it.each(["HTTP 429 overloaded", "maximum context length exceeded"])("notifies once for a settled %s despite enabled recovery on disk", async (errorMessage) => {
    // Runtime overrides can disable recovery without changing the settings file.
    // Replay that host contract: the first error is immediately followed by settlement.
    await writeFile(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), JSON.stringify({
      retry: { enabled: true, maxRetries: 3 },
      compaction: { enabled: true },
    }), "utf8");
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      notify: { agentEnd: true },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const sessionCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-error",
        getSessionName: () => "Error Session",
      },
    };
    await registry.emit("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "error", errorMessage, timestamp: 1 }],
    }, sessionCtx);
    expect(payloads).toEqual([]);
    await registry.emit("agent_settled", { type: "agent_settled", aborted: false }, sessionCtx);

    expect(payloads).toEqual([{
      kind: "session.error",
      cwd: root,
      projectName: root.split("/").at(-1) ?? root,
      sessionID: "session-error",
      sessionTitle: "Error Session",
    }]);
    await registry.emit("agent_settled", { type: "agent_settled", aborted: false }, sessionCtx);
    expect(payloads).toHaveLength(1);
  });

  it("discards a retryable error when the run is aborted during retry wait", async () => {
    // A full run abort during the wait sets settled.aborted without another agent_end.
    const root = await createTempWorkspace();
    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    registerNotifySupport(registry.pi as any, {
      loadSettings: () => ({ settings: { notify: { agentEnd: true } } }) as never,
      sendNotification: async (payload) => {
        payloads.push(payload);
      },
    });
    const ctx = { cwd: root, hasUI: true, sessionManager: { getSessionId: () => "retry-cancelled" } };
    await registry.emit("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "error", errorMessage: "HTTP 429 overloaded", timestamp: 1 }],
    }, ctx);
    expect(payloads).toEqual([]);
    await registry.emit("agent_settled", { type: "agent_settled", aborted: true }, ctx);
    await registry.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    expect(payloads).toEqual([]);
  });

  it("skips the stop notification when the last assistant message was aborted", async () => {
    // Intent: if we can tell the stop came from a user abort, avoid a redundant desktop ping.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      notify: { agentEnd: true },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const sessionCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-aborted",
        getSessionName: () => "Aborted Session",
      },
    };
    await registry.emit("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "aborted" }],
    }, sessionCtx);
    await registry.emit("agent_settled", { type: "agent_settled" }, sessionCtx);

    expect(payloads).toEqual([]);
  });

  // Intent: pi 0.83 partial-stream stopReason "pending" must not fire completion/error notifications.
  it("skips settled notification when the final assistant stopReason is pending", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      notify: { agentEnd: true },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const sessionCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-pending",
        getSessionName: () => "Pending Session",
      },
    };
    await registry.emit("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "pending" }],
    }, sessionCtx);
    await registry.emit("agent_settled", { type: "agent_settled" }, sessionCtx);

    expect(payloads).toEqual([]);
  });

  it("sends a completion notification on agent_settled and suppresses it after permission rejection", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: { write: "ask" },
      notify: { permissionAsked: true, agentEnd: true },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root, ui: { select: async () => "No" } });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/reject.ts", content: "export const reject = true;\n" },
      undefined,
      undefined,
      {
        cwd: root,
        sessionManager: {
          getSessionId: () => "session-2",
          getSessionName: () => "Rejected Session",
        },
      },
    );

    const rejectedCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-2",
        getSessionName: () => "Rejected Session",
      },
    };
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, rejectedCtx);
    await registry.emit("agent_settled", { type: "agent_settled" }, rejectedCtx);

    expect(payloads).toEqual([
      {
        kind: "permission.requested",
        cwd: root,
        projectName: root.split("/").at(-1) ?? root,
        sessionID: "session-2",
        sessionTitle: "Rejected Session",
      },
    ]);

    const completedCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-3",
        getSessionName: () => "Completed Session",
      },
    };
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, completedCtx);
    expect(payloads).toHaveLength(1);
    await registry.emit("agent_settled", { type: "agent_settled" }, completedCtx);

    expect(payloads.at(-1)).toEqual({
      kind: "session.completed",
      cwd: root,
      projectName: root.split("/").at(-1) ?? root,
      sessionID: "session-3",
      sessionTitle: "Completed Session",
    });
  });

  it("does not suppress terminal error notifications after permission rejection", async () => {
    // Intent: suppressCompletedAfterRejectionMs applies only to successful completion, not failures requiring attention.
    const root = await createTempWorkspace();
    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    const hooks = registerNotifySupport(registry.pi as any, {
      loadSettings: () => ({
        settings: { notify: { agentEnd: true, suppressCompletedAfterRejectionMs: 60_000 } },
      }) as never,
      sendNotification: async (payload) => {
        payloads.push(payload);
      },
    });
    const ctx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "rejected-error-session",
        getSessionName: () => "Rejected Error Session",
        getEntries: () => [],
      },
    };

    hooks.onPermissionRejected({ ctx: ctx as never });
    await registry.emit("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "error", errorMessage: "fatal provider failure", timestamp: 1 }],
    }, ctx);
    await registry.emit("agent_settled", { type: "agent_settled" }, ctx);

    expect(payloads).toEqual([expect.objectContaining({
      kind: "session.error",
      sessionID: "rejected-error-session",
    })]);
  });

  it("collapses multiple permission asks in the same turn into one notification", async () => {
    // Intent: when the model returns several tool calls at once (e.g. 5 edits),
    // permission prompts are serialized but should alert the user only once per
    // model round. A new turn_start resets the marker so the next round alerts again.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: { write: "ask" },
      notify: { permissionAsked: true, agentEnd: false },
    });

    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root, ui: { select: async () => "Yes" } });
    piBaseExtension(registry.pi as any, {
      notify: {
        sendNotification: async (payload) => {
          payloads.push(payload);
        },
      },
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const sessionCtx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "session-turn",
        getSessionName: () => "Turn Session",
      },
    };
    const runWrite = async (id: string, path: string) =>
      registry.getTool("write").execute(id, { workdir: ".", path, content: "export const x = true;\n" }, undefined, undefined, sessionCtx);

    // First turn: two asks, only the first notifies.
    await runWrite("1", "src/a.ts");
    await runWrite("2", "src/b.ts");
    expect(payloads).toHaveLength(1);

    // A new turn resets the marker, so the next ask notifies again.
    await registry.emit("turn_start", { type: "turn_start" }, sessionCtx);
    await runWrite("3", "src/c.ts");
    expect(payloads).toHaveLength(2);
    expect(payloads.every((payload) => payload.kind === "permission.requested" && payload.sessionID === "session-turn")).toBe(true);
  });

  it("clears completion suppression when the session shuts down", async () => {
    // Intent: rejected-permission suppression is session-scoped and must not retain stale session ids.
    const root = await createTempWorkspace();
    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    const hooks = registerNotifySupport(registry.pi as any, {
      loadSettings: () => ({
        settings: { notify: { agentEnd: true, suppressCompletedAfterRejectionMs: 60_000 } },
      }) as never,
      sendNotification: async (payload) => {
        payloads.push(payload);
      },
    });
    const ctx = {
      cwd: root,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "reused-session",
        getSessionName: () => "Reused Session",
      },
    };

    hooks.onPermissionRejected({ ctx: ctx as never });
    await registry.emit("agent_end", { type: "agent_end", messages: [] }, ctx);
    expect(payloads).toEqual([]);

    await registry.emit("session_shutdown", { type: "session_shutdown", reason: "switch" }, ctx);
    await registry.emit("agent_settled", { type: "agent_settled" }, ctx);
    expect(payloads).toEqual([]);

    await registry.emit("agent_end", { type: "agent_end", messages: [] }, ctx);
    await registry.emit("agent_settled", { type: "agent_settled" }, ctx);
    expect(payloads).toEqual([expect.objectContaining({
      kind: "session.completed",
      sessionID: "reused-session",
    })]);
  });

  it("does not throw when registered without loadSettings", async () => {
    // Intent: notify support is an exported helper; omitting loadSettings should
    // make notifications a no-op instead of throwing through optional chaining.
    const registry = createToolRegistry({ hasUI: true });
    const hooks = registerNotifySupport(registry.pi as any);

    await expect(registry.emit("agent_end", { type: "agent_end", messages: [] }, {})).resolves.toBeUndefined();
    await expect(registry.emit("agent_settled", { type: "agent_settled" }, {})).resolves.toBeUndefined();
    await expect(hooks.onPermissionAsked({ ctx: {} as any })).resolves.toBeUndefined();
    expect(() => hooks.onPermissionRejected({ ctx: {} as any })).not.toThrow();
    expect(hooks.getOriginInstanceId({} as any)).toBeTruthy();
  });

  it("handles instance-only dedup keys and lazy originInstanceId allocation without session_start", async () => {
    // Intent: direct callers passing only originInstanceId (without originSessionId) stay isolated from
    // root turns and from each other, and getOriginInstanceId remains stable within a live session even
    // before session_start fires.
    const root = await createTempWorkspace();
    const payloads: PiBaseNotifyPayload[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    const hooks = registerNotifySupport(registry.pi as any, {
      loadSettings: () => ({ settings: { notify: { permissionAsked: true } } }) as never,
      sendNotification: async (payload) => {
        payloads.push(payload);
      },
    });
    const ctx: any = {
      cwd: root,
      hasUI: true,
      sessionManager: { getSessionId: () => "root-inst-only", getSessionName: () => "Root" },
    };

    const lazyA = hooks.getOriginInstanceId(ctx);
    expect(hooks.getOriginInstanceId(ctx)).toBe(lazyA);

    await hooks.onPermissionAsked({ ctx, originInstanceId: "inst-1", originTurn: 1 });
    await hooks.onPermissionAsked({ ctx, originInstanceId: "inst-1", originTurn: 1 });
    await hooks.onPermissionAsked({ ctx, originInstanceId: "inst-2", originTurn: 1 });
    await hooks.onPermissionAsked({ ctx });
    expect(payloads).toHaveLength(3);
  });
});
