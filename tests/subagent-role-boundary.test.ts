import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { initTheme, SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import piBaseExtension from "../src/index-impl.js";
import { adaptChild } from "../src/subagent/adapter.js";
import { runSubagent } from "../src/subagent/runner.js";
import { readPersistedAgentType } from "../src/subagent/session-view.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { cleanups, gate, setup } from "./support/offline-session.js";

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
  const implicit = mode === "switch" ? queue.enqueue("INPUT-2", undefined, 2) : undefined;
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
    if (mode === "missing") expect(result.state).toBe("error");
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
