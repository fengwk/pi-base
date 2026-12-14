import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { AgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import piBaseExtension from "../src/index-impl.js";
import { AGENT_STATE_ENTRY } from "../src/agent-support.js";
import { jobRegistry, type SubagentJob } from "../src/jobs/registry.js";
import { startJob } from "../src/jobs/control.js";
import { adaptChild, createRealSubagentFactory } from "../src/subagent/adapter.js";
import { readDepth, readRootSessionId } from "../src/subagent/depth.js";
import { setSubagentPermissionHost, clearSubagentPermissionHost } from "../src/subagent/permission-host.js";
import { runSubagent } from "../src/subagent/runner.js";
import { findSubagentSessionPath, getPersistedSubagentView, readPersistedAgentType } from "../src/subagent/session-view.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { cleanups, gate, setup } from "./support/offline-session.js";

const CURRENT_ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

initTheme("dark", false);

it.each(["switch", "missing", "withdraw", "withdraw after tool"])("applies the real child loadout transaction: %s", async mode => {
  // Intent: model, thinking, tools, system patch and recorded role must agree on the very first switched request.
  const release = gate(), reached = gate(), prepare = gate();
  cleanups.push(release.open, prepare.open);
  const requests: TranscriptContext[] = [];
  const afterTool = mode === "withdraw after tool";
  const { session, pi, requests: initial } = await setup(afterTool
    ? [{ toolCall: "noop" }, { text: "original result" }]
    : [{ text: "previous", wait: release.wait }], api => {
    api.registerProvider("role-test", {
      api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
      models: [{ id: "other", name: "Other", reasoning: true, input: ["text"], contextWindow: 100000,
        maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple(model, context) {
        requests.push(structuredClone(context));
        const response: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", content: [{ type: "text", text: "switched report" }], timestamp: Date.now() };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: response });
        stream.push({ type: "done", reason: "stop", message: response });
        return stream;
      },
    });
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir);
      await writeFile(join(dir, "other.md"), `---\nname: other\nmodel: role-test/${mode === "missing" ? "absent" : "other"}\nthinkingLevel: high\ntools: [read]\n---\nROLE-PATCH`);
    });
    api.on("turn_end", async event => { if (afterTool && !event.turnIndex) await release.wait; });
    api.on("turn_start", async (_, ctx) => {
      if (mode.startsWith("withdraw") && ctx.model?.id === "other") { reached.open(); await prepare.wait; }
    });
    piBaseExtension(api);
  }, "print", { persistedSession: true });
  cleanups.push(async () => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); });
  const { sessionManager: sm } = session;
  const parent = { sessionManager: { getSessionId: () => "parent", getEntries: () => [] } } as unknown as ExtensionContext;
  const start = gate();
  let id = "";
  const run = runSubagent(parent, { agentType: "default", childDepth: 2, prompt: "initial", maxTurns: 1, onStarted(job) { id = job.id; start.open(); } }, {
    spawn: async () => adaptChild(session, sm.getCwd(), "default", async () => undefined),
    resume: async () => { throw Error("unexpected resume"); },
  });
  await start.wait;
  const controller = new AbortController();
  const queue = getSteerQueue(id)!;
  const reply = queue.enqueue("INPUT-1", "other", 3, controller.signal);
  const implicit = mode === "switch" ? queue.enqueue("INPUT-2", undefined) : undefined;
  release.open();
  if (mode.startsWith("withdraw")) {
    await reached.wait;
    controller.abort();
    try { expect((await reply).delivered).toBe(false); } finally { prepare.open(); }
  }
  const result = await run;
  const history = SessionManager.open(sm.getSessionFile()!).getBranch();
  // Intent: a withdrawn switch must not strand the original role's tool results or skip its budget reminder.
  if (afterTool) {
    expect(result).toMatchObject({ state: "completed", report: "original result" });
    expect(initial).toHaveLength(2);
    expect(JSON.stringify(initial[1])).toContain("noop ok");
    expect(JSON.stringify(initial[1])).toContain("delegated task turn budget");
    expect(JSON.stringify(initial[1])).not.toContain("INPUT-1");
    expect(getCurrentTools(initial[1].messages)).toEqual(getCurrentTools(initial[0].messages));
  } else expect(initial).toHaveLength(1);
  expect((await reply).delivered).toBe(mode === "switch");
  if (mode !== "switch") {
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(history)).not.toContain("INPUT-1");
    expect(session.model?.id).toBe("fake");
    expect(readPersistedAgentType(history)).not.toBe("other");
    // Intent: confirmed rollback rejects only that steer and lets the original role finish cleanly with no empty request.
    if (mode === "missing") {
      expect(result).toMatchObject({ state: "completed", report: "previous" });
      expect(await reply).toMatchObject({ delivered: false, reason: "failed", error: expect.stringContaining('could not switch to "other"') });
    }
    return;
  }
  expect(await implicit).toMatchObject({ delivered: true, action: { agentType: "other" } });
  expect(requests).toHaveLength(1);
  expect(result.report).toBe("switched report");
  expect(pi.getThinkingLevel()).toBe("high");
  expect(getCurrentTools(requests[0].messages).map(tool => tool.name)).toEqual(["read"]);
  const text = JSON.stringify(requests[0]);
  expect(text).toContain("ROLE-PATCH");
  expect(text.split("INPUT-1")).toHaveLength(2);
  expect(text.indexOf("ROLE-PATCH")).toBeLessThan(text.indexOf("INPUT-1"));
  expect(text.indexOf("INPUT-1")).toBeLessThan(text.indexOf("INPUT-2"));
  expect(readPersistedAgentType(history)).toBe("other");
});

it("keeps original role permissions, budget, follow-up queue, and descendants alive after confirmed switch rollback", async () => {
  // Intent: E2 confirmed switch rollback rejects only the failing steer, leaving permissions, follow-up steers,
  // active descendants, and unread tool/budget handling intact under the original role.
  const releaseFirst = gate();
  cleanups.push(releaseFirst.open);
  const { session, pi, requests } = await setup([
    { toolCall: "read", args: { path: "note.txt" } },
    { text: "after followup and budget" },
  ], api => {
    api.on("session_start", async (_, ctx) => {
      await writeFile(join(ctx.cwd, "note.txt"), "hello", "utf8");
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER-ROLE");
      await writeFile(join(dir, "broken.md"), "---\nname: broken\nmodel: missing-provider/absent\ntools: [shell]\n---\nBROKEN-ROLE");
    });
    api.on("turn_end", async event => { if (!event.turnIndex) await releaseFirst.wait; });
    piBaseExtension(api);
  }, "print", { persistedSession: true });
  cleanups.push(async () => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); });
  const sm = session.sessionManager;
  sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: "reader" });
  await session.extensionRunner.emit({ type: "session_start", reason: "startup" });

  const parent = { sessionManager: { getSessionId: () => "parent-rb", getEntries: () => [] } } as unknown as ExtensionContext;
  const started = gate();
  let job!: SubagentJob;
  const run = runSubagent(parent, {
    agentType: "reader", childDepth: 2, prompt: "read file", maxTurns: 1,
    onStarted(j) { job = j; started.open(); },
  }, {
    spawn: async () => adaptChild(session, sm.getCwd(), "reader", async () => undefined),
    resume: async () => { throw Error("unexpected resume"); },
  });
  await started.wait;

  // Register an active descendant job owned by the child to prove confirmed rollback does not stop descendants.
  const childStop = vi.fn(async () => "descendant-stopped");
  const descendant = {
    id: "jb_descendant_alive", kind: "shell" as const, ownerSessionId: job.sessionId, rootSessionId: "parent-rb",
    startedAt: Date.now(), summary: "desc", state: "running" as const, command: "sleep 1", workdir: sm.getCwd(),
    pid: 12345, outputPath: "/tmp/desc.log", deadlineAt: Date.now() + 60_000,
  };
  startJob(descendant, { stop: childStop });
  cleanups.push(() => { jobRegistry.markEnded(descendant.id, "completed"); });

  const queue = getSteerQueue(job.id)!;
  const authorizeFollowup = vi.fn((source: string) => {
    expect(source).toBe("reader");
  });
  // First steer fails switch cleanly (missing model); second steer stays on original role and commits.
  const badSteer = queue.enqueue("BAD-SWITCH", "broken", 99);
  const goodSteer = queue.enqueue("GOOD-FOLLOWUP", undefined, undefined, undefined, authorizeFollowup);
  releaseFirst.open();

  expect(await badSteer).toMatchObject({ delivered: false, reason: "failed", error: expect.stringContaining('could not switch to "broken"') });
  expect(await goodSteer).toMatchObject({ delivered: true, action: { agentType: "reader" } });
  // Descendant was NOT stopped by the failed switch; finish it now so the child can complete cleanly.
  expect(childStop).not.toHaveBeenCalled();
  expect(jobRegistry.get(descendant.id)?.state).toBe("running");
  jobRegistry.markEnded(descendant.id, "completed");

  const result = await run;
  expect(result).toMatchObject({ state: "completed", report: "after followup and budget" });
  expect(authorizeFollowup).toHaveBeenCalled();
  expect(requests).toHaveLength(2);
  // Original role tools & permission boundaries remain restricted to [read] (never expanded to [shell]).
  expect(getCurrentTools(requests[1].messages).map(t => t.name)).toEqual(["read"]);
  expect(pi.getActiveTools()).toEqual(["read"]);
  const shellBlocked = await session.extensionRunner.emitToolCall({
    type: "tool_call", toolCallId: "check-shell", toolName: "shell", input: { command: "echo hi" },
  });
  expect(shellBlocked).toMatchObject({ block: true });
  expect(JSON.stringify(requests[1])).toContain("GOOD-FOLLOWUP");
  expect(JSON.stringify(requests[1])).not.toContain("BAD-SWITCH");
  const history = SessionManager.open(sm.getSessionFile()!).getBranch();
  expect(readPersistedAgentType(history)).toBe("reader");
  jobRegistry.removeForRoot("parent-rb");
});

it("preserves original turn budget reminder on unread tool results when a switch steer fails with confirmed rollback", async () => {
  // Intent: E2 confirmed rollback of a switch steer carrying maxTurns=99 must not change or reset the original role's due budget reminder.
  const releaseFirst = gate();
  cleanups.push(releaseFirst.open);
  const { session, requests } = await setup([
    { toolCall: "noop" },
    { text: "wrapped up after reminder" },
  ], api => {
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "broken.md"), "---\nname: broken\nmodel: missing-provider/absent\ntools: [read]\n---\nBROKEN");
    });
    api.on("turn_end", async event => { if (!event.turnIndex) await releaseFirst.wait; });
    piBaseExtension(api);
  }, "print", { persistedSession: true });
  cleanups.push(async () => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); });

  const sm = session.sessionManager;
  const parent = { sessionManager: { getSessionId: () => "parent-rb-budget", getEntries: () => [] } } as unknown as ExtensionContext;
  const started = gate();
  let job!: SubagentJob;
  const run = runSubagent(parent, {
    agentType: "default", childDepth: 2, prompt: "do tool", maxTurns: 1,
    onStarted(j) { job = j; started.open(); },
  }, {
    spawn: async () => adaptChild(session, sm.getCwd(), "default", async () => undefined),
    resume: async () => { throw Error("unexpected resume"); },
  });
  await started.wait;

  const badSteer = getSteerQueue(job.id)!.enqueue("RESET-ATTEMPT", "broken", 99);
  releaseFirst.open();
  expect(await badSteer).toMatchObject({ delivered: false, reason: "failed" });
  const result = await run;
  expect(result).toMatchObject({ state: "completed", report: "wrapped up after reminder" });
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1])).toContain("noop ok");
  expect(JSON.stringify(requests[1])).toContain("delegated task turn budget");
  expect(JSON.stringify(requests[1])).not.toContain("RESET-ATTEMPT");
  jobRegistry.removeForRoot("parent-rb-budget");
});

it("stops the job and reports error when switch rollback cannot be confirmed", async () => {
  // Intent: E2 unconfirmed rollback (model changed then rollback restore fails) must terminate the job instead of continuing with tainted state.
  const release = gate();
  cleanups.push(release.open);
  const { session } = await setup([{ text: "initial", wait: release.wait }], api => {
    api.registerProvider("unconfirmed-test", {
      api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
      models: [{ id: "other", name: "Other", reasoning: true, input: ["text"], contextWindow: 100000,
        maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple() { throw new Error("unexpected provider call"); },
    });
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "other.md"), "---\nname: other\nmodel: unconfirmed-test/other\nthinkingLevel: high\ntools: [read]\n---\nOTHER");
    });
    piBaseExtension(api);
  }, "print", { persistedSession: true });
  cleanups.push(async () => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); });

  const origSetModel = session.setModel.bind(session);
  let setModelCalls = 0;
  vi.spyOn(session, "setModel").mockImplementation(async (model) => {
    setModelCalls++;
    if (setModelCalls === 1) {
      await origSetModel(model);
      throw new Error("switch exploded after mutating model");
    }
    throw new Error("rollback model restore failed");
  });

  const sm = session.sessionManager;
  const parent = { sessionManager: { getSessionId: () => "parent-unconfirmed", getEntries: () => [] } } as unknown as ExtensionContext;
  const started = gate();
  let job!: SubagentJob;
  const run = runSubagent(parent, {
    agentType: "default", childDepth: 2, prompt: "work", maxTurns: 5,
    onStarted(j) { job = j; started.open(); },
  }, {
    spawn: async () => adaptChild(session, sm.getCwd(), "default", async () => undefined),
    resume: async () => { throw Error("unexpected resume"); },
  });
  await started.wait;

  const childStop = vi.fn(async () => "descendant-stopped");
  const descendant = {
    id: "jb_descendant_stopped_on_unconfirmed", kind: "shell" as const, ownerSessionId: job.sessionId,
    rootSessionId: "parent-unconfirmed", startedAt: Date.now(), summary: "desc", state: "running" as const,
    command: "sleep 1", workdir: sm.getCwd(), pid: 12346, outputPath: "/tmp/desc2.log", deadlineAt: Date.now() + 60_000,
  };
  startJob(descendant, { stop: childStop });
  cleanups.push(() => { jobRegistry.markEnded(descendant.id, "cancelled"); });

  const reply = getSteerQueue(job.id)!.enqueue("BAD-UNCONFIRMED", "other");
  release.open();

  const steerRes = await reply;
  expect(steerRes).toMatchObject({ delivered: false, reason: "failed" });
  const result = await run;
  expect(result.state).toBe("error");
  expect(result.error).toContain("switch exploded after mutating model");
  expect(result.error).toContain("Rollback failed");
  expect(childStop).toHaveBeenCalledTimes(1);
  jobRegistry.removeForRoot("parent-unconfirmed");
});

it("keeps persisted resume history clean across failed/withdrawn resumes and commits on first real request", async () => {
  // Intent: E2 resume must provide provisional depth/root/role during bindExtensions without polluting .jsonl;
  // failed or withdrawn resumes must leave reopened SessionManager on the old effective selection without truncating the file.
  const root = await mkdtemp(join(tmpdir(), "pi-resume-metadata-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    extensions: [], retry: { enabled: false }, compaction: { enabled: false },
  }));
  await writeFile(join(agentDir, "agents", "worker.md"), "---\nname: worker\nmodel: resume-test/m1\nthinkingLevel: low\ntools: [read]\n---\nWORKER");
  await writeFile(join(agentDir, "agents", "reviewer.md"), "---\nname: reviewer\nmodel: resume-test/m2\nthinkingLevel: high\ntools: [read, grep]\n---\nREVIEWER");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  cleanups.push(() => { vi.unstubAllEnvs(); });

  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true, allowModelNetwork: false,
  });
  const requests: TranscriptContext[] = [];
  runtime.registerProvider("resume-test", {
    api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
    models: [
      { id: "m1", name: "M1", reasoning: true, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { id: "m2", name: "M2", reasoning: true, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ],
    streamSimple(model, context) {
      requests.push(structuredClone(context));
      const response: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", content: [{ type: "text", text: `reply-${model.id}` }], timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: response });
      stream.push({ type: "done", reason: "stop", message: response });
      return stream;
    },
  });

  // Wire piBaseExtension into DefaultResourceLoader so createRealSubagentFactory runs the real production extension instance.
  let onSessionStartProbe: ((ctx: ExtensionContext) => void) | undefined;
  let interceptInput = false;
  const origReload = DefaultResourceLoader.prototype.reload;
  const origGetExtensions = DefaultResourceLoader.prototype.getExtensions;
  const extraLoader = new WeakMap<DefaultResourceLoader, DefaultResourceLoader>();
  const reloadSpy = vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementation(async function (this: DefaultResourceLoader) {
    if (extraLoader.has(this)) return origReload.call(this);
    const inner = new DefaultResourceLoader({
      cwd, agentDir, noContextFiles: true, noSkills: true, noPromptTemplates: true,
      extensionFactories: [{
        name: "pi-base",
        factory: (api: ExtensionAPI) => {
          piBaseExtension(api);
          api.on("session_start", (_ev, ctx) => { onSessionStartProbe?.(ctx); });
          api.on("input", () => (interceptInput ? { action: "handled" as const } : undefined));
        },
      }],
    });
    extraLoader.set(inner, inner);
    extraLoader.set(this, inner);
    await origReload.call(inner);
  });
  const getExtSpy = vi.spyOn(DefaultResourceLoader.prototype, "getExtensions").mockImplementation(function (this: DefaultResourceLoader) {
    const inner = extraLoader.get(this);
    const res = origGetExtensions.call(inner ?? this);
    for (const ext of res.extensions) {
      if (ext.tools.has("task")) ext.resolvedPath = CURRENT_ENTRY;
    }
    return res;
  });
  cleanups.push(() => { reloadSpy.mockRestore(); getExtSpy.mockRestore(); });

  const runtimeConfigs: Record<string, { model: { provider: string; modelId: string }; thinkingLevel: "low" | "high" }> = {
    worker: { model: { provider: "resume-test", modelId: "m1" }, thinkingLevel: "low" },
    reviewer: { model: { provider: "resume-test", modelId: "m2" }, thinkingLevel: "high" },
  };
  const factory = createRealSubagentFactory({
    getContextFilePolicy: () => ({ agentDir, noContextFiles: true }),
    resolveAgentRuntimeConfig: name => runtimeConfigs[name],
  });
  const makeParentCtx = (sessionId: string): ExtensionContext => ({
    cwd,
    isProjectTrusted: () => false,
    model: runtime.getModel("resume-test", "m1"),
    modelRegistry: {
      runtime,
      find: (p: string, id: string) => runtime.getModel(p, id),
      hasConfiguredAuth: () => true,
    },
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
  } as unknown as ExtensionContext);

  // 1) Spawn initial session as worker (depth 2, root-1, m1, low).
  const initial = await runSubagent(makeParentCtx("root-1"), {
    agentType: "worker", prompt: "seed work", childDepth: 2,
  }, factory);
  expect(initial).toMatchObject({ state: "completed", report: "reply-m1" });
  const filePath = findSubagentSessionPath(cwd, initial.sessionId)!;
  expect(filePath).toBeTruthy();
  const baselineText = await readFile(filePath, "utf8");

  // 2) Resume as reviewer (depth 4, root-2, m2, high), but abort before prompt enters.
  // Verify provisional depth/root/permission-host/role are active during session_start, while .jsonl is untouched!
  const hostCalls: string[] = [];
  const host = async () => { hostCalls.push("root-2"); return true; };
  setSubagentPermissionHost("root-2", host);
  cleanups.push(() => clearSubagentPermissionHost("root-2", host));

  let seenDepth: number | undefined;
  let seenRoot: string | undefined;
  let diskAgentDuringBind: string | undefined;
  onSessionStartProbe = ctx => {
    seenDepth = readDepth(ctx);
    seenRoot = readRootSessionId(ctx);
    diskAgentDuringBind = readPersistedAgentType(SessionManager.open(filePath).getBranch());
  };
  interceptInput = true;
  const handledResume = await runSubagent(makeParentCtx("root-2"), {
    sessionId: initial.sessionId, agentType: "reviewer", prompt: "never enters", childDepth: 4,
  }, factory);
  expect(handledResume.state).toBe("error");
  expect(seenDepth).toBe(4);
  expect(seenRoot).toBe("root-2");
  expect(diskAgentDuringBind).toBe("worker");

  // Verify with a fresh SessionManager.open AND exact file content (zero premature writes, zero truncation).
  const afterHandledText = await readFile(filePath, "utf8");
  expect(afterHandledText).toBe(baselineText);
  const reopenedAfterHandled = SessionManager.open(filePath);
  expect(readPersistedAgentType(reopenedAfterHandled.getBranch())).toBe("worker");
  expect(readDepth({ sessionManager: reopenedAfterHandled })).toBe(2);
  expect(readRootSessionId({ sessionManager: reopenedAfterHandled })).toBe("root-1");
  expect(reopenedAfterHandled.buildSessionContext().model).toEqual({ provider: "resume-test", modelId: "m1" });
  expect(reopenedAfterHandled.buildSessionContext().thinkingLevel).toBe("low");

  // 3) Resume withdrawn right at agent.prompt (after Pi's _recordSelection may have written thinking_level_change: "high").
  // Must NOT truncate file and reopened SessionManager must restore old effective selection (worker, m1, low, depth 2, root-1).
  interceptInput = false;
  onSessionStartProbe = undefined;
  const childWithdrawn = await factory.resume({
    ctx: makeParentCtx("root-2"), sessionId: initial.sessionId, agentType: "reviewer", childDepth: 4,
  });
  await expect(childWithdrawn.prompt("withdrawn prompt", () => {}, () => false)).resolves.toBeUndefined();
  await childWithdrawn.dispose();
  const afterWithdrawnText = await readFile(filePath, "utf8");
  expect(afterWithdrawnText.startsWith(baselineText)).toBe(true);
  // Pi 1.9+ _recordSelection appends thinking_level_change="high" before agent.prompt throws withdrawn
  // (Pi 1.2.0 does not), and shutdown rewinds append-only without ever truncating the file.
  expect(afterWithdrawnText.length).toBeGreaterThanOrEqual(baselineText.length);
  const reopenedAfterWithdrawn = SessionManager.open(filePath);
  expect(readPersistedAgentType(reopenedAfterWithdrawn.getBranch())).toBe("worker");
  expect(readDepth({ sessionManager: reopenedAfterWithdrawn })).toBe(2);
  expect(readRootSessionId({ sessionManager: reopenedAfterWithdrawn })).toBe("root-1");
  expect(reopenedAfterWithdrawn.buildSessionContext().model).toEqual({ provider: "resume-test", modelId: "m1" });
  expect(reopenedAfterWithdrawn.buildSessionContext().thinkingLevel).toBe("low");

  // 3b) Resume withdrawn at prepareRequest (after Pi already emitted system + user messages for reviewer):
  // file is never truncated, active branch rewinds append-only to priorLeafId, and persisted view/entries restore worker.
  let checks = 0;
  const childWithdrawnAtPrepare = await factory.resume({
    ctx: makeParentCtx("root-2"), sessionId: initial.sessionId, agentType: "reviewer", childDepth: 4,
  });
  // First canEnter() at agent.prompt returns true (allowing system/user persistence); second at prepareRequest returns false (withdrawn).
  await expect(childWithdrawnAtPrepare.prompt("withdrawn at prepare", () => {}, () => ++checks === 1)).resolves.toBeUndefined();
  await childWithdrawnAtPrepare.dispose();
  const afterPrepareWithdrawText = await readFile(filePath, "utf8");
  expect(afterPrepareWithdrawText.startsWith(afterWithdrawnText)).toBe(true);
  expect(afterPrepareWithdrawText.length).toBeGreaterThan(afterWithdrawnText.length);
  const reopenedAfterPrepareWithdraw = SessionManager.open(filePath);
  expect(readPersistedAgentType(reopenedAfterPrepareWithdraw.getBranch())).toBe("worker");
  expect(readPersistedAgentType(reopenedAfterPrepareWithdraw.getEntries())).toBe("worker");
  expect(readDepth({ sessionManager: reopenedAfterPrepareWithdraw })).toBe(2);
  expect(readRootSessionId({ sessionManager: reopenedAfterPrepareWithdraw })).toBe("root-1");
  expect(reopenedAfterPrepareWithdraw.buildSessionContext().model).toEqual({ provider: "resume-test", modelId: "m1" });
  expect(reopenedAfterPrepareWithdraw.buildSessionContext().thinkingLevel).toBe("low");
  expect(JSON.stringify(reopenedAfterPrepareWithdraw.buildSessionContext().messages)).not.toContain("withdrawn at prepare");
  const persistedView = getPersistedSubagentView(cwd, initial.sessionId);
  expect(persistedView && persistedView !== "ambiguous" ? persistedView.source.agentType : undefined).toBe("worker");

  // 4) Committed resume writes new role, depth, root, model, thinkingLevel on first real request,
  // and the next Provider request MUST NOT replay the withdrawn user instruction.
  const committed = await runSubagent(makeParentCtx("root-2"), {
    sessionId: initial.sessionId, agentType: "reviewer", prompt: "real review", childDepth: 4,
  }, factory);
  expect(committed).toMatchObject({ state: "completed", report: "reply-m2" });
  const nextProviderUsers = requests.at(-1)?.messages.filter(m => m.role === "user");
  expect(JSON.stringify(nextProviderUsers)).toContain("seed work");
  expect(JSON.stringify(nextProviderUsers)).toContain("real review");
  expect(JSON.stringify(nextProviderUsers)).not.toContain("withdrawn at prepare");
  expect(JSON.stringify(nextProviderUsers)).not.toContain("withdrawn prompt");
  const reopenedAfterCommit = SessionManager.open(filePath);
  expect(readPersistedAgentType(reopenedAfterCommit.getBranch())).toBe("reviewer");
  expect(readDepth({ sessionManager: reopenedAfterCommit })).toBe(4);
  expect(readRootSessionId({ sessionManager: reopenedAfterCommit })).toBe("root-2");
  expect(reopenedAfterCommit.buildSessionContext().model).toEqual({ provider: "resume-test", modelId: "m2" });
  expect(reopenedAfterCommit.buildSessionContext().thinkingLevel).toBe("high");
});

it("surfaces resume rollback write failures after disposing the session so runner reports unconfirmed cleanup", async () => {
  // Intent: P0-5 — restorePriorSelection write failures must not be swallowed during shutdown;
  // session.dispose() still runs, and runSubagent surfaces cleanup: "unconfirmed" with the failure detail.
  const root = await mkdtemp(join(tmpdir(), "pi-resume-rollback-fail-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    extensions: [], retry: { enabled: false }, compaction: { enabled: false },
  }));
  await writeFile(join(agentDir, "agents", "worker.md"), "---\nname: worker\nmodel: rb-fail/m1\nthinkingLevel: low\ntools: [read]\n---\nWORKER");
  await writeFile(join(agentDir, "agents", "reviewer.md"), "---\nname: reviewer\nmodel: rb-fail/m2\nthinkingLevel: high\ntools: [read, grep]\n---\nREVIEWER");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  cleanups.push(() => { vi.unstubAllEnvs(); });

  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true, allowModelNetwork: false,
  });
  runtime.registerProvider("rb-fail", {
    api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
    models: [
      { id: "m1", name: "M1", reasoning: true, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { id: "m2", name: "M2", reasoning: true, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ],
    streamSimple(model) {
      const response: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", content: [{ type: "text", text: `ok-${model.id}` }], timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: response });
      stream.push({ type: "done", reason: "stop", message: response });
      return stream;
    },
  });

  let onTurnStart: (() => void) | undefined;
  const origReload = DefaultResourceLoader.prototype.reload;
  const origGetExtensions = DefaultResourceLoader.prototype.getExtensions;
  const extraLoader = new WeakMap<DefaultResourceLoader, DefaultResourceLoader>();
  const reloadSpy = vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementation(async function (this: DefaultResourceLoader) {
    if (extraLoader.has(this)) return origReload.call(this);
    const inner = new DefaultResourceLoader({
      cwd, agentDir, noContextFiles: true, noSkills: true, noPromptTemplates: true,
      extensionFactories: [{
        name: "pi-base",
        factory: (api: ExtensionAPI) => {
          piBaseExtension(api);
          api.on("turn_start", () => { onTurnStart?.(); });
        },
      }],
    });
    extraLoader.set(inner, inner);
    extraLoader.set(this, inner);
    await origReload.call(inner);
  });
  const getExtSpy = vi.spyOn(DefaultResourceLoader.prototype, "getExtensions").mockImplementation(function (this: DefaultResourceLoader) {
    const inner = extraLoader.get(this);
    const res = origGetExtensions.call(inner ?? this);
    for (const ext of res.extensions) {
      if (ext.tools.has("task")) ext.resolvedPath = CURRENT_ENTRY;
    }
    return res;
  });
  cleanups.push(() => { reloadSpy.mockRestore(); getExtSpy.mockRestore(); });

  const runtimeConfigs: Record<string, { model: { provider: string; modelId: string }; thinkingLevel: "low" | "high" }> = {
    worker: { model: { provider: "rb-fail", modelId: "m1" }, thinkingLevel: "low" },
    reviewer: { model: { provider: "rb-fail", modelId: "m2" }, thinkingLevel: "high" },
  };
  const factory = createRealSubagentFactory({
    getContextFilePolicy: () => ({ agentDir, noContextFiles: true }),
    resolveAgentRuntimeConfig: name => runtimeConfigs[name],
  });
  const makeParentCtx = (sessionId: string): ExtensionContext => ({
    cwd,
    isProjectTrusted: () => false,
    model: runtime.getModel("rb-fail", "m1"),
    modelRegistry: {
      runtime,
      find: (p: string, id: string) => runtime.getModel(p, id),
      hasConfiguredAuth: () => true,
    },
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
  } as unknown as ExtensionContext);

  const initial = await runSubagent(makeParentCtx("root-rb"), {
    agentType: "worker", prompt: "seed", childDepth: 2,
  }, factory);
  expect(initial).toMatchObject({ state: "completed", report: "ok-m1" });
  const filePath = findSubagentSessionPath(cwd, initial.sessionId)!;
  const baselineText = await readFile(filePath, "utf8");

  const controller = new AbortController();
  const origAppend = SessionManager.prototype.appendCustomEntry;
  let injectFault = false;
  const appendSpy = vi.spyOn(SessionManager.prototype, "appendCustomEntry").mockImplementation(function (this: SessionManager, customType: string, data?: unknown) {
    if (injectFault) throw new Error("Injected rollback disk write failure");
    return origAppend.call(this, customType, data);
  });
  const disposeSpy = vi.spyOn(AgentSession.prototype, "dispose");
  cleanups.push(() => { appendSpy.mockRestore(); disposeSpy.mockRestore(); });

  // Abort after agent.prompt has persisted system/user entries (advancing leafId) but before prepareRequest commits.
  onTurnStart = () => {
    injectFault = true;
    controller.abort();
  };

  const failed = await runSubagent(makeParentCtx("root-rb-2"), {
    sessionId: initial.sessionId,
    agentType: "reviewer",
    prompt: "aborted before commit",
    childDepth: 4,
    signal: controller.signal,
  }, factory);

  expect(failed).toMatchObject({
    sessionId: initial.sessionId,
    state: "error",
    cleanup: "unconfirmed",
    error: expect.stringMatching(/Stop unconfirmed.*Injected rollback disk write failure/s),
  });
  expect(disposeSpy).toHaveBeenCalledTimes(1);
  expect((await readFile(filePath, "utf8")).startsWith(baselineText)).toBe(true);
});

it.each(["nested", "background"] as const)(
  "reports state='error' (not 'cancelled') when first resume commit fails on root metadata write (%s)",
  async (mode) => {
    // Intent: P0-5 Round 3 — a known commit failure inside prepareRequest triggers internal agent.abort(),
    // so both background (onStarted) and nested (no onStarted) calls must preserve state='error' rather than
    // misclassifying the failure as cancelled, while rolling back cleanly for subsequent resumes.
    const root = await mkdtemp(join(tmpdir(), `pi-resume-commit-fail-${mode}-`));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, "project");
    const agentDir = join(root, "agent");
    await mkdir(cwd, { recursive: true });
    await mkdir(join(agentDir, "agents"), { recursive: true });
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({
      extensions: [], retry: { enabled: false }, compaction: { enabled: false },
    }));
    await writeFile(join(agentDir, "agents", "worker.md"), "---\nname: worker\nmodel: cf-test/m1\nthinkingLevel: low\ntools: [read]\n---\nWORKER");
    await writeFile(join(agentDir, "agents", "reviewer.md"), "---\nname: reviewer\nmodel: cf-test/m2\nthinkingLevel: high\ntools: [read, grep]\n---\nREVIEWER");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    cleanups.push(() => { vi.unstubAllEnvs(); });

    const requests: TranscriptContext[] = [];
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"),
      refreshOnCreate: true, allowModelNetwork: false,
    });
    runtime.registerProvider("cf-test", {
      api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
      models: [
        { id: "m1", name: "M1", reasoning: true, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: "m2", name: "M2", reasoning: true, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ],
      streamSimple(model, context) {
        requests.push(structuredClone(context));
        const response: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", content: [{ type: "text", text: `reply-${model.id}` }], timestamp: Date.now(),
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: response });
        stream.push({ type: "done", reason: "stop", message: response });
        return stream;
      },
    });

    const origReload = DefaultResourceLoader.prototype.reload;
    const origGetExtensions = DefaultResourceLoader.prototype.getExtensions;
    const extraLoader = new WeakMap<DefaultResourceLoader, DefaultResourceLoader>();
    const reloadSpy = vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementation(async function (this: DefaultResourceLoader) {
      if (extraLoader.has(this)) return origReload.call(this);
      const inner = new DefaultResourceLoader({
        cwd, agentDir, noContextFiles: true, noSkills: true, noPromptTemplates: true,
        extensionFactories: [{ name: "pi-base", factory: piBaseExtension }],
      });
      extraLoader.set(inner, inner);
      extraLoader.set(this, inner);
      await origReload.call(inner);
    });
    const getExtSpy = vi.spyOn(DefaultResourceLoader.prototype, "getExtensions").mockImplementation(function (this: DefaultResourceLoader) {
      const inner = extraLoader.get(this);
      const res = origGetExtensions.call(inner ?? this);
      for (const ext of res.extensions) {
        if (ext.tools.has("task")) ext.resolvedPath = CURRENT_ENTRY;
      }
      return res;
    });
    cleanups.push(() => { reloadSpy.mockRestore(); getExtSpy.mockRestore(); });

    const runtimeConfigs: Record<string, { model: { provider: string; modelId: string }; thinkingLevel: "low" | "high" }> = {
      worker: { model: { provider: "cf-test", modelId: "m1" }, thinkingLevel: "low" },
      reviewer: { model: { provider: "cf-test", modelId: "m2" }, thinkingLevel: "high" },
    };
    const factory = createRealSubagentFactory({
      getContextFilePolicy: () => ({ agentDir, noContextFiles: true }),
      resolveAgentRuntimeConfig: (name) => runtimeConfigs[name],
    });
    const makeParentCtx = (sessionId: string): ExtensionContext => ({
      cwd,
      isProjectTrusted: () => false,
      model: runtime.getModel("cf-test", "m1"),
      modelRegistry: {
        runtime,
        find: (p: string, id: string) => runtime.getModel(p, id),
        hasConfiguredAuth: () => true,
      },
      sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
    } as unknown as ExtensionContext);

    const initial = await runSubagent(makeParentCtx("root-1"), {
      agentType: "worker", prompt: "seed work", childDepth: 2,
    }, factory);
    expect(initial).toMatchObject({ state: "completed", report: "reply-m1" });
    const filePath = findSubagentSessionPath(cwd, initial.sessionId)!;

    const origAppend = SessionManager.prototype.appendCustomEntry;
    let injected = false;
    const faultSpy = vi.spyOn(SessionManager.prototype, "appendCustomEntry").mockImplementation(function (this: SessionManager, customType: string, data?: unknown) {
      if (!injected && customType === "pi-base-subagent-root-session" && (data as { rootSessionId?: string })?.rootSessionId === "root-2") {
        injected = true;
        throw new Error("test root write failure");
      }
      return origAppend.call(this, customType, data);
    });
    let startedJobId: string | undefined;
    const partial = await runSubagent(makeParentCtx("root-2"), {
      sessionId: initial.sessionId,
      agentType: "reviewer",
      prompt: "uncommitted partial",
      childDepth: 4,
      ...(mode === "background" ? { onStarted(job) { startedJobId = job.id; } } : {}),
    }, factory);
    faultSpy.mockRestore();

    expect(injected).toBe(true);
    if (mode === "background") expect(startedJobId).toBeTruthy();
    expect(partial.state).toBe("error");
    expect(partial.error).toContain("test root write failure");

    // Reopening recovers original role/depth/root and hides the uncommitted partial instruction.
    const reopened = SessionManager.open(filePath);
    expect(readPersistedAgentType(reopened.getBranch())).toBe("worker");
    expect(readDepth({ sessionManager: reopened })).toBe(2);
    expect(readRootSessionId({ sessionManager: reopened })).toBe("root-1");
    expect(JSON.stringify(reopened.buildSessionContext().messages)).not.toContain("uncommitted partial");

    // A genuine external abort on nested resume must still report state='cancelled'.
    if (mode === "nested") {
      const ac = new AbortController();
      ac.abort();
      const aborted = await runSubagent(makeParentCtx("root-2"), {
        sessionId: initial.sessionId, agentType: "reviewer", prompt: "never runs", childDepth: 4, signal: ac.signal,
      }, factory);
      expect(aborted.state).toBe("cancelled");
    }

    // Subsequent committed resume sends only seed work + real review (never the failed commit prompt).
    const committed = await runSubagent(makeParentCtx("root-2"), {
      sessionId: initial.sessionId, agentType: "reviewer", prompt: "real review", childDepth: 4,
    }, factory);
    expect(committed).toMatchObject({ state: "completed", report: "reply-m2" });
    const nextUsers = requests.at(-1)?.messages.filter((m) => m.role === "user");
    expect(JSON.stringify(nextUsers)).toContain("seed work");
    expect(JSON.stringify(nextUsers)).toContain("real review");
    expect(JSON.stringify(nextUsers)).not.toContain("uncommitted partial");
  },
);
