import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, VERSION,
  type AgentSession, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream, getSystemMessageText, type AssistantMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import piBaseExtension from "../index.js";
import { AGENT_STATE_ENTRY } from "../src/agent-support.js";
import { GOAL_STATE_ENTRY_TYPE } from "../src/goal/state.js";
import { finishJob, startJob } from "../src/jobs/control.js";
import { newJobId } from "../src/jobs/ids.js";
import { lspManager } from "../src/lsp/client.js";
import { reloadRuntimePiBaseSettings } from "../src/runtime-settings.js";
import manifest from "../package.json";

// Real offline AgentSession regressions for the pinned Pi development version. A local
// provider stream makes every run deterministic without network, credentials, or private Pi APIs.

let root: string | undefined;
let session: AgentSession | undefined;

interface StartRecord {
  messageType: string;
  customKind: string | undefined;
  idle: boolean;
}

interface Harness {
  requests: TranscriptContext[];
  starts: StartRecord[];
  filteredControls: Array<Array<string | undefined>>;
  errors: unknown[];
  cwd: string;
}

afterEach(async () => {
  try {
    if (session) {
      try {
        await session.abort();
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  } finally {
    session = undefined;
    reloadRuntimePiBaseSettings();
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

function customKinds(history: readonly unknown[]): Array<string | undefined> {
  return history
    .filter((message) => (message as { role?: string }).role === "custom")
    .map((message) => (message as { details?: { kind?: string } }).details?.kind);
}

function historyKinds(): Array<string | undefined> {
  return customKinds(session!.messages);
}

function contextText(context: TranscriptContext): string {
  return JSON.stringify(context);
}

function systemText(context: TranscriptContext): string {
  return context.messages
    .filter((message) => message.role === "system")
    .map(getSystemMessageText)
    .join("\n");
}

function completedGoalStatus(): string | undefined {
  const entry = session!.sessionManager.getEntries()
    .filter((item) => (item as { customType?: string }).customType === GOAL_STATE_ENTRY_TYPE)
    .at(-1) as { data?: { goal?: { status?: string } } } | undefined;
  return entry?.data?.goal?.status;
}

async function setup(options: {
  seedActiveGoal?: boolean;
  notifications?: string[];
  beforeSettle?: () => void;
  completeAt: (requestCount: number) => boolean;
}): Promise<Harness> {
  expect(VERSION).toBe(manifest.devDependencies["@earendil-works/pi-coding-agent"]);
  root = await mkdtemp(join(tmpdir(), "pi-goal-runtime-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd);
  await mkdir(join(agentDir, "agents"), { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_BASE_GLOBAL_SETTINGS_PATH", join(agentDir, "pi-base.json"));
  await writeFile(join(agentDir, "pi-base.json"), JSON.stringify({
    yolo: true, notify: { agentEnd: !!options.notifications, permissionAsked: false },
  }));
  await writeFile(join(agentDir, "agents", "goal-fixture.md"),
    "---\nname: goal-fixture\n---\nGoal fixture system instruction.\n");

  const requests: TranscriptContext[] = [];
  const starts: StartRecord[] = [];
  const filteredControls: Array<Array<string | undefined>> = [];
  const errors: unknown[] = [];
  const probe: ExtensionFactory = (pi) => {
    if (options.beforeSettle) pi.on("agent_before_settle", options.beforeSettle);
    pi.on("before_agent_start", (event, ctx) => {
      starts.push({
        messageType: event.messageType,
        customKind: event.messageType === "custom"
          ? (event.message.details as { kind?: string } | undefined)?.kind
          : undefined,
        idle: ctx.isIdle(),
      });
    });
    // Registered after pi-base, so this observes the goal extension's filtered context.
    pi.on("context", (event) => {
      filteredControls.push(customKinds(event.messages));
    });
  };

  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true, allowModelNetwork: false,
  });
  runtime.registerProvider("goal-fixture", {
    api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
    models: [{
      id: "fake", name: "Fake", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000, maxTokens: 1000,
    }],
    streamSimple(model, context) {
      requests.push(structuredClone(context));
      // A terminal fixture error bounds unexpected requests even if goal completion regresses.
      const exhausted = requests.length >= 6;
      const complete = !exhausted && options.completeAt(requests.length);
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: complete
          ? [{
            type: "toolCall", id: `finish-${requests.length}`, name: "update_goal",
            arguments: { status: "complete", reason: "Local fixture verified the deterministic check." },
          }]
          : [{ type: "text", text: "done" }],
        stopReason: exhausted ? "error" : complete ? "toolUse" : "stop", timestamp: Date.now(),
        ...(exhausted ? { errorMessage: "Goal fixture request limit exceeded." } : {}),
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      if (exhausted) stream.push({ type: "error", reason: "error", error: message });
      else stream.push({ type: "done", reason: complete ? "toolUse" : "stop", message });
      return stream;
    },
  });

  const settingsManager = SettingsManager.create(cwd, agentDir);
  settingsManager.setProjectTrusted(false);
  settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    extensionFactories: [
      { name: "pi-base", factory: pi => piBaseExtension(pi, { notify: {
        sendNotification: async ({ kind }) => { options.notifications?.push(kind); },
      } }) },
      { name: "probe", factory: probe },
    ],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);

  const manager = SessionManager.inMemory(cwd);
  manager.appendCustomEntry(AGENT_STATE_ENTRY, { name: "goal-fixture" });
  if (options.seedActiveGoal) {
    manager.appendCustomEntry(GOAL_STATE_ENTRY_TYPE, {
      goal: {
        version: 1, id: "seeded-goal", objective: "Seeded active objective", status: "active",
        tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: Date.now(), updatedAt: Date.now(),
      },
      statusBarEnabled: true,
    });
  }
  const result = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    model: runtime.getModel("goal-fixture", "fake")!, sessionManager: manager,
  });
  session = result.session;
  session.extensionRunner.onError((error) => errors.push(error));
  await session.bindExtensions(options.notifications
    ? { mode: "tui", uiContext: { ...session.extensionRunner.getUIContext() } } : {});
  return { requests, starts, filteredControls, errors, cwd };
}

function startBackgroundJob(cwd: string) {
  const sm = session!.sessionManager;
  const owner = sm.getSessionId();
  const job = { id: newJobId(), kind: "shell" as const, summary: "offline probe" };
  startJob({ ...job, ownerSessionId: owner, rootSessionId: owner, startedAt: Date.now(), state: "running",
    command: job.summary, workdir: cwd, pid: 100, deadlineAt: 0, outputPath: "unused" }, { stop: async () => "stopped" });
  sm.appendMessage({ role: "toolResult", toolName: "shell", toolCallId: "start", timestamp: Date.now(),
    content: [{ type: "text", text: "started" }], details: { job }, isError: false });
  return job;
}

describe("goal runtime compatibility with Pi starting messages", () => {
  it.each([true, false])("waits for the last job before goal continuation or desktop completion (goal: %s)", async seedActiveGoal => {
    // Intent: exercise the actual pi-base registration order and the deferred wake, not a stubbed job predicate.
    initTheme("dark", false);
    const notifications: string[] = [];
    const h = await setup({ seedActiveGoal, notifications, completeAt: count => seedActiveGoal && count === 2 });
    const job = startBackgroundJob(h.cwd);
    await session!.prompt("finish independent work");
    expect(h.requests).toHaveLength(1);
    expect(notifications).toEqual([]);
    expect(finishJob(job.id, "completed", "RECEIPT-ONLY")).toBe(true);
    await session!.waitForIdle();
    expect(h.errors).toEqual([]);
    expect(contextText(h.requests[1])).toContain("RECEIPT-ONLY");
    if (seedActiveGoal) expect(completedGoalStatus()).toBe("complete");
    expect(h.starts).toHaveLength(2);
    expect(notifications).toEqual(["session.completed"]);
  });

  it("stops jobs before yielding to shared LSP shutdown", async () => {
    // Intent: a finishing job must not restart the outgoing session while LSP clients are closing.
    initTheme("dark", false);
    const h = await setup({ notifications: [], completeAt: () => false });
    const job = startBackgroundJob(h.cwd);
    let won: boolean | undefined;
    const shutdown = vi.spyOn(lspManager, "shutdownAll").mockImplementationOnce(async () => {
      won = finishJob(job.id, "completed", "LATE RESULT");
    });
    try {
      await session!.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
      await session!.waitForIdle();
      expect(won).toBe(false);
      expect(h.requests).toEqual([]);
      expect(h.errors).toEqual([]);
    } finally { shutdown.mockRestore(); }
  });

  it("does not restart a goal if Pi aborts after the last assistant reply", async () => {
    // Intent: an Esc late in settlement can leave a normal assistant stop but agent_settled.aborted=true.
    let abort: Promise<void> | undefined;
    const h = await setup({ seedActiveGoal: true, completeAt: count => count === 2,
      beforeSettle: () => { abort ??= session!.abort(); },
    });
    await session!.prompt("stop at the boundary");
    await abort;
    expect(h.errors).toEqual([]);
    expect(h.starts).toHaveLength(1);
    expect(completedGoalStatus()).toBe("paused");
  });

  it("re-arms job wake on explicit /goal resume even when the goal must wait", async () => {
    // Intent: resume cannot start a Run while a job is live, so the command itself must restore its wake.
    initTheme("dark", false);
    let abort: Promise<void> | undefined;
    const h = await setup({ seedActiveGoal: true, notifications: [], completeAt: count => count === 2,
      beforeSettle: () => { abort ??= session!.abort(); },
    });
    const job = startBackgroundJob(h.cwd);
    await session!.prompt("interrupt");
    await abort;
    expect(completedGoalStatus()).toBe("paused");
    await session!.prompt("/goal resume");
    expect(completedGoalStatus()).toBe("active");
    expect(h.requests).toHaveLength(1);
    expect(finishJob(job.id, "completed", "GOAL RECEIPT")).toBe(true);
    await session!.waitForIdle();
    expect(h.errors).toEqual([]);
    expect(h.requests).toHaveLength(3);
    expect(contextText(h.requests[1])).toContain("GOAL RECEIPT");
    expect(completedGoalStatus()).toBe("complete");
  });

  it("re-arms job wake on a new user goal without a user-role message", async () => {
    // Intent: /goal starts a custom Run; after that Run waits, its job must still wake it.
    initTheme("dark", false);
    let abort: Promise<void> | undefined;
    const h = await setup({ notifications: [], completeAt: count => count === 3,
      beforeSettle: () => { abort ??= session!.abort(); },
    });
    const job = startBackgroundJob(h.cwd);
    await session!.prompt("interrupt");
    await abort;
    await session!.prompt("/goal Use the worker report");
    await session!.waitForIdle();
    expect(h.starts[1]?.customKind).toBe("goal_set");
    expect(h.requests).toHaveLength(2);
    expect(finishJob(job.id, "completed", "GOAL RECEIPT")).toBe(true);
    await session!.waitForIdle();
    expect(h.errors).toEqual([]);
    expect(contextText(h.requests[2])).toContain("GOAL RECEIPT");
    expect(completedGoalStatus()).toBe("complete");
  });

  it("keeps exactly one control message per run and preserves the first goal_set guidance", async () => {
    // The idle /goal run must expose its goal_set starting message to the model (not filter it as
    // a duplicate), and the automatic continuation must add only one control message for the
    // second run. The deterministic second request lets the fixture complete the goal normally.
    const { requests, starts, filteredControls, errors, cwd } = await setup({ completeAt: (count) => count === 2 });

    await session!.prompt("/goal Verify the goal runtime fixture");
    await expect.poll(() => requests.length, { timeout: 5000 }).toBe(3);
    await expect.poll(() => session!.isIdle, { timeout: 5000 }).toBe(true);

    expect(starts).toEqual([
      { messageType: "custom", customKind: "goal_set", idle: false },
      { messageType: "custom", customKind: "continuation", idle: false },
    ]);
    expect(historyKinds()).toEqual(["goal_set", "continuation"]);
    expect(filteredControls[0]).toEqual(["goal_set"]);
    expect(filteredControls[1]).toEqual(["continuation"]);
    expect(filteredControls[2]).toEqual([]);

    // First run: the goal_set adoption guidance reaches the provider; the duplicate continuation
    // that the old unconditional hook appended is gone.
    expect(contextText(requests[0])).toContain("has set or replaced the active goal");
    expect(contextText(requests[0])).not.toContain("automatic system reminder");
    // Second run: the automatic continuation carries the continuation guidance.
    expect(contextText(requests[1])).toContain("automatic system reminder");
    expect(contextText(requests[1])).toContain("Verify the goal runtime fixture");

    // The agent system prompt guide survives the update_goal tool call within the same run.
    expect(systemText(requests[1])).toBe(systemText(requests[2]));
    expect(systemText(requests[2])).toContain(cwd);
    expect(systemText(requests[2])).toContain("Goal fixture system instruction.");

    expect(completedGoalStatus()).toBe("complete");
    expect(errors).toEqual([]);
  });

  it("still injects goal guidance for an actual user-triggered run", async () => {
    // A user run started while a goal is active must receive the visible continuation contract;
    // the starting-message skip applies only to the goal's own control messages.
    const { requests, starts, errors } = await setup({ seedActiveGoal: true, completeAt: (count) => count === 1 });

    await session!.sendUserMessage("continue the active goal");
    await expect.poll(() => session!.isIdle, { timeout: 5000 }).toBe(true);

    expect(starts).toEqual([{ messageType: "user", customKind: undefined, idle: false }]);
    expect(historyKinds()).toEqual(["continuation"]);
    expect(contextText(requests[0])).toContain("automatic system reminder");
    expect(completedGoalStatus()).toBe("complete");
    expect(errors).toEqual([]);
  });

  it("still injects goal guidance for an unrelated custom trigger", async () => {
    // A custom run started by another extension carries different details and is not the goal's
    // own starting message, so the current goal still injects its continuation guidance.
    const { requests, starts, errors } = await setup({ seedActiveGoal: true, completeAt: (count) => count === 1 });

    await session!.sendCustomMessage(
      { customType: "unrelated-extension", content: "ping", display: true, details: { kind: "ping" } },
      { triggerTurn: true },
    );
    await expect.poll(() => session!.isIdle, { timeout: 5000 }).toBe(true);

    expect(starts).toEqual([{ messageType: "custom", customKind: "ping", idle: false }]);
    expect(historyKinds().filter((kind) => kind === "continuation")).toHaveLength(1);
    expect(historyKinds()).toContain("ping");
    expect(contextText(requests[0])).toContain("automatic system reminder");
    // The unrelated custom message is not a goal-control message and must remain in context.
    expect(contextText(requests[0])).toContain("\"text\":\"ping\"");
    expect(completedGoalStatus()).toBe("complete");
    expect(errors).toEqual([]);
  });
});
