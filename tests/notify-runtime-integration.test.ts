import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { registerJobsTools } from "../src/jobs/jobs-tool.js";
import { finishJob, startJob, stopJobs } from "../src/jobs/control.js";
import { hasActiveJobWait, hasPendingJobWake } from "../src/jobs/delivery.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { newJobId } from "../src/jobs/ids.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { registerNotifySupport, type PiBaseNotifyKind } from "../src/notify.js";
import { observePiSessions } from "../src/pi-session.js";

describe("notify with Pi's retry lifecycle", () => {
  // Replay the interactive Escape action against the actual SDK wait. Real retry exhaustion
  // and a runtime override disabling retry must still send the final error on settlement.
  it.each([
    { scenario: "cancelled", requests: 1, retries: 1, notifications: [] },
    { scenario: "disabled", requests: 1, retries: 0, notifications: ["session.error"] },
    { scenario: "exhausted", requests: 2, retries: 1, notifications: ["session.error"] },
  ])("handles $scenario retry", async (expected) => {
    const cwd = await mkdtemp(join(process.env.PI_CODING_AGENT_DIR!, "notify-runtime-"));
    const agentDir = join(cwd, "agent");
    await mkdir(agentDir);
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 1 } }));
    const settingsManager = SettingsManager.create(cwd, agentDir);
    settingsManager.setProjectTrusted(false);
    settingsManager.applyOverrides({
      retry: { baseDelayMs: expected.scenario === "cancelled" ? 2_000 : 1 },
      compaction: { enabled: false },
    });

    let requests = 0;
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"), modelsPath: null,
      modelsStorePath: join(agentDir, "models-store.json"),
      refreshOnCreate: true, allowModelNetwork: false,
    });
    runtime.registerProvider("notify-fixture", {
      api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
      models: [{
        id: "fake", name: "Fake", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000, maxTokens: 1_000,
      }],
      streamSimple(model) {
        requests++;
        const message: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content: [], stopReason: "error", errorMessage: "HTTP 429 overloaded", timestamp: Date.now(),
          usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: message });
        stream.push({ type: "error", reason: "error", error: message });
        return stream;
      },
    });

    observePiSessions();
    const notifications: PiBaseNotifyKind[] = [];
    const settled: boolean[] = [];
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true,
      extensionFactories: [{ name: "notify", factory: (pi) => {
        registerNotifySupport(pi, {
          loadSettings: () => ({ settings: { notify: { agentEnd: true } } }) as never,
          sendNotification: async ({ kind }) => { notifications.push(kind); },
        });
        pi.on("agent_settled", (event) => { settled.push(event.aborted); });
      } }],
    });
    await resourceLoader.reload();
    expect(resourceLoader.getExtensions().errors).toEqual([]);
    const { session } = await createAgentSession({
      cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
      model: runtime.getModel("notify-fixture", "fake")!, sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      // A distinct UI object enables desktop notifications without opening a terminal UI.
      const errors: unknown[] = [];
      await session.bindExtensions({
        mode: "tui", uiContext: { ...session.extensionRunner.getUIContext() },
        onError: (error) => errors.push(error),
      });
      if (expected.scenario === "disabled") settingsManager.applyOverrides({ retry: { enabled: false } });

      let retries = 0;
      let cancelledWhileWaiting = false;
      session.subscribe((event) => {
        if (event.type !== "auto_retry_start") return;
        retries++;
        if (expected.scenario === "cancelled") {
          // Pi installs its backoff abort controller immediately after emitting retry start.
          queueMicrotask(() => {
            cancelledWhileWaiting = session.isRetrying;
            session.abortRetry();
          });
        }
      });
      await session.prompt("Run the offline notification fixture");
      expect(errors).toEqual([]);
      expect(requests).toBe(expected.requests);
      expect(retries).toBe(expected.retries);
      expect(cancelledWhileWaiting).toBe(expected.scenario === "cancelled");
      expect(settled).toEqual([false]);
      expect(notifications).toEqual(expected.notifications);
    } finally {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  });
});

describe("notify with job_wait and managed background jobs (T12)", () => {
  async function runWaitNotifyScenario(scenario: "natural-complete" | "silent-user-stop-during-wait") {
    const cwd = await mkdtemp(join(process.env.PI_CODING_AGENT_DIR!, "notify-wait-"));
    const agentDir = join(cwd, "agent");
    await mkdir(agentDir);
    const settingsManager = SettingsManager.create(cwd, agentDir);
    settingsManager.setProjectTrusted(false);
    settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });

    const startedIds: string[] = [];
    let reqCount = 0;
    const notifications: PiBaseNotifyKind[] = [];
    const settledEvents: boolean[] = [];

    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"), modelsPath: null,
      modelsStorePath: join(agentDir, "models-store.json"),
      refreshOnCreate: true, allowModelNetwork: false,
    });
    runtime.registerProvider("notify-wait", {
      api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
      models: [{
        id: "fake", name: "Fake", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000, maxTokens: 1_000,
      }],
      streamSimple(model) {
        reqCount++;
        const base = {
          role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
          timestamp: Date.now(),
          usage: {
            input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        let message: AssistantMessage;
        if (reqCount === 1) {
          message = {
            ...base, stopReason: "toolUse",
            content: [{ type: "toolCall", id: "c1", name: "shell", arguments: {} }],
          };
        } else if (reqCount === 2) {
          // Tool-only job_wait yield!
          message = {
            ...base, stopReason: "toolUse",
            content: [{ type: "toolCall", id: "c2", name: "job_wait", arguments: { ids: [startedIds[0]!] } }],
          };
        } else {
          message = {
            ...base, stopReason: "stop",
            content: [{ type: "text", text: "FINAL_USER_ANSWER" }],
          };
        }
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
        return stream;
      },
    });

    observePiSessions();
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true,
      extensionFactories: [{
        name: "notify-wait-ext",
        factory: (pi) => {
          registerJobsTools(pi);
          registerJobSupport(pi);
          registerNotifySupport(pi, {
            loadSettings: () => ({ settings: { notify: { agentEnd: true } } }) as never,
            sendNotification: async ({ kind }) => { notifications.push(kind); },
            hasUnfinishedJobs: (sessionId) =>
              jobRegistry.hasUnfinished(sessionId) || hasPendingJobWake(sessionId) || hasActiveJobWait(sessionId),
          });
          pi.registerTool({
            name: "shell",
            label: "shell",
            description: "Start a managed background job.",
            parameters: Type.Object({}),
            async execute(_id, _params, _sig, _upd, ctx) {
              const owner = ctx.sessionManager.getSessionId();
              const job = {
                id: newJobId(), kind: "shell" as const, ownerSessionId: owner, rootSessionId: owner,
                command: "echo hi", workdir: cwd, outputPath: join(cwd, "out.log"), pid: 0,
                deadlineAt: Date.now() + 60_000, summary: "bg work", startedAt: Date.now(), state: "running" as const,
              };
              startJob(job, {
                stop: async (reason, cause) => `<shell_result job_id="${job.id}" state="cancelled" reason="${reason}" cause="${cause}"><output /></shell_result>`,
              });
              startedIds.push(job.id);
              return {
                content: [{ type: "text", text: `Started ${job.id}` }],
                details: { job: { id: job.id, kind: "shell", summary: job.summary, outputPath: job.outputPath } },
              };
            },
          });
          pi.on("agent_settled", (event) => { settledEvents.push(event.aborted); });
        },
      }],
    });
    await resourceLoader.reload();
    expect(resourceLoader.getExtensions().errors).toEqual([]);
    const { session } = await createAgentSession({
      cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
      model: runtime.getModel("notify-wait", "fake")!, sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      const errors: unknown[] = [];
      await session.bindExtensions({
        mode: "tui",
        uiContext: { ...session.extensionRunner.getUIContext() },
        onError: (error) => errors.push(error),
      });
      const owner = session.sessionManager.getSessionId();
      await session.prompt("start work and wait");
      expect(errors).toEqual([]);
      expect(hasActiveJobWait(owner)).toBe(true);
      expect(settledEvents).toEqual([false]);
      // Tool-only job_wait yield MUST emit 0 session.completed notifications!
      expect(notifications).toEqual([]);

      if (scenario === "silent-user-stop-during-wait") {
        // User stops the target job quietly via /jobs -> 0 extra model turns AND 0 session.completed notifications!
        await stopJobs([startedIds[0]!], "user", "jobs_panel");
        await expect.poll(() => jobRegistry.hasUnfinished(owner)).toBe(false);
        expect(hasActiveJobWait(owner)).toBe(false);
        expect(reqCount).toBe(2);
        expect(notifications).toEqual([]);
      } else {
        // Target job completes -> wakes model -> true final text answer emits exactly 1 session.completed!
        finishJob(startedIds[0]!, "completed", `<shell_result job_id="${startedIds[0]}" state="completed"><output>DONE</output></shell_result>`);
        await expect.poll(() => settledEvents.length).toBe(2);
        expect(reqCount).toBe(3);
        expect(notifications).toEqual(["session.completed"]);
      }
      expect(errors).toEqual([]);
    } finally {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  }

  it("emits 0 notifications during tool-only job_wait yield and exactly 1 after final reply", async () => {
    // Intent: T12 — yielding with job_wait does not trigger a false session.completed notification;
    // only the true final reply after target completion emits one session.completed.
    await runWaitNotifyScenario("natural-complete");
  });

  it("emits 0 notifications when a user silently stops the waited job via /jobs", async () => {
    // Intent: T12 — stopping the waited target quietly clears the wait without a false completion alert.
    await runWaitNotifyScenario("silent-user-stop-during-wait");
  });
});
