import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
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
