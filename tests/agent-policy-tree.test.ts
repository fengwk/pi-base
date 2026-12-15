import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentTools,
  type AssistantMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_STATE_ENTRY, beginSubagentSwitch, registerAgentSupport } from "../src/agent-support.js";
import piBaseExtension from "../src/index-impl.js";
import { createToolRegistry } from "./helpers.js";
import { setup, type Step } from "./support/offline-session.js";

initTheme("dark", false);

const extraRoots = new Set<string>();
const extraSessions = new Set<AgentSession>();

afterEach(async () => {
  try {
    for (const s of extraSessions) {
      try {
        await s.abort();
        await s.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        s.dispose();
      }
    }
  } finally {
    extraSessions.clear();
    await Promise.all([...extraRoots].map((dir) => rm(dir, { recursive: true, force: true })));
    extraRoots.clear();
  }
});

const USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function openCustomSession(options: {
  root?: string;
  sessionManager?: SessionManager;
  steps?: Step[];
  extensionFactories: Array<{ name: string; factory: ExtensionFactory }>;
  tools?: string[];
  excludeTools?: string[];
  noSkills?: boolean;
}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), "pi-agent-policy-"));
  extraRoots.add(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const requests: TranscriptContext[] = [];
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true,
    allowModelNetwork: false,
  });
  runtime.registerProvider("contract", {
    api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
    models: [{
      id: "fake", name: "Fake", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000, maxTokens: 1000,
    }],
    streamSimple(model, context) {
      requests.push(structuredClone(context));
      const step: Step = options.steps?.[requests.length - 1] ?? { text: "ok" };
      const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE };
      const message: AssistantMessage = "toolCall" in step
        ? {
          ...base, stopReason: "toolUse", timestamp: Date.now(),
          content: [{ type: "toolCall", id: `call-${requests.length}`, name: step.toolCall, arguments: step.args ?? {} }],
        }
        : { ...base, stopReason: "stop", timestamp: Date.now(), content: [{ type: "text", text: "text" in step ? step.text : "ok" }] };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
      return stream;
    },
  });

  const settingsManager = SettingsManager.create(cwd, agentDir);
  settingsManager.setProjectTrusted(false);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true,
    noSkills: options.noSkills ?? true, noPromptTemplates: true,
    extensionFactories: options.extensionFactories,
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);

  const sessionManager = options.sessionManager ?? SessionManager.create(cwd, join(root, "sessions"));
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    model: runtime.getModel("contract", "fake")!, sessionManager,
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.excludeTools ? { excludeTools: options.excludeTools } : {}),
  });
  extraSessions.add(session);
  settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });
  const errors: unknown[] = [];
  session.extensionRunner.onError((err) => errors.push(err));
  await session.bindExtensions({ mode: "tui" });
  return { root, cwd, agentDir, session, requests, errors };
}

it.each([false, true])("reconciles historical declarations before the next provider request (explicit=%s)", async (explicit) => {
  // Intent: real Pi installs the old system loadout before session_tree; neither it nor the abandoned role grants authority.
  const { session, requests, pi } = await setup([{ text: "ok" }], (api) => {
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir);
      await writeFile(join(dir, "reader.md"), `---\nname: reader\n${explicit ? "tools: [read]\n" : ""}---\nREADER ROLE`);
      await writeFile(join(dir, "parent.md"), "---\nname: parent\ntools: [shell]\nsubagents: [reader]\n---\nPARENT ROLE");
    });
    piBaseExtension(api);
  }, "tui");
  const sm = session.sessionManager;
  sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: "reader" });
  sm.appendMessage({ role: "system", content: [], timestamp: Date.now(),
    toolsAdded: ["bash", "task", "jobs", "read", "create_goal", "get_goal", "update_goal"].map((name) => ({ name, description: name, parameters: Type.Object({}) })),
  });
  // Intent: historical automation is a transcript record, not a fresh user instruction.
  sm.appendCustomMessageEntry("another-extension", "OTHER MESSAGE", true);
  const legacy = sm.appendCustomMessageEntry("pi-base-goal-control", "STALE CONTINUATION", true);
  const target = sm.appendCustomMessageEntry("checkpoint", "checkpoint", true);
  const active = sm.appendCustomMessageEntry("checkpoint", "active", true);
  await session.prompt("/agent parent");
  expect(pi.getActiveTools()).toContain("task");
  await session.navigateTree(active);
  expect(pi.getActiveTools()).toContain("read");
  await session.navigateTree(target);
  const activeTools = pi.getActiveTools();
  if (explicit) expect(activeTools).toEqual(["read"]);
  await session.prompt("after tree");
  const names = getCurrentTools(requests[0].messages).map((tool) => tool.name);
  expect(names.sort()).toEqual(activeTools.sort());
  expect(names).toContain("read");
  for (const retired of ["bash", "task", "create_goal", "get_goal", "update_goal"]) expect(names).not.toContain(retired);
  const userContent = JSON.stringify(requests[0].messages.filter(message => message.role === "user"));
  expect(userContent).not.toContain("STALE CONTINUATION");
  expect(userContent).toContain("OTHER MESSAGE");
  expect(sm.getBranch().find(entry => entry.id === legacy)).toMatchObject({ content: "STALE CONTINUATION" });
  for (const jobTool of ["job_list", "job_cancel"]) {
    expect(names.includes(jobTool)).toBe(names.includes("shell"));
  }
  expect(JSON.stringify(requests[0].messages)).toContain("READER ROLE");
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("rolls back a real model change and persisted Agent selection", async () => {
  // Intent: Pi emits model_select during setModel and resets thinking; reversal must restore the actual pre-switch state.
  const { session, pi } = await setup([{ text: "seeded" }], (api) => {
    api.registerProvider("switch-test", {
      api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
      models: [{ id: "other", name: "Other", reasoning: true, input: ["text"], contextWindow: 10000,
        maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    });
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir);
      await writeFile(join(dir, "other.md"), "---\nname: other\nmodel: switch-test/other\nthinkingLevel: high\ntools: [shell]\n---\nOTHER ROLE");
    });
    piBaseExtension(api);
  }, "print", { persistedSession: true });
  const sm = session.sessionManager;
  await session.prompt("seed");
  pi.setActiveTools(["read"]);
  const switched = await beginSubagentSwitch(sm.getSessionId(), "other");
  expect(switched.ok).toBe(true);
  if (!switched.ok) throw new Error(switched.error);
  expect(session.model?.id).toBe("other");
  expect(pi.getThinkingLevel()).toBe("high");
  expect(pi.getActiveTools().sort()).toEqual(["job_cancel", "job_list", "shell"]);
  await switched.rollback();
  expect(session.model?.id).toBe("fake");
  expect(pi.getThinkingLevel()).toBe("off");
  expect(pi.getActiveTools()).toEqual(["read"]);
  const reopened = SessionManager.open(sm.getSessionFile()!);
  expect(reopened.getBranch().filter((e) => e.type === "custom" && e.customType === AGENT_STATE_ENTRY).at(-1))
    .toMatchObject({ data: { name: "default" } });
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("shows the session turn budget when codemode is the only tool declared to the model", async () => {
  // Codemode builds its own catalog from registered definitions, not the direct tool loadout.
  const { session, requests, pi } = await setup([{ text: "ok" }], (api) => {
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir);
      await writeFile(join(dir, "child.md"), "---\nname: child\ntools: [read]\n---\nChild");
      await writeFile(join(dir, "parent.md"), "---\nname: parent\ntools: [codemode]\nsubagents: [child]\n---\nParent");
      await mkdir(join(ctx.cwd, ".pi"));
      await writeFile(join(ctx.cwd, ".pi", "pi-base.json"), JSON.stringify({ subagent: { maxTurns: 137 } }));
    });
    createCodemodeExtension({ mode: "only" })(api);
    piBaseExtension(api);
  }, "tui");
  await session.prompt("/agent parent");
  await session.prompt("list");
  const messages = requests[0].messages;
  expect(pi.getActiveTools()).toContain("task");
  expect(getCurrentTools(messages).map(({ name }) => name)).toEqual(["codemode"]);
  expect(getCurrentSystemMessage(messages)?.sections?.codemode)
    .toContain("Default `max_turns` on dispatch or resume: 137.");
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it.each([false, true])("projects job tool rules and preserves permission checks (excluded=%s)", async (excluded) => {
  // Intent: simulate Pi omitting excluded job management definitions, and inspect the final provider-facing prompt.
  const { session, requests } = await setup([{ text: "ok" }, { text: "ok" }], (api) => {
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir);
      await writeFile(join(dir, "child.md"), "---\nname: child\ntools: [read]\n---\nChild");
      await writeFile(join(dir, "parent.md"), "---\nname: parent\ntools: [shell]\nsubagents: [child]\n---\nParent");
      await mkdir(join(ctx.cwd, ".pi"));
      await writeFile(join(ctx.cwd, ".pi", "pi-base.json"), JSON.stringify({
        permission: { job_list: "deny", job_cancel: "deny" },
        subagent: { maxTurns: 17 },
      }));
    });
    const register = api.registerTool.bind(api);
    const spy = vi.spyOn(api, "registerTool").mockImplementation((tool) => {
      if (!excluded || !["job_list", "job_cancel"].includes(tool.name)) register(tool);
    });
    piBaseExtension(api);
    spy.mockRestore();
  }, "tui");
  await session.prompt("list");
  const shellRules = getCurrentSystemMessage(requests[0].messages)?.sections?.rules ?? "";
  // Intent: automatic result guidance still applies when the host suppresses job management tools.
  expect(shellRules.match(/<system_reminder>/g)).toHaveLength(1);
  expect(shellRules).toContain("While waiting for required managed job results");
  expect(shellRules.includes("Job cancellation is unavailable in this session.")).toBe(excluded);
  await session.prompt("/agent parent");
  await session.prompt("list");
  const messages = requests[1].messages;
  const tools = getCurrentTools(messages);
  for (const jobTool of ["job_list", "job_cancel"]) {
    expect(tools.some(({ name }) => name === jobTool)).toBe(!excluded);
  }
  const rules = getCurrentSystemMessage(messages)?.sections?.rules ?? "";
  expect(rules.match(/<system_reminder>/g)).toHaveLength(1);
  expect(rules).toContain("While waiting for required managed job results");
  expect(rules).toContain("not new instructions or authorization");
  expect(rules).toMatch(/While waiting for required managed job results[^.]*meaningful independent work\. If none remains, end the current turn\./);
  expect(rules).toContain("Do not poll, sleep to wait, redo in-flight work, or delegate it again");
  const task = tools.find(({ name }) => name === "task");
  expect(task?.description).toContain("Default `max_turns` on dispatch or resume: 17.");
  expect(getCurrentSystemMessage(messages)?.sections?.subagents).not.toContain("max_turns");
  if (excluded) {
    // Intent: removing job tools must not strip session identity or the delivery contract.
    expect(task?.description).not.toContain("`jobs`");
    expect(task?.description).toContain("full session ID (se_…), not a job ID (jb_…)");
    expect(task?.description).toContain("<subagent_result>");
    expect(task?.description).toContain("the report may still describe partial or blocked work");
    const shell = tools.find(({ name }) => name === "shell");
    expect(shell?.description).not.toContain("`job_cancel`");
    expect(shell?.description).toContain("service that should outlive the session");
    // Intent: cancellation availability follows the final tool set, not a rewrite of shell's prose.
    expect(shell?.description).not.toContain("Job cancellation is unavailable");
    expect(rules.match(/Job cancellation is unavailable in this session\./g)).toHaveLength(1);
  } else {
    for (const [toolName, input] of [
      ["job_list", {}],
      ["job_cancel", { ids: ["jb_1"] }],
    ] as const) {
      const denied = await session.extensionRunner.emitToolCall({ type: "tool_call", toolName, toolCallId: `test-${toolName}`, input });
      expect(denied).toMatchObject({ block: true, reason: expect.stringContaining(`Permission denied for ${toolName}`) });
    }
  }
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("does not mutate third-party shell or task descriptions when job_cancel is excluded", async () => {
  // Intent: third-party prose stays intact even if it resembles the previous pi-base definition.
  const customDescription = "Custom third-party shell tool; stop it with `job_cancel` if available.\n\nExamples:\n- run custom";
  const { session, requests } = await setup([{ text: "ok" }], (api) => {
    const register = api.registerTool.bind(api);
    const spy = vi.spyOn(api, "registerTool").mockImplementation((tool) => {
      if (tool.name === "job_cancel") return;
      if (tool.name === "shell") {
        register({ ...tool, description: customDescription });
        return;
      }
      register(tool);
    });
    piBaseExtension(api);
    spy.mockRestore();
  }, "tui");
  await session.prompt("check");
  const shell = getCurrentTools(requests[0].messages).find(({ name }) => name === "shell");
  expect(shell?.description).toBe(customDescription);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("restores the restricted host default policy after reopening an explicit-role JSONL session and switching to default", async () => {
  // Intent: explicit role transcripts must not become implicitOrigin on resume; switching back to default
  // must recover edit/write/grep/find without escalating defaultActive:false tools or bypassing CLI exclusions.
  const root = await mkdtemp(join(tmpdir(), "pi-agent-reopen-"));
  extraRoots.add(root);
  const agentDir = join(root, "agent");
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(agentDir, "agents", "reader.md"), "---\nname: reader\ntools: [read, opt_in]\n---\nREADER ONLY\n");

  const registerOptIn: ExtensionFactory = (api) => {
    api.registerTool({
      name: "opt_in", label: "Opt-in", description: "Opt-in tool", defaultActive: false,
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "opt_in ok" }], details: {} }),
    });
  };
  const factories = [
    { name: "opt-in", factory: registerOptIn },
    { name: "pi-base", factory: piBaseExtension },
  ];

  // Phase 1: Start directly in explicit reader role and persist a real JSONL turn.
  const first = await openCustomSession({ root, extensionFactories: factories, steps: [{ text: "read ok" }] });
  await first.session.prompt("/agent reader");
  await first.session.prompt("inspect");
  const sessionFile = first.session.sessionFile!;
  expect(getCurrentTools(first.requests[0].messages).map((t) => t.name).sort()).toEqual(["opt_in", "read"]);
  await first.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  first.session.dispose();
  extraSessions.delete(first.session);

  // Phase 2: Reopen JSONL with default host settings; switch to default -> full restricted host default, no opt_in.
  const reopened = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    extensionFactories: factories,
    steps: [{ text: "default ok" }],
  });
  expect(reopened.session.getActiveToolNames().sort()).toEqual(["opt_in", "read"]);
  await reopened.session.prompt("/agent default");
  const defaultActive = reopened.session.getActiveToolNames();
  for (const name of ["read", "grep", "find", "shell", "edit", "write", "job_list", "job_cancel"]) {
    expect(defaultActive).toContain(name);
  }
  expect(defaultActive).not.toContain("opt_in");
  await reopened.session.prompt("now default");
  const providerTools = getCurrentTools(reopened.requests[0].messages).map((t) => t.name);
  for (const name of ["read", "grep", "find", "shell", "edit", "write", "job_list", "job_cancel"]) {
    expect(providerTools).toContain(name);
  }
  expect(providerTools).not.toContain("opt_in");
  expect(getCurrentSystemMessage(reopened.requests[0].messages)?.sections?.tools).toMatch(/`edit`[\s\S]*`write`/);
  expect(reopened.errors).toEqual([]);

  // Actual execution check: edit/write is no longer blocked by the abandoned reader role.
  expect(await reopened.session.extensionRunner.emitToolCall({
    type: "tool_call", toolName: "write", toolCallId: "check-write", input: { path: "ok.txt", content: "ok" },
  })).toBeUndefined();

  // Phase 2b: Switch reader -> default WITHOUT sending a prompt, close, reopen -> must still recover host default (not reader's tools).
  const switchedNoTurn = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    extensionFactories: factories,
  });
  await switchedNoTurn.session.prompt("/agent default");
  const noTurnFile = switchedNoTurn.session.sessionFile!;
  await switchedNoTurn.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  switchedNoTurn.session.dispose();
  extraSessions.delete(switchedNoTurn.session);

  const reopenedNoTurn = await openCustomSession({
    root,
    sessionManager: SessionManager.open(noTurnFile),
    extensionFactories: factories,
  });
  for (const name of ["read", "grep", "find", "shell", "edit", "write", "job_list", "job_cancel"]) {
    expect(reopenedNoTurn.session.getActiveToolNames()).toContain(name);
  }
  expect(reopenedNoTurn.session.getActiveToolNames()).not.toContain("opt_in");

  // Phase 2c: Real Pi session.reload() while on explicit reader (creates a fresh extension closure) -> /agent default still recovers host default.
  await reopenedNoTurn.session.prompt("/agent reader");
  await reopenedNoTurn.session.reload();
  expect(reopenedNoTurn.session.getActiveToolNames().sort()).toEqual(["opt_in", "read"]);
  await reopenedNoTurn.session.prompt("/agent default");
  for (const name of ["read", "grep", "find", "shell", "edit", "write", "job_list", "job_cancel"]) {
    expect(reopenedNoTurn.session.getActiveToolNames()).toContain(name);
  }
  expect(reopenedNoTurn.session.getActiveToolNames()).not.toContain("opt_in");

  // Phase 3: Reopen the same explicit-role JSONL with --exclude-tools write,shell and --tools read,grep.
  const excluded = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    extensionFactories: factories,
    excludeTools: ["write", "shell"],
    steps: [{ text: "excluded ok" }],
  });
  await excluded.session.prompt("/agent default");
  const excludedActive = excluded.session.getActiveToolNames();
  expect(excludedActive).toEqual(expect.arrayContaining(["read", "grep", "find", "edit"]));
  expect(excludedActive).not.toContain("write");
  expect(excludedActive).not.toContain("shell");
  expect(excludedActive).not.toContain("job_list");
  expect(excludedActive).not.toContain("job_cancel");
  expect(excludedActive).not.toContain("opt_in");

  const allowlisted = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    extensionFactories: factories,
    tools: ["read", "grep"],
    steps: [{ text: "allowlisted ok" }],
  });
  await allowlisted.session.prompt("/agent default");
  expect(allowlisted.session.getActiveToolNames().sort()).toEqual(["grep", "read"]);
});

it("preserves a verified implicit branch record when reopening an explicit-role JSONL session", async () => {
  // Intent: if the branch previously ran an implicit turn with manual tool restrictions before switching to
  // an explicit role, reopening and returning to default must restore that verified implicit baseline.
  const root = await mkdtemp(join(tmpdir(), "pi-agent-implicit-branch-"));
  extraRoots.add(root);
  const agentDir = join(root, "agent");
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(agentDir, "agents", "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER\n");

  const factories = [{ name: "pi-base", factory: piBaseExtension }];
  const first = await openCustomSession({ root, extensionFactories: factories, steps: [{ text: "t1" }, { text: "t2" }] });
  first.session.setActiveToolsByName(["read", "grep"]);
  await first.session.prompt("implicit turn");
  expect(getCurrentTools(first.requests[0].messages).map((t) => t.name).sort()).toEqual(["grep", "read"]);
  await first.session.prompt("/agent reader");
  await first.session.prompt("explicit turn");
  expect(getCurrentTools(first.requests[1].messages).map((t) => t.name)).toEqual(["read"]);
  const sessionFile = first.session.sessionFile!;
  await first.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  first.session.dispose();
  extraSessions.delete(first.session);

  const reopened = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    extensionFactories: factories,
    steps: [{ text: "t3" }],
  });
  expect(reopened.session.getActiveToolNames()).toEqual(["read"]);
  await reopened.session.prompt("/agent default");
  expect(reopened.session.getActiveToolNames().sort()).toEqual(["grep", "read"]);
  await reopened.session.prompt("after default");
  expect(getCurrentTools(reopened.requests[0].messages).map((t) => t.name).sort()).toEqual(["grep", "read"]);
});

it("restores the implicit host baseline on /tree to a branch without any system message", async () => {
  // Intent: Pi's _restoreToolsFromTranscript is a no-op on branches without system messages; /tree must
  // restore the implicit baseline instead of retaining the abandoned explicit role's restricted list.
  const { session, requests, pi } = await setup([{ text: "reader turn" }, { text: "empty turn" }, { text: "back ok" }], (api) => {
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER\n");
      await writeFile(join(dir, "empty.md"), "---\nname: empty\ntools: []\n---\nEMPTY\n");
    });
    piBaseExtension(api);
  }, "tui");

  const sm = session.sessionManager;
  const initialBaseline = [...pi.getActiveTools()].sort();
  expect(initialBaseline).toEqual(expect.arrayContaining(["read", "grep", "find", "shell", "edit", "write", "job_list", "job_cancel", "noop"]));
  const preSystemCheckpoint = sm.appendCustomMessageEntry("checkpoint", "before-system", true);

  await session.prompt("/agent reader");
  await session.prompt("in reader");
  expect(getCurrentTools(requests[0].messages).map((t) => t.name)).toEqual(["read"]);
  const afterReaderSwitchedDefault = sm.appendCustomEntry(AGENT_STATE_ENTRY, { name: "default" });

  // Navigate back to the no-system checkpoint: must restore full implicit host baseline, not ["read"].
  await session.navigateTree(preSystemCheckpoint);
  expect([...pi.getActiveTools()].sort()).toEqual(initialBaseline);

  // Switch to explicit empty (`tools: []`), verify empty, then navigate back to no-system checkpoint again.
  await session.prompt("/agent empty");
  await session.prompt("in empty");
  expect(getCurrentTools(requests[1].messages)).toEqual([]);
  // Navigating to a branch whose latest system message came from explicit reader followed by default entry must restore implicit baseline.
  await session.navigateTree(afterReaderSwitchedDefault);
  expect([...pi.getActiveTools()].sort()).toEqual(initialBaseline);
  await session.navigateTree(preSystemCheckpoint);
  expect([...pi.getActiveTools()].sort()).toEqual(initialBaseline);

  await session.prompt("back at baseline");
  const finalTools = getCurrentTools(requests[2].messages).map((t) => t.name).sort();
  expect(finalTools).toEqual(initialBaseline);
  expect(getCurrentSystemMessage(requests[2].messages)?.sections?.tools).toMatch(/`edit`[\s\S]*`write`/);
  expect(await session.extensionRunner.emitToolCall({
    type: "tool_call", toolName: "edit", toolCallId: "check-edit", input: {},
  })).toBeUndefined();
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it("respects pre-extension selectedTools edits, derives jobs after filtering, and keeps turn_start/prompts consistent", async () => {
  // Intent: runtimeOwned.size must not clobber a pre-extension's selectedTools edit on an implicit agent,
  // turn_start must not re-add filtered toolModels tools across steps, and all prompt sections must match declarations.
  const root = await mkdtemp(join(tmpdir(), "pi-agent-pre-ext-"));
  extraRoots.add(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await mkdir(join(agentDir, "skills", "spec"), { recursive: true });
  await writeFile(join(cwd, "note.txt"), "hello world\n");
  await writeFile(join(cwd, ".pi", "pi-base.json"), JSON.stringify({
    yolo: true,
    toolModels: { web_search: ["contract/fake"] },
  }));
  await writeFile(join(agentDir, "skills", "spec", "SKILL.md"), "---\nname: spec\ndescription: Spec workflow\n---\nUse spec.\n");

  let nextSelection: string[] | undefined = ["read"];
  const preExtension: ExtensionFactory = (api) => {
    api.registerTool({
      name: "web_search", label: "Web Search", description: "Search the web",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "web ok" }], details: {} }),
    });
    api.on("before_agent_start", (event) => {
      if (nextSelection) event.systemPromptOptions.selectedTools = [...nextSelection];
    });
  };

  const { session, requests, errors } = await openCustomSession({
    root,
    noSkills: false,
    extensionFactories: [
      { name: "pre-ext", factory: preExtension },
      { name: "pi-base", factory: piBaseExtension },
    ],
    steps: [
      { toolCall: "read", args: { path: "note.txt" } },
      { text: "read done" },
      { text: "shell done" },
      { text: "orphaned jobs stripped" },
      { text: "empty done" },
    ],
  });

  // Step 1: Pre-ext picks only ["read"] across a 2-turn Run; turn_start must NOT re-add web_search or jobs.
  await session.prompt("read note");
  expect(requests).toHaveLength(2);
  for (const req of requests) {
    expect(getCurrentTools(req.messages).map((t) => t.name)).toEqual(["read"]);
    const sections = getCurrentSystemMessage(req.messages)?.sections;
    expect(sections?.tools).toContain("`read`");
    expect(sections?.tools).not.toMatch(/`(?:shell|edit|write|grep|find)`/);
    expect(sections?.rules ?? "").not.toContain("While waiting for required managed job results");
    expect(sections?.rules ?? "").not.toContain("<system_reminder>");
    expect(sections?.subagents).toBeUndefined();
    expect(sections?.skills).toContain("Use the read tool");
  }

  // Step 2: Pre-ext picks ["shell"] -> job tools are derived after effective selection, and skills uses indirect hint.
  nextSelection = ["shell"];
  await session.prompt("shell only");
  const shellReq = requests[2];
  expect(getCurrentTools(shellReq.messages).map((t) => t.name).sort()).toEqual(["job_cancel", "job_list", "shell"]);
  const shellSections = getCurrentSystemMessage(shellReq.messages)?.sections;
  expect(shellSections?.rules).toContain("While waiting for required managed job results");
  expect(shellSections?.skills).toContain("Load a skill's file when the task matches its description.");

  // Step 3: Pre-ext picks ["read", "job_list", "job_cancel"] (no shell/task) -> orphaned job tools are stripped.
  nextSelection = ["read", "job_list", "job_cancel"];
  await session.prompt("read no jobs");
  expect(getCurrentTools(requests[3].messages).map((t) => t.name)).toEqual(["read"]);

  // Step 4: Pre-ext picks [] (explicit empty list) -> no tools declared, no <tools>/<rules>/<skills>.
  nextSelection = [];
  await session.prompt("empty tools");
  expect(getCurrentTools(requests[4].messages)).toEqual([]);
  const emptySections = getCurrentSystemMessage(requests[4].messages)?.sections;
  expect(emptySections?.tools).toBeUndefined();
  expect(emptySections?.rules).toBeUndefined();
  expect(emptySections?.skills).toBeUndefined();
  expect(errors).toEqual([]);
});

it("keeps post-extension selectedTools filtering consistent across multi-step turns and skills projection", async () => {
  // Intent: post-extensions running after pi-base may further narrow tools; provider declarations,
  // <tools>/<rules>/<subagents>/<skills>, and subsequent turns must all match without turn_start restoring removed tools.
  const root = await mkdtemp(join(tmpdir(), "pi-agent-post-ext-"));
  extraRoots.add(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await mkdir(join(agentDir, "skills", "spec"), { recursive: true });
  await writeFile(join(cwd, ".pi", "pi-base.json"), JSON.stringify({
    yolo: true,
    toolModels: { web_search: ["contract/fake"] },
  }));
  await writeFile(join(agentDir, "skills", "spec", "SKILL.md"), "---\nname: spec\ndescription: Spec workflow\n---\nUse spec.\n");

  let postSelection: string[] | undefined = ["edit"];
  const postExtension: ExtensionFactory = (api) => {
    api.registerTool({
      name: "web_search", label: "Web Search", description: "Search the web",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "web ok" }], details: {} }),
    });
    api.registerTool({
      name: "ping", label: "Ping", description: "Ping",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "pong" }], details: {} }),
    });
    api.on("before_agent_start", (event) => {
      if (postSelection) event.systemPromptOptions.selectedTools = [...postSelection];
    });
  };

  const { session, requests, errors } = await openCustomSession({
    root,
    noSkills: false,
    extensionFactories: [
      { name: "pi-base", factory: piBaseExtension },
      { name: "post-ext", factory: postExtension },
    ],
    steps: [
      { toolCall: "ping" },
      { text: "step 2" },
      { text: "shell indirect" },
    ],
  });

  // Post-ext narrows to ["edit", "ping"] (no read, no shell, no web_search): <skills> must disappear and stay gone across turns.
  postSelection = ["edit", "ping"];
  await session.prompt("post narrow");
  expect(requests).toHaveLength(2);
  for (const req of requests) {
    expect(getCurrentTools(req.messages).map((t) => t.name).sort()).toEqual(["edit", "ping"]);
    const sections = getCurrentSystemMessage(req.messages)?.sections;
    expect(sections?.tools).toContain("`edit`");
    expect(sections?.tools).not.toContain("`read`");
    expect(sections?.rules ?? "").not.toContain("While waiting for required managed job results");
    expect(sections?.skills).toBeUndefined();
  }

  // Post-ext switches to ["shell"] (still no read): indirect <skills> must be projected onto the provider request.
  postSelection = ["shell"];
  await session.prompt("post shell");
  expect(getCurrentTools(requests[2].messages).map((t) => t.name)).toEqual(["shell"]);
  const shellSections = getCurrentSystemMessage(requests[2].messages)?.sections;
  expect(shellSections?.skills).toContain("Load a skill's file when the task matches its description.");
  expect(errors).toEqual([]);
});

async function runCrossRunSelectedToolsSequence(position: "pre" | "post", withPiBase: boolean) {
  const root = await mkdtemp(join(tmpdir(), `pi-agent-crossrun-${position}-${withPiBase ? "base" : "native"}-`));
  extraRoots.add(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(cwd, "note.txt"), "cross-run note\n");
  await writeFile(join(agentDir, "agents", "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER\n");

  const hookInputs: string[][] = [];
  let mode: "narrow" | "silent" | "restore" | "narrow2" | "register" = "narrow";
  let savedFull: string[] = [];
  const extFactory: ExtensionFactory = (api) => {
    api.on("before_agent_start", (event) => {
      hookInputs.push([...event.systemPromptOptions.selectedTools]);
      if (mode === "narrow") event.systemPromptOptions.selectedTools = ["read"];
      else if (mode === "restore") api.setActiveTools(savedFull);
      else if (mode === "narrow2") event.systemPromptOptions.selectedTools = ["read", "edit"];
      else if (mode === "register") {
        api.registerTool({
          name: "dynamic_ext_tool", label: "Dynamic", description: "Registered dynamically",
          parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: "text", text: "dyn ok" }], details: {} }),
        });
      }
    });
  };
  const factories = withPiBase
    ? (position === "pre"
      ? [{ name: "ext", factory: extFactory }, { name: "pi-base", factory: piBaseExtension }]
      : [{ name: "pi-base", factory: piBaseExtension }, { name: "ext", factory: extFactory }])
    : [{ name: "ext", factory: extFactory }];

  const ctx = await openCustomSession({
    root,
    extensionFactories: factories,
    steps: [
      { toolCall: "read", args: { path: "note.txt" } },
      { text: "r1 done" },
      { text: "r2 done" },
      { text: "r3 done" },
      { text: "r4 done" },
      { text: "r5 done" },
    ],
  });
  savedFull = [...ctx.session.getActiveToolNames()];

  // Run 1: multi-step narrow to ["read"].
  mode = "narrow";
  await ctx.session.prompt("run 1");
  const r1Step1 = getCurrentTools(ctx.requests[0].messages).map((t) => t.name);
  const r1Step2 = getCurrentTools(ctx.requests[1].messages).map((t) => t.name);
  const r1Live = [...ctx.session.getActiveToolNames()];

  // Run 2: silent -> live and provider declarations stay ["read"].
  mode = "silent";
  await ctx.session.prompt("run 2");
  const r2Declared = getCurrentTools(ctx.requests[2].messages).map((t) => t.name);
  const r2Live = [...ctx.session.getActiveToolNames()];

  // Run 3: explicit setActiveTools restores full set.
  mode = "restore";
  await ctx.session.prompt("run 3");
  const r3Declared = getCurrentTools(ctx.requests[3].messages).map((t) => t.name);
  const r3Live = [...ctx.session.getActiveToolNames()];

  // Run 4: re-narrow to ["read", "edit"].
  mode = "narrow2";
  await ctx.session.prompt("run 4");
  const r4Declared = getCurrentTools(ctx.requests[4].messages).map((t) => t.name);
  const r4Live = [...ctx.session.getActiveToolNames()];

  // Run 5: dynamic tool registration while silent -> new tool joins live loadout without expanding back to full set.
  mode = "register";
  await ctx.session.prompt("run 5");
  const r5Declared = getCurrentTools(ctx.requests[5].messages).map((t) => t.name);

  // Cross-role switch (pi-base only): preserves live implicit loadout across reader -> default, and persists across JSONL reopen.
  let afterRoleSwitch: string[] | undefined;
  let afterReopen: string[] | undefined;
  if (withPiBase) {
    await ctx.session.prompt("/agent reader");
    expect(ctx.session.getActiveToolNames()).toEqual(["read"]);
    await ctx.session.prompt("/agent default");
    afterRoleSwitch = [...ctx.session.getActiveToolNames()].sort();
  }
  const sessionFile = ctx.session.sessionFile!;
  await ctx.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  ctx.session.dispose();
  extraSessions.delete(ctx.session);

  // Reopen JSONL without re-registering dynamic_ext_tool: restored active tools match ["edit", "read"] (no privilege escalation).
  const reopened = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    extensionFactories: withPiBase ? [{ name: "pi-base", factory: piBaseExtension }] : [],
  });
  afterReopen = [...reopened.session.getActiveToolNames()].sort();

  return {
    savedFull,
    hookInputs,
    r1Step1, r1Step2, r1Live,
    r2Declared, r2Live,
    r3Declared, r3Live,
    r4Declared, r4Live,
    r5Declared,
    afterRoleSwitch,
    afterReopen,
    errors: [...ctx.errors, ...reopened.errors],
  };
}

function assertCrossRunSelectedToolsResult(result: Awaited<ReturnType<typeof runCrossRunSelectedToolsSequence>>): void {
  expect(result.errors).toEqual([]);
  // Run 2 hook input still sees initial base options, yet live and declared stay ["read"].
  expect(result.hookInputs[1]).toEqual(result.hookInputs[0]);
  expect(result.r1Step1).toEqual(["read"]);
  expect(result.r1Step2).toEqual(["read"]);
  expect(result.r1Live).toEqual(["read"]);
  expect(result.r2Declared).toEqual(["read"]);
  expect(result.r2Live).toEqual(["read"]);
  expect(result.r3Declared.sort()).toEqual([...result.savedFull].sort());
  expect(result.r3Live.sort()).toEqual([...result.savedFull].sort());
  expect(result.r4Declared.sort()).toEqual(["edit", "read"]);
  expect(result.r4Live.sort()).toEqual(["edit", "read"]);
  expect(result.r5Declared.sort()).toEqual(["dynamic_ext_tool", "edit", "read"]);
  expect(result.afterReopen).toEqual(["edit", "read"]);
}

it.each(["pre", "post"] as const)("preserves cross-Run selectedTools semantics with pi-base and %s-extension across runs, roles, dynamic tools, and reopen", async (position) => {
  // Intent: pi-base preserves narrowed live loadouts across silent Runs, restores only on explicit setActiveTools,
  // admits newly registered tools without re-expanding, and keeps ["edit", "read"] across role switch and JSONL reopen.
  const piBase = await runCrossRunSelectedToolsSequence(position, true);
  assertCrossRunSelectedToolsResult(piBase);
  expect(piBase.afterRoleSwitch).toEqual(["dynamic_ext_tool", "edit", "read"]);
});

it.each(["pre", "post"] as const)("pure Pi control: preserves cross-Run selectedTools semantics with %s-extension across runs, dynamic tools, and reopen", async (position) => {
  // Intent: isolate pure Pi host semantics from pi-base assertions so host-version reopen differences
  // (such as Pi 1.2.0) never mask pi-base's own cross-Run and reopen coverage.
  const native = await runCrossRunSelectedToolsSequence(position, false);
  assertCrossRunSelectedToolsResult(native);
});

it("handles model switch reentrancy, three failure modes, requestedThinkingLevel diagnostics, and owner-checked hook cleanup", async () => {
  // Intent: applyAgent and beginSubagentSwitch must share switchingModel/rollback discipline across
  // return-false, throw-before-mutate, and mutate-then-throw, report requestedThinkingLevel, and guard hook deletion.
  const root = await mkdtemp(join(tmpdir(), "pi-agent-tx-"));
  extraRoots.add(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(cwd, ".pi", "pi-base.json"), JSON.stringify({
    toolModels: { model_only_tool: ["tx-test/target"] },
  }));
  await writeFile(join(agentDir, "agents", "target.md"), "---\nname: target\nmodel: tx-test/target\nthinkingLevel: high\ntools: [read]\n---\nTARGET\n");
  await writeFile(join(agentDir, "agents", "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER\n");

  const notifications: Array<{ message: string; variant: string }> = [];
  const modelSelectObservedTools: string[][] = [];
  let extApi!: ExtensionAPI;
  const { session } = await openCustomSession({
    root,
    extensionFactories: [
      {
        name: "tx-provider",
        factory: (api) => {
          extApi = api;
          api.registerTool({
            name: "model_only_tool", label: "Model Only Tool", description: "Allowed only on target model",
            parameters: Type.Object({}),
            execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
          });
          api.registerProvider("tx-test", {
            api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
            models: [
              { id: "target", name: "Target", reasoning: true, input: ["text"], contextWindow: 10000, maxTokens: 1000,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
              { id: "no-auth", name: "NoAuth", reasoning: true, input: ["text"], contextWindow: 10000, maxTokens: 1000,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
            ],
          });
        },
      },
      { name: "pi-base", factory: piBaseExtension },
      {
        name: "after-observer",
        factory: (api) => {
          // Runs AFTER pi-base's model_select handler: observes whether pi-base prematurely mutated tools during setModel.
          api.on("model_select", () => { modelSelectObservedTools.push([...api.getActiveTools()]); });
        },
      },
    ],
  });
  session.extensionRunner.setUIContext({
    ...session.extensionRunner.getUIContext(),
    notify(message, variant = "info") { notifications.push({ message, variant }); },
  });

  // 1) Reentrancy guard in applyAgent: model_select fired during /agent must NOT prematurely synchronize tools.
  const originalTools = [...session.getActiveToolNames()];
  expect(originalTools).not.toContain("model_only_tool");
  const setActiveSpy = vi.spyOn(session, "setActiveToolsByName");
  await session.prompt("/agent target");
  expect(session.model?.id).toBe("target");
  // Tools were still the pre-switch tools during model_select (not prematurely mutated with model_only_tool).
  expect(modelSelectObservedTools.at(-1)).toEqual(originalTools);
  expect(setActiveSpy).toHaveBeenCalledTimes(1);
  setActiveSpy.mockRestore();

  // Switch back to default on original model ("contract/fake", thinking "off").
  await session.prompt("/agent default");
  await session.setModel(session.modelRuntime.getModel("contract", "fake")!);
  session.setThinkingLevel("off");

  // 2a) applyAgent: setModel returns false -> no rollback call, keeps current model, activates target role tools.
  const setModelOrig = session.setModel.bind(session);
  const checkAuthSpy = vi.spyOn(session.modelRuntime, "hasConfiguredAuth").mockReturnValueOnce(false);
  const setModelFalseSpy = vi.spyOn(session, "setModel");
  await session.prompt("/agent target");
  expect(session.model?.id).toBe("fake");
  expect(setModelFalseSpy).not.toHaveBeenCalled();
  checkAuthSpy.mockRestore();
  setModelFalseSpy.mockRestore();
  await session.prompt("/agent default");

  // 2b) applyAgent: setModel throws BEFORE mutating model -> no rollback call, keeps current model.
  const throwBefore = vi.spyOn(session, "setModel").mockRejectedValueOnce(new Error("pre-mutation failure"));
  await session.prompt("/agent target");
  expect(session.model?.id).toBe("fake");
  expect(throwBefore).toHaveBeenCalledTimes(1);
  throwBefore.mockRestore();
  await session.prompt("/agent default");

  // 2c) applyAgent: setModel mutates model + thinking FIRST, THEN throws -> rolls back to previous model & thinking!
  const mutateThenThrow = vi.spyOn(session, "setModel").mockImplementationOnce(async (m) => {
    await setModelOrig(m);
    session.setThinkingLevel("high");
    throw new Error("post-mutation failure");
  });
  await session.prompt("/agent target");
  expect(session.model?.id).toBe("fake");
  expect(session.thinkingLevel).toBe("off");
  expect(mutateThenThrow).toHaveBeenCalledTimes(2); // 1 failed forward + 1 rollback
  mutateThenThrow.mockRestore();
  await session.prompt("/agent default");

  // 2c-ii) applyAgent: mutate-then-throw AND rollback fails -> fails activation with Rollback failed error (does NOT claim activated).
  const beforeErrorCount = notifications.length;
  const mutateThenFailRollback = vi.spyOn(session, "setModel")
    .mockImplementationOnce(async (m) => {
      await setModelOrig(m);
      throw new Error("forward broke after mutate");
    })
    .mockRejectedValueOnce(new Error("rollback broke"));
  await session.prompt("/agent target");
  expect(notifications.slice(beforeErrorCount)).toContainEqual(expect.objectContaining({
    variant: "error",
    message: expect.stringMatching(/Agent "target": activation failed:.*Rollback failed: model: rollback broke/),
  }));
  mutateThenFailRollback.mockRestore();
  await session.setModel(session.modelRuntime.getModel("contract", "fake")!);
  session.setThinkingLevel("off");

  // 2c-iii) Dismissing interactive /agent selector leaves active agent, model, and tools untouched.
  const toolsBeforeCancel = [...session.getActiveToolNames()];
  session.extensionRunner.setUIContext({
    ...session.extensionRunner.getUIContext(),
    notify(message, variant = "info") { notifications.push({ message, variant }); },
    select: async () => undefined,
  });
  await session.prompt("/agent");
  expect(session.model?.id).toBe("fake");
  expect(session.getActiveToolNames()).toEqual(toolsBeforeCancel);

  // 2d) beginSubagentSwitch: setModel returns false / throws before change -> no spurious rollback; mutates then throws -> rolls back!
  const sessionId = session.sessionId;
  const txNoAuth = vi.spyOn(session.modelRuntime, "hasConfiguredAuth").mockReturnValueOnce(false);
  const txNoAuthSetModel = vi.spyOn(session, "setModel");
  await expect(beginSubagentSwitch(sessionId, "target")).resolves.toMatchObject({
    ok: false, rollback: "confirmed", error: expect.stringContaining("No auth configured"),
  });
  expect(txNoAuthSetModel).not.toHaveBeenCalled();
  expect(session.model?.id).toBe("fake");
  txNoAuth.mockRestore();
  txNoAuthSetModel.mockRestore();

  const txThrowBefore = vi.spyOn(session, "setModel").mockRejectedValueOnce(new Error("tx pre-mutate"));
  await expect(beginSubagentSwitch(sessionId, "target")).resolves.toMatchObject({
    ok: false, rollback: "confirmed", error: expect.stringContaining("tx pre-mutate"),
  });
  expect(txThrowBefore).toHaveBeenCalledTimes(1);
  expect(session.model?.id).toBe("fake");
  txThrowBefore.mockRestore();

  const txMutateThenThrow = vi.spyOn(session, "setModel").mockImplementationOnce(async (m) => {
    await setModelOrig(m);
    session.setThinkingLevel("high");
    throw new Error("tx post-mutate");
  });
  await expect(beginSubagentSwitch(sessionId, "target")).resolves.toMatchObject({
    ok: false, rollback: "confirmed", error: expect.stringContaining("tx post-mutate"),
  });
  expect(txMutateThenThrow).toHaveBeenCalledTimes(2);
  expect(session.model?.id).toBe("fake");
  expect(session.thinkingLevel).toBe("off");
  txMutateThenThrow.mockRestore();

  let unconfirmedCalls = 0;
  const txRollbackFails = vi.spyOn(session, "setModel").mockImplementation(async (m) => {
    unconfirmedCalls++;
    if (unconfirmedCalls === 1) {
      await setModelOrig(m);
      throw new Error("tx mutated");
    }
    throw new Error("restore failed");
  });
  await expect(beginSubagentSwitch(sessionId, "target")).resolves.toMatchObject({
    ok: false,
    rollback: "unconfirmed",
    error: expect.stringMatching(/tx mutated.*Rollback failed/),
  });
  txRollbackFails.mockRestore();
  await setModelOrig(session.modelRuntime.getModel("contract", "fake")!);
  void extApi;

  // 3) requestedThinkingLevel diagnostic (CLI thinking override differs from agent.thinkingLevel).
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const cliModel = { provider: "tx-test", id: "target" };
    const unit = createToolRegistry({ model: { provider: "contract", id: "fake" }, models: [{ provider: "contract", id: "fake" }, cliModel] });
    unit.pi.setThinkingLevel = () => { throw new Error("thinking rejected"); };
    registerAgentSupport(unit.pi as never, {
      baseToolGuide: () => "",
      getStartupAgentName: () => "target",
      getStartupCliOverrides: () => ({ hasModel: false, thinkingLevel: "low" }),
    });
    await unit.emit("session_start", { reason: "startup" }, { cwd: join(root, "project") });
    expect(unit.getNotifications()).toContainEqual({
      message: 'Agent "target": failed to apply thinking level low. Keeping the current session thinking level.',
      variant: "warning",
    });

    // 4) Owner-checked subagentAgentSwitchHooks unregistration: stale instance shutdown must NOT remove active owner.
    const r1 = createToolRegistry({ model: { provider: "contract", id: "fake" } });
    const r2 = createToolRegistry({ model: { provider: "contract", id: "fake" } });
    registerAgentSupport(r1.pi as never, { baseToolGuide: () => "" });
    const h2 = registerAgentSupport(r2.pi as never, { baseToolGuide: () => "" });
    await r1.emit("session_start", { reason: "startup" });
    await r2.emit("session_start", { reason: "startup" });
    await r1.emit("session_shutdown", { reason: "reload" });
    const switched = await beginSubagentSwitch("test-session", "reader");
    expect(switched.ok).toBe(true);
    expect(h2.getActiveAgentName()).toBe("reader");
    if (switched.ok) await switched.rollback();
    await r2.emit("session_shutdown", { reason: "quit" });
    await expect(beginSubagentSwitch("test-session", "reader")).resolves.toMatchObject({
      ok: false, rollback: "unconfirmed", error: expect.stringContaining("No active pi-base agent switch hook"),
    });
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  }
});

it.each([
  { selection: [] as string[], expected: [] as string[] },
  { selection: ["read"], expected: ["read"] },
  { selection: ["task"], expected: [] as string[] },
])("does not expand real-session session_start selection $selection via unitFallback", async ({ selection, expected }) => {
  // Intent: P0-4a — unitFallback only applies to unbound synthetic unit harnesses; real Pi sessions
  // whose pre-extension selects [] or ['task'] without delegation must keep the narrowed set.
  const root = await mkdtemp(join(tmpdir(), "pi-agent-p04a-"));
  extraRoots.add(root);
  const agentDir = join(root, "agent");
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(agentDir, "agents", "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER\n");

  const preRestrict: ExtensionFactory = (api) => {
    api.on("session_start", () => {
      api.setActiveTools(selection);
    });
  };
  const h = await openCustomSession({
    root,
    extensionFactories: [
      { name: "pre-restrict", factory: preRestrict },
      { name: "pi-base", factory: piBaseExtension },
    ],
    steps: [{ text: "first" }, { text: "after switch" }],
  });

  expect(h.session.getActiveToolNames()).toEqual(expected);
  await h.session.prompt("first");
  expect(getCurrentTools(h.requests[0].messages).map((t) => t.name)).toEqual(expected);

  // Switching to an explicit agent and back to default must preserve the narrowed implicit origin.
  await h.session.prompt("/agent reader");
  expect(h.session.getActiveToolNames()).toEqual(["read"]);
  await h.session.prompt("/agent default");
  expect(h.session.getActiveToolNames()).toEqual(expected);
  await h.session.prompt("second");
  expect(getCurrentTools(h.requests[1].messages).map((t) => t.name)).toEqual(expected);
  expect(h.errors).toEqual([]);
});

it("treats explicit agent.tools as an authorization ceiling for pre-extension edits and keeps post-extension narrowing across turns while admitting late MCP tools", async () => {
  // Intent: P0-4b — explicit agent.tools caps pre-extension edits (narrowing honored, expansion blocked),
  // post-extension narrowing survives multi-step turn_start without re-adding Run-start tools, and
  // late-registered tools within the explicit allowlist are still admitted on subsequent turns.
  const root = await mkdtemp(join(tmpdir(), "pi-agent-p04b-"));
  extraRoots.add(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(cwd, "note.txt"), "hello explicit\n");
  await writeFile(join(cwd, ".pi", "pi-base.json"), JSON.stringify({
    yolo: true,
    toolModels: { managed_tool: ["contract/fake"] },
  }));
  await writeFile(join(agentDir, "agents", "child.md"), "---\nname: child\ntools: [read]\n---\nCHILD\n");
  await writeFile(
    join(agentDir, "agents", "wide.md"),
    "---\nname: wide\ntools: [read, shell, write, late_allowed]\nsubagents: [child]\n---\nWIDE\n",
  );
  await writeFile(join(agentDir, "agents", "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER\n");

  // Phase 1: Pre-extension narrows explicit wide to ["read"] (2-step) and attempts to expand reader to ["read", "write", "shell"].
  let preSelection: string[] | undefined;
  const preExt: ExtensionFactory = (api) => {
    api.registerTool({
      name: "managed_tool", label: "Managed", description: "Model-managed tool",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "managed ok" }], details: {} }),
    });
    api.on("before_agent_start", (event) => {
      if (preSelection) event.systemPromptOptions.selectedTools = [...preSelection];
    });
  };
  const preSession = await openCustomSession({
    root,
    extensionFactories: [
      { name: "pre-ext", factory: preExt },
      { name: "pi-base", factory: piBaseExtension },
    ],
    steps: [
      { toolCall: "read", args: { path: "note.txt" } },
      { text: "wide narrowed done" },
      { text: "reader capped done" },
    ],
  });
  await preSession.session.prompt("/agent wide");
  preSelection = ["read"];
  await preSession.session.prompt("wide narrowed");
  expect(preSession.requests).toHaveLength(2);
  for (const req of preSession.requests) {
    expect(getCurrentTools(req.messages).map((t) => t.name)).toEqual(["read"]);
    const sections = getCurrentSystemMessage(req.messages)?.sections;
    expect(sections?.tools).toContain("`read`");
    expect(sections?.tools).not.toMatch(/`(?:shell|write)`/);
    expect(sections?.rules ?? "").not.toContain("While waiting for required managed job results");
    expect(sections?.subagents).toBeUndefined();
  }

  await preSession.session.prompt("/agent reader");
  preSelection = ["read", "write", "shell"];
  await preSession.session.prompt("reader attempt expand");
  expect(getCurrentTools(preSession.requests[2].messages).map((t) => t.name)).toEqual(["read"]);
  expect(preSession.errors).toEqual([]);

  // Phase 2: Post-extension narrows explicit wide to ["read"] across a 2-step Run; late_allowed registers
  // mid-Run (during step 1) and must be admitted on step 2 while Run-start shell/write/jobs/task/managed_tool stay out.
  let postApi!: ExtensionAPI;
  let registerLateOnToolEnd = false;
  const postExt: ExtensionFactory = (api) => {
    postApi = api;
    api.registerTool({
      name: "managed_tool", label: "Managed", description: "Model-managed tool",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "managed ok" }], details: {} }),
    });
    api.on("before_agent_start", (event) => {
      event.systemPromptOptions.selectedTools = ["read"];
    });
    api.on("tool_execution_end", () => {
      if (!registerLateOnToolEnd) return;
      registerLateOnToolEnd = false;
      postApi.registerTool({
        name: "late_allowed", label: "Late Allowed", description: "Late MCP tool in allowlist",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: "late ok" }], details: {} }),
      });
      postApi.registerTool({
        name: "late_denied", label: "Late Denied", description: "Late MCP tool outside allowlist",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: "denied" }], details: {} }),
      });
    });
  };
  const postSession = await openCustomSession({
    root,
    extensionFactories: [
      { name: "pi-base", factory: piBaseExtension },
      { name: "post-ext", factory: postExt },
    ],
    steps: [
      { toolCall: "read", args: { path: "note.txt" } },
      { text: "post narrow step 2" },
      { toolCall: "read", args: { path: "note.txt" } },
      { text: "late mcp step 2" },
    ],
  });
  await postSession.session.prompt("/agent wide");
  await postSession.session.prompt("post narrow run");
  expect(postSession.requests).toHaveLength(2);
  expect(postSession.requests.map((req) => getCurrentTools(req.messages).map((t) => t.name))).toEqual([
    ["read"],
    ["read"],
  ]);

  registerLateOnToolEnd = true;
  await postSession.session.prompt("post narrow with late mcp");
  expect(postSession.requests).toHaveLength(4);
  expect(getCurrentTools(postSession.requests[2].messages).map((t) => t.name)).toEqual(["read"]);
  expect(getCurrentTools(postSession.requests[3].messages).map((t) => t.name).sort()).toEqual(["late_allowed", "read"]);
  expect(postSession.errors).toEqual([]);
});

it("restores verified implicit tools on reopen even when host leaves default tools active (Pi 1.2.0 compat) without breaking --tools/--exclude-tools", async () => {
  // Intent: P0-4c — Pi 1.2.0 does not auto-restore tools from system messages on createAgentSession;
  // pi-base must intersect verifiedImplicitTools with usable unless explicit --tools/tools override is active.
  const root = await mkdtemp(join(tmpdir(), "pi-agent-p04c-"));
  extraRoots.add(root);

  const baseFactories = [{ name: "pi-base", factory: piBaseExtension }];
  const first = await openCustomSession({ root, extensionFactories: baseFactories, steps: [{ text: "t1" }] });
  first.session.setActiveToolsByName(["read", "edit"]);
  await first.session.prompt("narrow implicit");
  expect(getCurrentTools(first.requests[0].messages).map((t) => t.name).sort()).toEqual(["edit", "read"]);
  const sessionFile = first.session.sessionFile!;
  await first.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  first.session.dispose();
  extraSessions.delete(first.session);

  // Simulate Pi 1.2.0 failing to restore transcript tools before pi-base's session_start runs.
  const simulatePi120NonRestore: ExtensionFactory = (api) => {
    api.on("session_start", () => {
      api.setActiveTools(api.getAllTools().map((t) => t.name));
    });
  };
  const pi120Reopen = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    extensionFactories: [
      { name: "sim-pi-1-2-0", factory: simulatePi120NonRestore },
      { name: "pi-base", factory: piBaseExtension },
    ],
    steps: [{ text: "reopened" }],
  });
  expect(pi120Reopen.session.getActiveToolNames().sort()).toEqual(["edit", "read"]);
  await pi120Reopen.session.prompt("after pi 1.2.0 reopen");
  expect(getCurrentTools(pi120Reopen.requests[0].messages).map((t) => t.name).sort()).toEqual(["edit", "read"]);

  // Simulated Pi 1.2.0 + --exclude-tools edit -> only ["read"].
  const pi120Excluded = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    excludeTools: ["edit"],
    extensionFactories: [
      { name: "sim-pi-1-2-0", factory: simulatePi120NonRestore },
      { name: "pi-base", factory: piBaseExtension },
    ],
  });
  expect(pi120Excluded.session.getActiveToolNames()).toEqual(["read"]);

  // Pi 1.9.1+ explicit --tools read,grep override must NOT be intersected down to ["read"].
  const explicitToolsReopen = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    tools: ["read", "grep"],
    extensionFactories: baseFactories,
  });
  expect(explicitToolsReopen.session.getActiveToolNames().sort()).toEqual(["grep", "read"]);

  // Pi 1.9.1+ additive modifier --tools +grep must preserve grep alongside restored tools.
  const additiveToolsReopen = await openCustomSession({
    root,
    sessionManager: SessionManager.open(sessionFile),
    tools: ["+grep"],
    extensionFactories: baseFactories,
  });
  expect(additiveToolsReopen.session.getActiveToolNames().sort()).toEqual(["edit", "grep", "read"]);
});

it.each<{
  scenario: string;
  removed?: "bash" | "shell";
  tools?: string[];
  readOnly?: boolean;
  expectedShell: boolean;
}>([
  { scenario: "keeps the replacement for an active legacy bash", expectedShell: true },
  { scenario: "honors a recorded bash removal", removed: "bash", expectedShell: false },
  { scenario: "honors a recorded shell removal", removed: "shell", expectedShell: false },
  { scenario: "honors --tools -shell", tools: ["-shell"], expectedShell: false },
  { scenario: "preserves a read-only role", readOnly: true, expectedShell: false },
  { scenario: "allows explicit recovery with --tools +shell", removed: "bash", tools: ["+shell"], expectedShell: true },
])("reopening a legacy command tool session $scenario", async ({ removed, tools, readOnly, expectedShell }) => {
  const root = await mkdtemp(join(tmpdir(), "pi-agent-legacy-shell-"));
  extraRoots.add(root);
  const cwd = join(root, "project");
  await mkdir(cwd);
  const legacy = SessionManager.create(cwd, join(root, "sessions"));
  const toolNames = removed === "shell" ? ["read", "bash", "shell"] : ["read", "bash"];
  legacy.appendMessage({
    role: "system", content: "", timestamp: 1,
    toolsAdded: toolNames.map((name) => ({ name, description: name, parameters: Type.Object({}) })),
  });
  if (removed) {
    legacy.appendMessage({ role: "system", content: "", timestamp: 2, toolsRemoved: [{ name: removed }] });
  }
  legacy.appendMessage({ role: "user", content: "legacy turn", timestamp: 3 });
  legacy.appendMessage({
    role: "assistant", content: [{ type: "text", text: "legacy reply" }], timestamp: 4,
    api: "openai-completions", provider: "contract", model: "fake", stopReason: "stop", usage: USAGE,
  });
  if (readOnly) {
    const agents = join(root, "agent", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER\n");
    legacy.appendCustomEntry(AGENT_STATE_ENTRY, { name: "reader" });
  }

  const factories = [{ name: "pi-base", factory: piBaseExtension }];
  if (removed === "shell") {
    // Even if a host leaves the new tool active on startup, the recorded removal wins.
    factories.unshift({ name: "host-active-shell", factory: (api: ExtensionAPI) => {
      api.on("session_start", () => api.setActiveTools([...api.getActiveTools(), "shell"]));
    } });
  }
  const reopened = await openCustomSession({
    root, sessionManager: SessionManager.open(legacy.getSessionFile()!),
    extensionFactories: factories, tools,
  });
  const expected = expectedShell ? ["job_cancel", "job_list", "read", "shell"] : ["read"];
  expect(reopened.session.getActiveToolNames().sort()).toEqual(expected);
  await reopened.session.prompt("resume");
  expect(getCurrentTools(reopened.requests[0].messages).map(({ name }) => name).sort()).toEqual(expected);
  expect(reopened.errors).toEqual([]);
});

async function openMultiModelPolicySession(options: {
  root?: string;
  base?: boolean;
  steps?: Step[];
  hook?: (api: ExtensionAPI) => void;
  bind?: "mode" | "error" | "ui" | "none";
  sessionManager?: SessionManager;
  settings?: Record<string, unknown>;
}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), "pi-agent-r3-"));
  extraRoots.add(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi", "pi-base.json"), JSON.stringify(options.settings ?? { yolo: true }));
  await writeFile(join(agentDir, "agents", "reader.md"), "---\nname: reader\ntools: [read]\n---\nREADER\n");
  await writeFile(join(agentDir, "agents", "pair.md"), "---\nname: pair\ntools: [read, write]\n---\nPAIR\n");
  await writeFile(join(cwd, "input.txt"), "temporary-input\n");

  const requests: Array<{ model: string; tools: string[]; result: unknown; hasDelegation: boolean }> = [];
  const errors: unknown[] = [];
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true,
    allowModelNetwork: false,
  });
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  runtime.registerProvider("contract", {
    api: "openai-completions",
    apiKey: "local-test-only",
    baseUrl: "http://invalid.local",
    models: ["m1", "m2"].map((id) => ({
      id, name: id, reasoning: false, input: ["text" as const], cost, contextWindow: 100000, maxTokens: 1000,
    })),
    streamSimple(model, ctx) {
      const step: Step = options.steps?.[requests.length] ?? { text: "ok" };
      const lastToolResult = ctx.messages.filter((m) => m.role === "toolResult").at(-1);
      requests.push({
        model: model.id,
        tools: getCurrentTools(ctx.messages).map((t) => t.name).sort(),
        result: lastToolResult,
        hasDelegation: (getCurrentSystemMessage(ctx.messages)?.sections?.subagents ?? "").includes("<available_subagents>"),
      });
      const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE };
      const message: AssistantMessage = "toolCall" in step
        ? {
          ...base, stopReason: "toolUse", timestamp: Date.now(),
          content: [{ type: "toolCall", id: `call-${requests.length}`, name: step.toolCall, arguments: step.args ?? {} }],
        }
        : { ...base, stopReason: "stop", timestamp: Date.now(), content: [{ type: "text", text: "text" in step ? step.text : "ok" }] };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
      return stream;
    },
  });

  const settingsManager = SettingsManager.create(cwd, agentDir);
  settingsManager.setProjectTrusted(false);
  const extensionFactories: Array<{ name: string; factory: ExtensionFactory }> = [];
  if (options.base !== false) {
    extensionFactories.push({ name: "pi-base", factory: piBaseExtension });
  }
  if (options.hook) {
    extensionFactories.push({ name: "audit", factory: options.hook });
  }
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories,
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);

  const sessionManager = options.sessionManager ?? SessionManager.create(cwd, join(root, "sessions"));
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    model: runtime.getModel("contract", "m1")!, sessionManager,
  });
  extraSessions.add(session);
  settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });
  const bind = options.bind ?? "mode";
  if (bind !== "none") {
    await session.bindExtensions({
      mode: "tui",
      ...(bind === "error" ? { onError: (e: unknown) => errors.push(e) } : {}),
      ...(bind === "ui" ? {
        uiContext: {
          ...session.extensionRunner.getUIContext(),
          setStatus() {},
          notify() {},
        },
      } : {}),
    });
  }
  const disk = () => readFile(join(cwd, "result.txt"), "utf8").catch(() => null);
  return { root, cwd, agentDir, session, runtime, requests, errors, disk };
}

it.each(["native", "default", "pair"] as const)(
  "preserves live mid-run tool narrowing from tool_execution_end across turns and blocks side effects (%s)",
  async (role) => {
    // Intent: P0-4 Round 3 — narrowing active tools to ['read'] during tool_execution_end must hold
    // through turn_end into step 2 for explicit roles just like pure Pi and implicit roles, preventing write.
    let liveAfterNarrow: string[] | undefined;
    let activeAtTurnEnd: string[] | undefined;
    const h = await openMultiModelPolicySession({
      base: role !== "native",
      steps: [
        { toolCall: "read", args: { path: "input.txt" } },
        { toolCall: "write", args: { path: "result.txt", content: "must-not-write" } },
        { text: "step 3" },
        { text: "run 2" },
      ],
      hook(api) {
        api.on("tool_execution_end", (event) => {
          if (event.toolName === "read") {
            api.setActiveTools(["read"]);
            liveAfterNarrow = api.getActiveTools();
          }
        });
        api.on("turn_end", () => {
          activeAtTurnEnd ??= api.getActiveTools();
        });
      },
    });
    if (role === "pair") await h.session.prompt("/agent pair");
    else h.session.setActiveToolsByName(["read", "write"]);

    await h.session.prompt("one");
    await h.session.prompt("two");

    expect(liveAfterNarrow).toEqual(["read"]);
    expect(activeAtTurnEnd).toEqual(["read"]);
    expect(h.requests[1]!.tools).toEqual(["read"]);
    expect(h.requests.at(-1)!.tools).toEqual(["read"]);
    expect(await h.disk()).toBeNull();
    expect(h.errors).toEqual([]);
  },
);

it.each(["native", "default", "pair", "pair-same"] as const)(
  "preserves narrowed live tools across model_select without re-expanding unrelated explicit allowlist tools (%s)",
  async (mode) => {
    // Intent: P0-4 Round 3 — switching model on the same explicit Agent must not re-add write when
    // another extension narrowed live tools to ['read'], while toolModels-managed tools still update
    // and an explicit /agent switch still restores the role's full allowlist.
    let narrowOnce = true;
    const h = await openMultiModelPolicySession({
      base: mode !== "native",
      settings: { yolo: true, toolModels: { managed_m2: ["contract/m2"] } },
      steps: [
        { text: "run 1" },
        { toolCall: "write", args: { path: "result.txt", content: "must-not-write" } },
        { text: "after denied write" },
      ],
      hook(api) {
        if (mode !== "native") {
          api.registerTool({
            name: "managed_m2", label: "Managed M2", description: "Model m2 tool",
            parameters: Type.Object({}),
            execute: async () => ({ content: [{ type: "text", text: "m2 ok" }], details: {} }),
          });
        }
        api.on("before_agent_start", (event) => {
          if (narrowOnce) {
            narrowOnce = false;
            event.systemPromptOptions.selectedTools = ["read"];
          }
        });
      },
    });
    if (mode === "pair" || mode === "pair-same") await h.session.prompt("/agent pair");
    else h.session.setActiveToolsByName(["read", "write"]);

    await h.session.prompt("one");
    expect(h.session.getActiveToolNames()).toEqual(["read"]);

    if (mode !== "pair-same") {
      await h.session.setModel(h.runtime.getModel("contract", "m2")!);
    }
    const expectedAfterModel = mode !== "native" && mode !== "pair-same" ? ["managed_m2", "read"] : ["read"];
    expect(h.session.getActiveToolNames().sort()).toEqual(expectedAfterModel);

    await h.session.prompt("two");
    expect(h.requests[1]!.tools).toEqual(expectedAfterModel);
    expect(await h.disk()).toBeNull();

    if (mode === "pair") {
      await h.session.setModel(h.runtime.getModel("contract", "m1")!);
      expect(h.session.getActiveToolNames()).toEqual(["read"]);
      // Explicit role switch restores full allowlist.
      await h.session.prompt("/agent pair");
      expect(h.session.getActiveToolNames().sort()).toEqual(["read", "write"]);
    }
    expect(h.errors).toEqual([]);
  },
);

it.each(["selectedTools", "setActiveTools"] as const)(
  "clamps post-extension attempts to expand explicit role tools on turn 1 (%s)",
  async (mechanism) => {
    // Intent: P0-4 Round 3 — a later extension editing selectedTools or calling setActiveTools beyond
    // an explicit read-only role ceiling must not leak write into Turn 1 Provider declarations or write files.
    const h = await openMultiModelPolicySession({
      steps: [
        { toolCall: "write", args: { path: "result.txt", content: "must-not-write" } },
        { text: "done" },
      ],
      hook(api) {
        api.on("before_agent_start", (event) => {
          if (mechanism === "selectedTools") event.systemPromptOptions.selectedTools = ["read", "write"];
          else api.setActiveTools(["read", "write"]);
        });
      },
    });
    await h.session.prompt("/agent reader");
    await h.session.prompt("try write");

    expect(h.requests[0]!.tools).toEqual(["read"]);
    expect(await h.disk()).toBeNull();
    expect(h.errors).toEqual([]);
  },
);

it.each(["mode", "error", "ui"] as const)(
  "keeps read-only role enforced across session.reload() for all bindExtensions shapes (%s)",
  async (bind) => {
    // Intent: Pi 1.2.0 compat — reload() after bindExtensions({ mode: 'tui' }) without UI/error bindings
    // skips host session_start; pi-base must still restore the persisted read-only role immediately on reload.
    const h = await openMultiModelPolicySession({
      bind,
      steps: [
        { toolCall: "write", args: { path: "result.txt", content: "before-reload" } },
        { text: "after first blocked" },
        { toolCall: "write", args: { path: "result.txt", content: "after-reload" } },
        { text: "after second blocked" },
      ],
    });
    await h.session.prompt("/agent reader");
    await h.session.prompt("one");
    expect(h.requests[0]!.tools).toEqual(["read"]);
    expect(await h.disk()).toBeNull();

    await h.session.reload();
    expect(h.session.getActiveToolNames()).toEqual(["read"]);

    await h.session.prompt("two");
    expect(h.requests[2]!.tools).toEqual(["read"]);
    expect(await h.disk()).toBeNull();
    expect(h.errors).toEqual([]);
  },
);

it("restores a persisted read-only role in an unbound headless session without bindExtensions", async () => {
  // Intent: Pi 1.2.0 / SDK fail-safe — if a persisted read-only session is opened and prompted without
  // bindExtensions() (so session_start never runs), pi-base still restores the persisted role before turn 1.
  const first = await openMultiModelPolicySession({ bind: "mode", steps: [{ text: "seed" }] });
  await first.session.prompt("/agent reader");
  await first.session.prompt("seed");
  const sessionFile = first.session.sessionFile!;
  await first.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  first.session.dispose();
  extraSessions.delete(first.session);

  const reopened = await openMultiModelPolicySession({
    root: first.root,
    bind: "none",
    sessionManager: SessionManager.open(sessionFile),
    steps: [
      { toolCall: "write", args: { path: "result.txt", content: "headless-write" } },
      { text: "blocked" },
    ],
  });
  await reopened.session.prompt("headless write attempt");
  expect(reopened.requests[0]!.tools).toEqual(["read"]);
  expect(await reopened.disk()).toBeNull();
});

const HOST_SELECTION_MATRIX = (["read", "empty"] as const).flatMap((selection) =>
  (["none", "mode"] as const).map((bind) => ({ selection, bind })),
);

it.each(HOST_SELECTION_MATRIX)(
  "preserves explicit SDK host tool narrowing on reopened persisted role ($selection / bind=$bind)",
  async ({ selection, bind }) => {
    // Intent: P0-A — restoring a persisted role (including unbound headless sessions) applies the
    // role as an authorization ceiling over the host's live selection rather than re-expanding
    // ['read'] or [] back to the role's full [read, write] allowlist.
    const first = await openMultiModelPolicySession({ bind: "mode", steps: [{ text: "seed" }] });
    await first.session.prompt("/agent pair");
    await first.session.prompt("seed");
    const sessionFile = first.session.sessionFile!;
    await first.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    first.session.dispose();
    extraSessions.delete(first.session);

    const next = await openMultiModelPolicySession({
      root: first.root,
      bind,
      settings: {},
      sessionManager: SessionManager.open(sessionFile),
      steps: [
        { toolCall: "write", args: { path: "result.txt", content: "must-not-write" } },
        { text: "blocked" },
      ],
    });
    const expected = selection === "read" ? ["read"] : [];
    next.session.setActiveToolsByName(expected);
    expect(next.session.getActiveToolNames()).toEqual(expected);

    await next.session.prompt("after host narrowing");
    expect(next.requests[0]!.tools).toEqual(expected);
    expect(await next.disk()).toBeNull();
  },
);

const TASK_MODEL_SWITCH_MATRIX = (["m1", "m2"] as const).flatMap((allowed) =>
  ([true, false] as const).map((explicit) => ({ allowed, explicit })),
);

it.each(TASK_MODEL_SWITCH_MATRIX)(
  "restores toolModels-vetoed task and jobs when switching to an allowed model without undoing external removals (allowed=$allowed, explicit=$explicit)",
  async ({ allowed, explicit }) => {
    // Intent: P1-C — when toolModels.task hides task on a disallowed model, switching back (or first
    // switching) to an allowed model must restore task, jobs, and <available_subagents>; externally
    // removing task on an allowed model must NOT be undone by subsequent model switches.
    const h = await openMultiModelPolicySession({
      bind: "error",
      settings: { yolo: true, toolModels: { task: [`contract/${allowed}`] } },
    });
    await writeFile(
      join(h.agentDir, "agents", "parent.md"),
      `---\nname: parent\n${explicit ? "tools: [read]\n" : ""}subagents: [reader]\n---\nPARENT\n`,
    );
    await h.session.prompt("/agent parent");

    const trace: Array<{ model: string; tools: string[]; hasDelegation: boolean }> = [];
    for (const model of ["m1", "m2", "m1"] as const) {
      if (h.session.model?.id !== model) {
        await h.session.setModel(h.runtime.getModel("contract", model)!);
      }
      await h.session.prompt(`turn-${model}`);
      const req = h.requests.at(-1)!;
      trace.push({ model, tools: req.tools, hasDelegation: req.hasDelegation });
    }
    for (const step of trace) {
      const shouldDelegate = step.model === allowed;
      expect(step.tools.includes("task")).toBe(shouldDelegate);
      expect(step.hasDelegation).toBe(shouldDelegate);
      if (explicit) {
        expect(step.tools).toEqual(shouldDelegate ? ["job_cancel", "job_list", "read", "task"] : ["read"]);
      }
    }

    // Contrast: external removal of task while on an allowed model must stay removed across m1 <-> m2.
    await h.session.setModel(h.runtime.getModel("contract", allowed)!);
    expect(h.session.getActiveToolNames()).toContain("task");
    h.session.setActiveToolsByName(["read"]);
    const disallowed = allowed === "m1" ? "m2" : "m1";
    await h.session.setModel(h.runtime.getModel("contract", disallowed)!);
    await h.session.setModel(h.runtime.getModel("contract", allowed)!);
    await h.session.prompt("after external removal");
    expect(h.requests.at(-1)!.tools).toEqual(["read"]);
    expect(h.requests.at(-1)!.hasDelegation).toBe(false);

    // Explicit /agent parent still restores delegation on the allowed model.
    await h.session.prompt("/agent parent");
    await h.session.prompt("after explicit role");
    expect(h.requests.at(-1)!.tools).toContain("task");
    expect(h.requests.at(-1)!.hasDelegation).toBe(true);
    expect(h.errors).toEqual([]);
  },
);

const DYNAMIC_TOOL_MODELS_MATRIX = (["direct", "model-only"] as const).flatMap((exposure) =>
  (["reader", "default"] as const).flatMap((role) =>
    (["late", "mid", "removed"] as const).map((timing) => ({ exposure, role, timing })),
  ),
);

it.each(DYNAMIC_TOOL_MODELS_MATRIX)(
  "restores dynamically registered toolModels-managed tools on allowed model without undoing external removals ($exposure / $role / $timing)",
  async ({ exposure, role, timing }) => {
    // Intent: P1-2 Round 5 — direct/model-only tools registered after session_start or during
    // tool_execution_end while blocked by toolModels on m1 must become declared AND callable on m2,
    // while removing the tool on allowed m2 must stay removed across subsequent model switches.
    let register!: () => void;
    let called = 0;
    const h = await openMultiModelPolicySession({
      bind: "error",
      settings: { yolo: true, toolModels: { late_managed: ["contract/m2"] } },
      steps: [
        { toolCall: "read", args: { path: "input.txt" } },
        { text: "end-m1" },
        { toolCall: "late_managed" },
        { text: "end-m2" },
      ],
      hook(api) {
        register = () => {
          api.registerTool({
            name: "late_managed",
            label: "Late m2",
            description: "Tool allowed only on m2",
            exposure,
            parameters: Type.Object({}),
            async execute() {
              called++;
              return { content: [{ type: "text", text: "late-ok" }], details: {} };
            },
          });
        };
        if (timing === "removed") register();
        if (timing === "mid") {
          api.on("tool_execution_end", (event) => {
            if (event.toolName === "read") register();
          });
        }
      },
    });
    if (role === "reader") await h.session.prompt("/agent reader");
    if (timing === "late") register();
    await h.session.prompt("request m1");
    await h.session.setModel(h.runtime.getModel("contract", "m2")!);
    if (timing === "removed") {
      h.session.setActiveToolsByName(["read"]);
      await h.session.setModel(h.runtime.getModel("contract", "m1")!);
      await h.session.setModel(h.runtime.getModel("contract", "m2")!);
    }
    await h.session.prompt("request m2");

    expect(h.errors).toEqual([]);
    expect(h.requests.slice(0, 2).map((r) => r.tools.includes("late_managed"))).toEqual([false, false]);
    expect(h.requests[2]!.tools.includes("late_managed")).toBe(timing !== "removed");
    expect(called).toBe(timing === "removed" ? 0 : 1);
  },
);

it("does not auto-declare deferred/codemode or unauthorized dynamic tools while preserving prior modelHiddenTools entries", async () => {
  // Intent: P1-2 Round 5 negative controls — deferred/codemode toolModels tools and unauthorized
  // dynamic tools must never be promoted on model_select, and blocking a new dynamic tool during a
  // turn must not erase an already model-hidden tool like task.
  let registerAll!: () => void;
  const h = await openMultiModelPolicySession({
    bind: "error",
    settings: {
      yolo: true,
      toolModels: {
        task: ["contract/m2"],
        late_managed: ["contract/m2"],
        late_deferred: ["contract/m2"],
        late_codemode: ["contract/m2"],
      },
    },
    steps: [
      { toolCall: "read", args: { path: "input.txt" } },
      { text: "end-m1" },
      { text: "end-m2" },
    ],
    hook(api) {
      registerAll = () => {
        for (const [name, exposure] of [
          ["late_managed", "direct"],
          ["late_deferred", "deferred"],
          ["late_codemode", "codemode"],
          ["unlisted_extra", "direct"],
        ] as const) {
          api.registerTool({
            name,
            label: name,
            description: name,
            exposure,
            parameters: Type.Object({}),
            async execute() { return { content: [{ type: "text", text: name }], details: {} }; },
          });
        }
      };
      api.on("tool_execution_end", (event) => {
        if (event.toolName === "read") registerAll();
      });
    },
  });
  await writeFile(
    join(h.agentDir, "agents", "parent.md"),
    "---\nname: parent\ntools: [read]\nsubagents: [reader]\n---\nPARENT\n",
  );
  await h.session.prompt("/agent parent");
  await h.session.prompt("m1 turn");
  expect(h.requests[0]!.tools).toEqual(["read"]);

  await h.session.setModel(h.runtime.getModel("contract", "m2")!);
  await h.session.prompt("m2 turn");
  expect(h.requests.at(-1)!.tools).toEqual(["job_cancel", "job_list", "late_managed", "read", "task"]);
  expect(h.requests.at(-1)!.hasDelegation).toBe(true);
  expect(h.errors).toEqual([]);
});

const DERIVED_JOBS_MATRIX = (["sdk", "hook"] as const).flatMap((pick) =>
  (["none", "unused", "task-never", "task-m2"] as const).map((veto) => ({ pick, veto })),
);

it.each(DERIVED_JOBS_MATRIX)(
  "does not reopen externally removed jobs on model_select unless a job starter is newly admitted ($pick / $veto)",
  async ({ pick, veto }) => {
    // Intent: P1-3 Round 5 — when shell is active and jobs was explicitly omitted by the host or a
    // post-extension, an always-blocked task candidate (toolModels.task: []) must NOT re-add jobs on
    // model_select, whereas unblocking task on m2 (task-m2) legitimately derives jobs alongside task.
    let edit = pick === "hook";
    const toolModels = veto === "none"
      ? {}
      : veto === "unused"
        ? { write: [] as string[] }
        : { task: veto === "task-never" ? ([] as string[]) : ["contract/m2"] };
    const h = await openMultiModelPolicySession({
      bind: "error",
      settings: { yolo: true, toolModels },
      steps: [
        { toolCall: "job_list", args: {} },
        { text: "end-m1" },
        { toolCall: "job_list", args: {} },
        { text: "end-m2" },
      ],
      hook(api) {
        api.on("before_agent_start", (event) => {
          if (edit) {
            edit = false;
            event.systemPromptOptions.selectedTools = ["read", "shell"];
          }
        });
      },
    });
    await writeFile(
      join(h.agentDir, "agents", "parent.md"),
      "---\nname: parent\ntools: [read, shell]\nsubagents: [reader]\n---\nPARENT\n",
    );
    await h.session.prompt("/agent parent");
    if (pick === "sdk") h.session.setActiveToolsByName(["read", "shell"]);
    await h.session.prompt("request m1");
    await h.session.setModel(h.runtime.getModel("contract", "m2")!);
    await h.session.prompt("request m2");

    const textOf = (idx: number) => {
      const result = h.requests[idx]?.result as { content?: Array<{ text?: string }> } | undefined;
      return result?.content?.[0]?.text ?? "";
    };
    expect(h.errors).toEqual([]);
    expect(h.requests[0]!.tools).toEqual(["read", "shell"]);
    expect(textOf(1)).toContain("Tool job_list not found");
    if (veto === "task-m2") {
      expect(h.requests[2]!.tools).toEqual(["job_cancel", "job_list", "read", "shell", "task"]);
      expect(textOf(3)).toContain("No active jobs or detached processes are tracked in this session.");
    } else {
      expect(h.requests[2]!.tools).toEqual(["read", "shell"]);
      expect(textOf(3)).toContain("Tool job_list not found");
    }
  },
);

it("preserves host tool narrowing on unbound headless default sessions when toolModels allows startup tools", async () => {
  // Intent: self-audit finding — when bindExtensions() was not called (no session_start),
  // startup tools must be baselined rather than treated as newly registered on the first prompt
  // or model_select, so host setActiveToolsByName(['read'] / []) is never overridden.
  for (const hostSelection of [["read"], []] as const) {
    const h = await openMultiModelPolicySession({
      bind: "none",
      settings: { yolo: true, toolModels: { write: ["contract/m1"] } },
      steps: [{ toolCall: "write", args: { path: "result.txt", content: "must-not-write" } }, { text: "done" }],
    });
    h.session.setActiveToolsByName([...hostSelection]);
    await h.session.prompt("try write");
    expect(h.errors).toEqual([]);
    expect(h.requests[0]!.tools).toEqual([...hostSelection]);
    expect(await h.disk()).toBeNull();
  }

  // Same boundary when setModel() runs before the first prompt on an unbound default session.
  const hModelFirst = await openMultiModelPolicySession({
    bind: "none",
    settings: { yolo: true, toolModels: { write: ["contract/m2"] } },
    steps: [{ toolCall: "write", args: { path: "result.txt", content: "must-not-write" } }, { text: "done" }],
  });
  hModelFirst.session.setActiveToolsByName(["read"]);
  await hModelFirst.session.setModel(hModelFirst.runtime.getModel("contract", "m2")!);
  await hModelFirst.session.prompt("try write on m2");
  expect(hModelFirst.errors).toEqual([]);
  expect(hModelFirst.requests[0]!.tools).toEqual(["read"]);
  expect(await hModelFirst.disk()).toBeNull();
});
