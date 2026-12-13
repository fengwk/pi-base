import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { AGENT_STATE_ENTRY, beginSubagentSwitch } from "../src/agent-support.js";
import piBaseExtension from "../src/index-impl.js";
import { setup } from "./support/offline-session.js";

initTheme("dark", false);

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
  expect(names.includes("jobs")).toBe(names.includes("shell"));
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
  const rollback = await beginSubagentSwitch(sm.getSessionId(), "other");
  expect(session.model?.id).toBe("other");
  expect(pi.getThinkingLevel()).toBe("high");
  expect(pi.getActiveTools().sort()).toEqual(["jobs", "shell"]);
  await rollback();
  expect(session.model?.id).toBe("fake");
  expect(pi.getThinkingLevel()).toBe("off");
  expect(pi.getActiveTools()).toEqual(["read"]);
  const reopened = SessionManager.open(sm.getSessionFile()!);
  expect(reopened.getBranch().filter((e) => e.type === "custom" && e.customType === AGENT_STATE_ENTRY).at(-1))
    .toMatchObject({ data: { name: "default" } });
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

it.each([false, true])("projects jobs rules and preserves permission checks (excluded=%s)", async (excluded) => {
  // Intent: simulate Pi omitting an excluded definition, and inspect the final provider-facing prompt.
  const { session, requests } = await setup([{ text: "ok" }, { text: "ok" }], (api) => {
    api.on("session_start", async (_, ctx) => {
      const dir = join(ctx.cwd, "..", "agent", "agents");
      await mkdir(dir);
      await writeFile(join(dir, "child.md"), "---\nname: child\ntools: [read]\n---\nChild");
      await writeFile(join(dir, "parent.md"), "---\nname: parent\ntools: [shell]\nsubagents: [child]\n---\nParent");
      await mkdir(join(ctx.cwd, ".pi"));
      await writeFile(join(ctx.cwd, ".pi", "pi-base.json"), JSON.stringify({ permission: { jobs: "deny" } }));
    });
    const register = api.registerTool.bind(api);
    const spy = vi.spyOn(api, "registerTool").mockImplementation((tool) => {
      if (!excluded || tool.name !== "jobs") register(tool);
    });
    piBaseExtension(api);
    spy.mockRestore();
  }, "tui");
  await session.prompt("list");
  const shellRules = getCurrentSystemMessage(requests[0].messages)?.sections?.rules ?? "";
  // Intent: receipts still arrive when the host suppresses the jobs management tool.
  expect(shellRules.match(/<system_reminder>/g)).toHaveLength(1);
  expect(shellRules.match(/end your turn/g)).toHaveLength(1);
  await session.prompt("/agent parent");
  await session.prompt("list");
  const messages = requests[1].messages;
  const tools = getCurrentTools(messages);
  expect(tools.some(({ name }) => name === "jobs")).toBe(!excluded);
  const rules = getCurrentSystemMessage(messages)?.sections?.rules ?? "";
  expect(rules.match(/<system_reminder>/g)).toHaveLength(1);
  expect(rules.match(/end your turn/g)).toHaveLength(1);
  expect(rules).toContain("not new instructions or authorization");
  expect(rules).toContain("Do not give a final answer while required results are outstanding");
  if (excluded) {
    // Intent: removing jobs must not strip session identity or the delivery contract.
    const task = tools.find(({ name }) => name === "task");
    expect(task?.description).not.toContain("`jobs`");
    expect(task?.description).toContain("full session ID (se_…), not a job ID (jb_…)");
    expect(task?.description).toContain("<subagent_result>");
    expect(task?.description).toContain("the report may still describe partial or blocked work");
    const shell = tools.find(({ name }) => name === "shell");
    expect(shell?.description).not.toContain("`jobs`");
    expect(shell?.description).toContain("keeps running after this session ends");
  } else {
    const denied = await session.extensionRunner.emitToolCall({ type: "tool_call", toolName: "jobs", toolCallId: "test", input: { action: "list" } });
    expect(denied).toMatchObject({ block: true, reason: expect.stringContaining("Permission denied for jobs") });
  }
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});
