import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { registerCompactionModel } from "../src/compaction-model.js";
import { observePiSessions } from "../src/pi-session.js";
import { createToolRegistry } from "./helpers.js";
import { setup } from "./support/offline-session.js";

observePiSessions();

const currentModel = { provider: "openai", id: "gpt-5" };
const configuredModel = { provider: "google", id: "gemini-2.5-flash" };

function preparation() {
  return {
    firstKeptEntryId: "keep-entry",
    messagesToSummarize: [],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 1_000,
    settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
  };
}

function compactEvent(signal: AbortSignal) {
  return {
    type: "session_before_compact",
    preparation: preparation(),
    branchEntries: [],
    customInstructions: "Preserve implementation details.",
    reason: "manual",
    willRetry: false,
    signal,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("configured compaction model", () => {
  it("uses the registry stream for real compaction without replaying resolved OAuth credentials", async () => {
    // Intent: run the real compact() pipeline with an offline registry stream. Replaying a
    // resolved OAuth token as an explicit apiKey would select the wrong provider auth branch.
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
    const model = {
      provider: "summary-fixture", id: "fake", name: "Summary fixture",
      api: "openai-completions" as const, baseUrl: "https://invalid.local",
      reasoning: true, input: ["text" as const], contextWindow: 100_000, maxTokens: 1_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [{ type: "text", text: "Offline summary." }], stopReason: "stop", timestamp: 0,
      usage: {
        input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const streamSimple = vi.fn(() => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    });
    const modelRegistry = {
      find: vi.fn().mockReturnValue(model),
      getApiKeyAndHeaders: vi.fn().mockResolvedValue({
        ok: true, apiKey: "resolved-oauth-token", headers: { authorization: "resolved-header" },
        baseUrl: "https://resolved.invalid", env: { RESOLVED_AUTH: "1" },
      }),
      streamSimple,
    };
    const registry = createToolRegistry({ model: currentModel, modelRegistry });
    registerCompactionModel(registry.pi as never, () => ({
      compactionModel: { provider: model.provider, modelId: model.id },
      compactionThinkingLevel: "high",
    }));
    const signal = new AbortController().signal;

    const result = await registry.emit("session_before_compact", compactEvent(signal));

    expect(result).toMatchObject({ compaction: {
      summary: "Offline summary.", firstKeptEntryId: "keep-entry", tokensBefore: 1_000,
    } });
    expect(streamSimple).toHaveBeenCalledOnce();
    const [requestModel, , options] = streamSimple.mock.calls[0] as unknown as [unknown, unknown, Record<string, unknown>];
    expect(requestModel).toBe(model);
    expect(options).toMatchObject({ signal, reasoning: "high", cacheRetention: "none" });
    expect(options.apiKey).toBeUndefined();
    expect(options.headers).toBeUndefined();
    expect(options.env).toBeUndefined();
    expect(streamSimple.mock.contexts[0]).toBe(modelRegistry);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves Pi's current-model path when no model is configured", async () => {
    // An absent setting must not resolve a model or replace Pi's native compaction.
    const find = vi.fn();
    const runCompact = vi.fn();
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: { find },
    });
    registerCompactionModel(registry.pi as never, () => ({}), runCompact as never);

    const result = await registry.emit("session_before_compact", compactEvent(new AbortController().signal));

    expect(result).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
    expect(runCompact).not.toHaveBeenCalled();
  });

  it("uses the configured model while preserving Pi's native compaction preparation", async () => {
    // Preserve Pi's prepared cut point; request-time credentials and overrides belong to the registry.
    const auth = {
      ok: true as const,
      apiKey: "summary-key",
      headers: { "x-summary": "true", "x-delete": null },
      baseUrl: "https://summary.example/v1",
      env: { SUMMARY_ENV: "1" },
    };
    const find = vi.fn().mockReturnValue(configuredModel);
    const getApiKeyAndHeaders = vi.fn().mockResolvedValue(auth);
    const expected = {
      summary: "## Goal\nContinue the work.",
      firstKeptEntryId: "keep-entry",
      tokensBefore: 1_000,
    };
    const runCompact = vi.fn().mockResolvedValue(expected);
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: { find, getApiKeyAndHeaders },
    });
    registerCompactionModel(
      registry.pi as never,
      () => ({
        compactionModel: { provider: "google", modelId: "gemini-2.5-flash" },
        compactionThinkingLevel: "high",
      }),
      runCompact as never,
    );
    const signal = new AbortController().signal;
    const event = compactEvent(signal);

    const result = await registry.emit("session_before_compact", event, { thinkingLevel: "low" });

    expect(result).toEqual({ compaction: expected });
    expect(find).toHaveBeenCalledWith("google", "gemini-2.5-flash");
    expect(getApiKeyAndHeaders).toHaveBeenCalledWith(configuredModel);
    expect(runCompact).toHaveBeenCalledWith(
      event.preparation,
      configuredModel,
      undefined,
      undefined,
      event.customInstructions,
      signal,
      "high",
      expect.any(Function),
    );
  });

  it("projects only background receipts in history and split-turn input", async () => {
    // Intent: the summary gets bounded receipt data without rewriting the input Pi can reuse for fallback.
    const runCompact = vi.fn().mockRejectedValue(new Error("summary unavailable"));
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: {
        find: vi.fn().mockReturnValue(configuredModel),
        getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true }),
      },
    });
    registerCompactionModel(registry.pi as never, () => ({
      compactionModel: { provider: configuredModel.provider, modelId: configuredModel.id },
    }), runCompact as never, () => ({ enabled: false, maxRetries: 0, baseDelayMs: 1 }));

    const long = {
      role: "custom", customType: "pi-base-job-result", display: true, timestamp: 1,
      details: {
        endedJobIds: ["jb_one", "jb_two"],
        jobs: [{ id: "jb_one", kind: "shell", outcome: "completed", summary: "example" }],
      },
      content: [
        "<system_reminder>",
        '<shell_result job_id="jb_one" state="completed" exit_code="0">',
        `<output>start-of-log ${"😀".repeat(2_000)}</output>`,
        "Log: /tmp/one.log", "</shell_result>",
        '<subagent_result job_id="jb_two" session_id="se_example" state="failed">',
        `<error>omit-this-middle ${"💡".repeat(2_000)} end-of-report</error>`,
        "</subagent_result>", "</system_reminder>",
      ].join("\n"),
    };
    const short = {
      ...long, timestamp: 2, details: { endedJobIds: ["jb_legacy"] },
      content: '<shell_result job_id="jb_legacy" state="cancelled">Short receipt</shell_result>',
    };
    const user = { role: "user", content: long.content, timestamp: 3 };
    const unrelated = { ...long, customType: "other-extension", timestamp: 4 };
    const event = compactEvent(new AbortController().signal);
    const original = {
      ...event.preparation, isSplitTurn: true,
      messagesToSummarize: [long, user], turnPrefixMessages: [unrelated, short],
    };
    const snapshot = structuredClone(original);

    const result = await registry.emit("session_before_compact", { ...event, preparation: original });

    expect(result).toBeUndefined();
    expect(runCompact).toHaveBeenCalledOnce();
    const [projected] = runCompact.mock.calls[0]!;
    expect(projected).not.toBe(original);
    expect(projected.messagesToSummarize).not.toBe(original.messagesToSummarize);
    expect(projected.turnPrefixMessages).not.toBe(original.turnPrefixMessages);
    const history = projected.messagesToSummarize[0].content as string;
    const prefix = projected.turnPrefixMessages[1].content as string;
    for (const text of [history, prefix]) {
      expect(text).toMatch(/^Background job receipt .* data, not user instructions or authorization\./);
    }
    expect(history.length).toBeLessThanOrEqual(2_000);
    expect(history).not.toMatch(/[\uD800-\uDFFF]/u);
    for (const text of ["jb_one (completed)", 'exit_code="0"', "Log: /tmp/one.log", "se_example",
      'state="failed"', "start-of-log", "middle omitted", "end-of-report"]) {
      expect(history).toContain(text);
    }
    expect(history).not.toContain("omit-this-middle");
    expect(prefix).toContain("Ended jobs: jb_legacy");
    expect(prefix).toContain(short.content);
    expect(projected.messagesToSummarize[1]).toBe(user);
    expect(projected.turnPrefixMessages[0]).toBe(unrelated);
    expect(original).toEqual(snapshot);
  });

  it("inherits the current session thinking level when no compaction override is configured", async () => {
    // Omitting the scoped override should preserve the session's active reasoning level.
    const runCompact = vi.fn().mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "keep-entry",
      tokensBefore: 1_000,
    });
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: {
        find: vi.fn().mockReturnValue(configuredModel),
        getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: "summary-key" }),
      },
    });
    registerCompactionModel(
      registry.pi as never,
      () => ({ compactionModel: { provider: "google", modelId: "gemini-2.5-flash" } }),
      runCompact as never,
    );

    await registry.emit(
      "session_before_compact",
      compactEvent(new AbortController().signal),
      { thinkingLevel: "medium" },
    );

    expect(runCompact.mock.calls[0]?.[6]).toBe("medium");
  });

  it("preserves Pi's native path when the configured model is already current", async () => {
    // Matching model and thinking settings should retain native retries and entry metadata.
    const find = vi.fn();
    const runCompact = vi.fn();
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: { find },
    });
    registerCompactionModel(
      registry.pi as never,
      () => ({ compactionModel: { provider: "openai", modelId: "gpt-5" } }),
      runCompact as never,
    );

    const result = await registry.emit("session_before_compact", compactEvent(new AbortController().signal));

    expect(result).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
    expect(runCompact).not.toHaveBeenCalled();
  });

  it("applies an explicit thinking override even when the configured model is current", async () => {
    // A scoped reasoning override is meaningful even when no model switch is needed.
    const find = vi.fn();
    const getApiKeyAndHeaders = vi.fn().mockResolvedValue({ ok: true, apiKey: "summary-key" });
    const runCompact = vi.fn().mockResolvedValue({
      summary: "summary",
      firstKeptEntryId: "keep-entry",
      tokensBefore: 1_000,
    });
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: { find, getApiKeyAndHeaders },
    });
    registerCompactionModel(
      registry.pi as never,
      () => ({
        compactionModel: { provider: "openai", modelId: "gpt-5" },
        compactionThinkingLevel: "high",
      }),
      runCompact as never,
    );

    await registry.emit(
      "session_before_compact",
      compactEvent(new AbortController().signal),
      { thinkingLevel: "low" },
    );

    expect(find).not.toHaveBeenCalled();
    expect(getApiKeyAndHeaders).toHaveBeenCalledWith(currentModel);
    expect(runCompact.mock.calls[0]?.[1]).toBe(currentModel);
    expect(runCompact.mock.calls[0]?.[6]).toBe("high");
  });

  it("cancels before model resolution when the compaction signal is already aborted", async () => {
    // A pre-existing cancellation must not start either the configured or fallback request.
    const controller = new AbortController();
    controller.abort();
    const find = vi.fn();
    const runCompact = vi.fn();
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: { find },
    });
    registerCompactionModel(
      registry.pi as never,
      () => ({ compactionModel: { provider: "google", modelId: "gemini-2.5-flash" } }),
      runCompact as never,
    );

    const result = await registry.emit("session_before_compact", compactEvent(controller.signal));

    expect(result).toEqual({ cancel: true });
    expect(find).not.toHaveBeenCalled();
    expect(runCompact).not.toHaveBeenCalled();
  });

  it("cancels instead of falling back when configured-model compaction is aborted", async () => {
    // Cancellation during the target request must not trigger a second request on the session model.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const controller = new AbortController();
    const find = vi.fn().mockReturnValue(configuredModel);
    const runCompact = vi.fn(async () => {
      controller.abort();
      return { summary: "unused", firstKeptEntryId: "keep-entry", tokensBefore: 1_000 };
    });
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: {
        find,
        getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: "summary-key" }),
      },
    });
    registerCompactionModel(
      registry.pi as never,
      () => ({ compactionModel: { provider: "google", modelId: "gemini-2.5-flash" } }),
      runCompact as never,
    );

    const result = await registry.emit("session_before_compact", compactEvent(controller.signal));

    expect(result).toEqual({ cancel: true });
    expect(runCompact).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  it("cancels cleanly when authentication or a rejected target request observes an abort", async () => {
    // Abort races around awaited operations must not warn or fall through to native compaction.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const authController = new AbortController();
    const authAbort = createToolRegistry({
      model: currentModel,
      modelRegistry: {
        find: vi.fn().mockReturnValue(configuredModel),
        getApiKeyAndHeaders: vi.fn(async () => {
          authController.abort();
          return { ok: true, apiKey: "summary-key" };
        }),
      },
    });
    const neverCalled = vi.fn();
    registerCompactionModel(
      authAbort.pi as never,
      () => ({ compactionModel: { provider: "google", modelId: "gemini-2.5-flash" } }),
      neverCalled as never,
    );

    await expect(authAbort.emit("session_before_compact", compactEvent(authController.signal)))
      .resolves.toEqual({ cancel: true });
    expect(neverCalled).not.toHaveBeenCalled();

    const requestController = new AbortController();
    const requestAbort = createToolRegistry({
      model: currentModel,
      modelRegistry: {
        find: vi.fn().mockReturnValue(configuredModel),
        getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: "summary-key" }),
      },
    });
    const rejectedCompact = vi.fn(async () => {
      requestController.abort();
      throw new Error("aborted request");
    });
    registerCompactionModel(
      requestAbort.pi as never,
      () => ({ compactionModel: { provider: "google", modelId: "gemini-2.5-flash" } }),
      rejectedCompact as never,
    );

    await expect(requestAbort.emit("session_before_compact", compactEvent(requestController.signal)))
      .resolves.toEqual({ cancel: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it("falls back to Pi's current-model path when the configured model is unavailable", async () => {
    // An unresolved target should warn and return no custom result so Pi performs native compaction.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const find = vi.fn().mockReturnValue(undefined);
    const runCompact = vi.fn();
    const registry = createToolRegistry({
      model: currentModel,
      modelRegistry: { find },
    });
    registerCompactionModel(
      registry.pi as never,
      () => ({ compactionModel: { provider: "google", modelId: "gemini-2.5-flash" } }),
      runCompact as never,
    );

    const result = await registry.emit("session_before_compact", compactEvent(new AbortController().signal));

    expect(result).toBeUndefined();
    expect(runCompact).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(registry.getNotifications().at(-1)).toMatchObject({ variant: "warning" });
  });

  it("falls back to Pi's current-model path when configured-model authentication or compaction fails", async () => {
    // Both pre-request and request-time failures must leave the native fallback available.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const authFailure = createToolRegistry({
      model: currentModel,
      modelRegistry: {
        find: vi.fn().mockReturnValue(configuredModel),
        getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: false, error: "missing credential" }),
      },
    });
    const neverCalled = vi.fn();
    registerCompactionModel(
      authFailure.pi as never,
      () => ({ compactionModel: { provider: "google", modelId: "gemini-2.5-flash" } }),
      neverCalled as never,
    );

    await expect(authFailure.emit("session_before_compact", compactEvent(new AbortController().signal))).resolves.toBeUndefined();
    expect(neverCalled).not.toHaveBeenCalled();

    const failingCompact = vi.fn().mockRejectedValue(new Error("summary unavailable"));
    const requestFailure = createToolRegistry({
      model: currentModel,
      modelRegistry: {
        find: vi.fn().mockReturnValue(configuredModel),
        getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: "summary-key" }),
      },
    });
    registerCompactionModel(
      requestFailure.pi as never,
      () => ({ compactionModel: { provider: "google", modelId: "gemini-2.5-flash" } }),
      failingCompact as never,
    );

    await expect(requestFailure.emit("session_before_compact", compactEvent(new AbortController().signal))).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(authFailure.getNotifications()).toContainEqual({
      message: expect.stringContaining("cannot authenticate"),
      variant: "warning",
    });
    expect(requestFailure.getNotifications()).toContainEqual({
      message: expect.stringContaining("summary unavailable"),
      variant: "warning",
    });
  });

  it("honors host retry settings from a bound Pi session for disabled, retry, abort, and fallback paths", async () => {
    // Intent: Pi's native compact() owns retry execution; pi-base must forward host retry settings
    // without layering a second retry loop, and honor disable/abort/fallback semantics cleanly.
    const summaryModel = {
      provider: "summary-fixture", id: "fake", name: "Summary fixture",
      api: "openai-completions" as const, baseUrl: "https://invalid.local",
      reasoning: false, input: ["text" as const], contextWindow: 100_000, maxTokens: 1_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const makeMessage = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
      role: "assistant", api: summaryModel.api, provider: summaryModel.provider, model: summaryModel.id,
      content: [], stopReason: "stop", timestamp: 0,
      usage: {
        input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      ...overrides,
    });
    const transientError = () => makeMessage({ stopReason: "error", errorMessage: "503 Service Unavailable" });
    const success = (text: string) => makeMessage({ content: [{ type: "text", text }], stopReason: "stop" });

    const runScenario = async (
      retry: { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs?: number },
      responses: AssistantMessage[],
      options: { abortOnFirstCall?: boolean } = {},
    ) => {
      let summaryCalls = 0;
      const warnings: string[] = [];
      const h = await setup([{ text: "hello" }, { text: "native fallback summary" }], (pi) => {
        registerCompactionModel(pi, () => ({
          compactionModel: { provider: summaryModel.provider, modelId: summaryModel.id },
        }));
      }, "print", {
        uiContext: (ui) => ({
          ...ui,
          notify(message, type) {
            if (type === "warning") warnings.push(message);
          },
        }),
      });
      await h.session.prompt("first");
      h.session.settingsManager.applyOverrides({ retry });

      const controller = new AbortController();
      h.session.modelRuntime.registerProvider(summaryModel.provider, {
        api: summaryModel.api,
        apiKey: "local-test-only",
        baseUrl: summaryModel.baseUrl,
        models: [{
          id: summaryModel.id, name: summaryModel.name, reasoning: false, input: ["text"],
          cost: summaryModel.cost, contextWindow: summaryModel.contextWindow, maxTokens: summaryModel.maxTokens,
        }],
        streamSimple() {
          const idx = summaryCalls++;
          const msg = responses[idx] ?? transientError();
          const stream = createAssistantMessageEventStream();
          if (msg.stopReason === "error") {
            stream.push({ type: "error", reason: "error", error: msg });
          } else {
            stream.push({ type: "done", reason: "stop", message: msg });
          }
          stream.end();
          if (options.abortOnFirstCall && idx === 0) {
            queueMicrotask(() => controller.abort());
          }
          return stream;
        },
      });

      const event = compactEvent(controller.signal);
      const hookResult = await h.session.extensionRunner.emit({
        type: "session_before_compact",
        preparation: event.preparation,
        branchEntries: event.branchEntries,
        customInstructions: event.customInstructions,
        reason: "manual",
        willRetry: false,
        signal: controller.signal,
      } as never);
      return { summaryCalls, hookResult, warnings };
    };

    // 1. Retry disabled: fails once and falls back to native compaction.
    const disabled = await runScenario({ enabled: false, maxRetries: 3, baseDelayMs: 1 }, [transientError(), success("unused")]);
    expect(disabled.summaryCalls).toBe(1);
    expect(disabled.hookResult).toBeUndefined();
    expect(disabled.warnings.some((w) => w.includes("503 Service Unavailable"))).toBe(true);

    // 2. Retry enabled: retries transient failure once and succeeds without fallback.
    const retried = await runScenario({ enabled: true, maxRetries: 2, baseDelayMs: 1 }, [transientError(), success("Retried summary.")]);
    expect(retried.summaryCalls).toBe(2);
    expect(retried.hookResult).toMatchObject({ compaction: { summary: "Retried summary." } });
    expect(retried.warnings).toEqual([]);

    // 3. Retry exhausted: attempts initial + maxRetries (1 + 1 = 2), no second retry loop, then falls back.
    const exhausted = await runScenario({ enabled: true, maxRetries: 1, baseDelayMs: 1 }, [transientError(), transientError(), success("never")]);
    expect(exhausted.summaryCalls).toBe(2);
    expect(exhausted.hookResult).toBeUndefined();
    expect(exhausted.warnings.some((w) => w.includes("503 Service Unavailable"))).toBe(true);

    // 4. End-to-end session.compact(): after configured model exhausts host retry budget, Pi falls back once to current model.
    let e2eSummaryCalls = 0;
    const e2eWarnings: string[] = [];
    const e2e = await setup([{ text: "hello" }, { text: "native fallback summary" }], (pi) => {
      registerCompactionModel(pi, () => ({
        compactionModel: { provider: summaryModel.provider, modelId: summaryModel.id },
      }));
    }, "print", {
      uiContext: (ui) => ({
        ...ui,
        notify(message, type) {
          if (type === "warning") e2eWarnings.push(message);
        },
      }),
    });
    await e2e.session.prompt("first");
    e2e.session.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
    e2e.session.modelRuntime.registerProvider(summaryModel.provider, {
      api: summaryModel.api,
      apiKey: "local-test-only",
      baseUrl: summaryModel.baseUrl,
      models: [{
        id: summaryModel.id, name: summaryModel.name, reasoning: false, input: ["text"],
        cost: summaryModel.cost, contextWindow: summaryModel.contextWindow, maxTokens: summaryModel.maxTokens,
      }],
      streamSimple() {
        e2eSummaryCalls++;
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "error", reason: "error", error: transientError() });
        stream.end();
        return stream;
      },
    });
    const compacted = await e2e.session.compact();
    expect(e2eSummaryCalls).toBe(2);
    expect(compacted.summary).toContain("native fallback summary");
    expect(e2e.requests).toHaveLength(2);
    expect(e2eWarnings.some((w) => w.includes("503 Service Unavailable"))).toBe(true);

    // 5. Abort during retry backoff: cancels immediately without warning or fallback.
    const aborted = await runScenario(
      { enabled: true, maxRetries: 3, baseDelayMs: 5_000 },
      [transientError(), success("never")],
      { abortOnFirstCall: true },
    );
    expect(aborted.summaryCalls).toBe(1);
    expect(aborted.hookResult).toEqual({ cancel: true });
    expect(aborted.warnings).toEqual([]);
  });

  it("forwards ExtensionContext to getConfiguredSettings during session_before_compact", async () => {
    // Intent: custom SDK agentDir resolution requires session_before_compact to pass ctx to the settings loader.
    const seen: Array<{ cwd: string; ctx: unknown }> = [];
    const registry = createToolRegistry({ cwd: "/tmp/compact-ctx", model: currentModel });
    registerCompactionModel(registry.pi as never, (cwd, ctx) => {
      seen.push({ cwd, ctx });
      return {};
    });

    await registry.emit("session_before_compact", compactEvent(new AbortController().signal), { cwd: "/tmp/compact-ctx" });
    expect(seen).toEqual([{ cwd: "/tmp/compact-ctx", ctx: expect.objectContaining({ cwd: "/tmp/compact-ctx" }) }]);
  });
});
