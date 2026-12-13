import { expect, it } from "vitest";
import { initTheme, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import piBaseExtension from "../index.js";
import { stopJobs } from "../src/jobs/control.js";
import { registerPermissionGuard } from "../src/permission.js";
import { clearSubagentPermissionHost } from "../src/subagent/permission-host.js";
import { runSubagent } from "../src/subagent/runner.js";
import { cleanups, gate, setup } from "./support/offline-session.js";

initTheme("dark", false);

function askForNoop(pi: ExtensionAPI, rootSessionId?: string) {
  const requested = gate();
  let signal: AbortSignal | undefined;
  pi.on("tool_call", (_event, ctx) => { signal = ctx.signal; });
  registerPermissionGuard(pi, {
    loadSettings: () => ({
      globalPath: "", projectPath: "",
      settings: { permission: { noop: [{ pattern: "*", action: "ask" }] } },
    }),
    resolveSubagentInfo: () => {
      // The guard enqueues synchronously before yielding back to the test.
      requested.open();
      return rootSessionId ? { rootSessionId, agentType: "worker", depth: 2 } : undefined;
    },
  });
  return { requested: requested.wait, get signal() { return signal; } };
}

function selector() {
  const shown = gate();
  const dismissed = gate();
  cleanups.push(dismissed.open);
  const prompts: string[] = [];
  let signal: AbortSignal | undefined;
  const uiContext = (ui: ExtensionUIContext): ExtensionUIContext => ({
    ...ui,
    async select(title, _items, options) {
      prompts.push(title);
      if (prompts.length > 1) return "Yes";
      signal = options?.signal;
      signal?.addEventListener("abort", dismissed.open, { once: true });
      shown.open();
      await dismissed.wait;
      return undefined;
    },
  });
  return { uiContext, prompts, shown: shown.wait, get signal() { return signal; } };
}

it("dismisses a local SDK tool_call selector on session abort", async () => {
  // Intent: Pi supplies the active turn signal on the context, not the tool_call event.
  const ui = selector();
  let ask!: ReturnType<typeof askForNoop>;
  const { session } = await setup([{ toolCall: "noop" }], (pi) => { ask = askForNoop(pi); }, "tui", ui);
  const run = session.prompt("ask");
  await ui.shown;
  expect(ask.signal).toBeDefined();
  expect(ui.signal).toBe(ask.signal);
  await session.abort();
  await run;
  expect(ui.signal?.aborted).toBe(true);
});

it("stops queued and visible child asks independently and reuses the root selector", async () => {
  // Intent: a queued job must finish cancellation while the first selector is still unanswered.
  const ui = selector();
  const root = await setup([{ block: true }], piBaseExtension, "tui", ui);
  const parent = root.session.prompt("independent work");
  await expect.poll(() => root.requests.length).toBe(1);
  const ctx = root.session.extensionRunner.createContext();
  const rootId = ctx.sessionManager.getSessionId();
  cleanups.push(() => clearSubagentPermissionHost(rootId));

  async function startChild() {
    let ask!: ReturnType<typeof askForNoop>;
    const { session } = await setup([{ toolCall: "noop" }, { text: "done" }], (pi) => {
      ask = askForNoop(pi, rootId);
    });
    let id!: string;
    const run = runSubagent(ctx, {
      agentType: "worker", childDepth: 2, prompt: "ask", onStarted: (job) => { id = job.id; },
    }, {
      spawn: async () => ({
        sessionId: session.sessionManager.getSessionId(),
        prompt: async (text, entered) => { entered(); await session.prompt(text); },
        abort: () => session.abort(),
        collect: () => ({ toolCount: 1 }),
        dispose: () => {}, // The offline harness owns disposal.
      }),
      resume: async () => { throw new Error("unexpected resume"); },
    });
    await ask.requested;
    expect(ask.signal).toBeDefined();
    return { id, run, signal: ask.signal };
  }

  const visible = await startChild();
  await ui.shown;
  expect(ui.signal).toBe(visible.signal);
  const queued = await startChild();
  // Intent: interrupting the parent must not reject either child's independently owned permission ask.
  await root.session.abort();
  await parent;
  expect(visible.signal?.aborted).toBe(false);
  expect(queued.signal?.aborted).toBe(false);
  await expect(stopJobs([queued.id], "model")).resolves.toEqual([queued.id]);
  await expect(queued.run).resolves.toMatchObject({ state: "cancelled" });
  expect(queued.signal?.aborted).toBe(true);
  expect(ui.signal?.aborted).toBe(false);
  await expect(stopJobs([visible.id], "model")).resolves.toEqual([visible.id]);
  await expect(visible.run).resolves.toMatchObject({ state: "cancelled" });
  expect(ui.signal?.aborted).toBe(true);

  await expect((await startChild()).run).resolves.toMatchObject({ state: "completed" });
  expect(ui.prompts).toHaveLength(2);
});
