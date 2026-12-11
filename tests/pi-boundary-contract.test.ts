import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, VERSION,
  type AgentSession, type ContextEvent, type CustomMessageEntryDraft, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream, getSystemMessageText, type AssistantMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import manifest from "../package.json";
import { finishJob, startJob, stopJobs } from "../src/jobs/control.js";
import { addHoldVeto, addInputSource, detachSession, hasPendingJobWake, sendToSession, wakeSession } from "../src/jobs/delivery.js";
import { newJobId } from "../src/jobs/ids.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { jobTable, type ShellJob, type StopReason } from "../src/jobs/registry.js";

// Pins the Pi host behaviors that docs/background-jobs-design.zh-CN.md builds on. Each test names
// the design section that depends on it: if one fails after a Pi upgrade, revisit that section
// before upgrading. A local provider keeps every run offline and deterministic.

type Step =
  | { text: string }
  | { toolCall: string }
  /** Never answers until the request is aborted. */
  | { block: true };

interface Harness {
  session: AgentSession;
  pi: ExtensionAPI;
  requests: TranscriptContext[];
}

let root: string | undefined;
let active: AgentSession | undefined;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    if (active) {
      try {
        await active.abort();
      } finally {
        active.dispose();
      }
    }
  } finally {
    active = undefined;
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

const USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function setup(
  steps: Step[], probe: (pi: ExtensionAPI) => void = () => undefined, mode?: ExtensionContext["mode"],
): Promise<Harness> {
  expect(VERSION).toBe(manifest.devDependencies["@earendil-works/pi-coding-agent"]);
  root = await mkdtemp(join(tmpdir(), "pi-boundary-contract-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd);
  await mkdir(agentDir);

  const requests: TranscriptContext[] = [];
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true, allowModelNetwork: false,
  });
  runtime.registerProvider("contract", {
    api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://invalid.local",
    models: [{
      id: "fake", name: "Fake", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000, maxTokens: 1000,
    }],
    streamSimple(model, context, options) {
      requests.push(structuredClone(context));
      // Running past the script is a test bug: end with an error instead of looping.
      const step: Step = steps[requests.length - 1] ?? { text: "SCRIPT EXHAUSTED" };
      const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE };
      const stream = createAssistantMessageEventStream();
      if ("block" in step) {
        const partial: AssistantMessage = { ...base, content: [], stopReason: "stop", timestamp: Date.now() };
        stream.push({ type: "start", partial });
        const abort = () => {
          const error: AssistantMessage = { ...partial, stopReason: "aborted", errorMessage: "aborted" };
          stream.push({ type: "error", reason: "aborted", error });
        };
        if (options?.signal?.aborted) abort();
        else options?.signal?.addEventListener("abort", abort, { once: true });
        return stream;
      }
      const message: AssistantMessage = "toolCall" in step
        ? {
          ...base, stopReason: "toolUse", timestamp: Date.now(),
          content: [{ type: "toolCall", id: `call-${requests.length}`, name: step.toolCall, arguments: {} }],
        }
        : { ...base, stopReason: "stop", timestamp: Date.now(), content: [{ type: "text", text: step.text }] };
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
      return stream;
    },
  });

  let api: ExtensionAPI | undefined;
  const settingsManager = SettingsManager.create(cwd, agentDir);
  settingsManager.setProjectTrusted(false);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    extensionFactories: [{
      name: "probe",
      factory: (pi) => {
        api = pi;
        pi.registerTool({
          name: "noop", label: "noop", description: "Does nothing.", parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: "text", text: "noop ok" }], details: {} }),
        });
        probe(pi);
      },
    }],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);

  const created = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    model: runtime.getModel("contract", "fake")!, sessionManager: SessionManager.inMemory(cwd),
  });
  active = created.session;
  // Applied after loading: a settings reload rebuilds the merged settings and drops earlier overrides.
  // keepRecentTokens 1 lets manual compaction summarize even this tiny transcript.
  settingsManager.applyOverrides({
    retry: { enabled: false },
    compaction: { enabled: false, keepRecentTokens: 1 },
  });
  const errors: unknown[] = [];
  active.extensionRunner.onError((error) => errors.push(error));
  await active.bindExtensions({ mode });
  afterEachErrors = errors;
  return { session: active, pi: api!, requests };
}

let afterEachErrors: unknown[] = [];
afterEach(() => {
  // Extension handler failures surface through onError instead of failing the run.
  expect(afterEachErrors).toEqual([]);
  afterEachErrors = [];
});

function draft(customType: string, text: string, details?: unknown): CustomMessageEntryDraft {
  return { type: "custom_message", customType, content: text, display: true, details };
}

function lastMessages(request: TranscriptContext, count: number): Array<{ role: string; text: string }> {
  return request.messages.slice(-count).map((message) => ({ role: message.role, text: JSON.stringify(message) }));
}

function customEntries(session: AgentSession, customType: string): Array<{ details?: unknown }> {
  return session.sessionManager.getBranch()
    .filter((entry) => entry.type === "custom_message" && entry.customType === customType)
    .map((entry) => entry as { details?: unknown });
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe("Pi boundary contract for background jobs", () => {
  it("turn_end entries reach the next request of the same run, after the tool results (§7.1, §5.2)", async () => {
    // Receipts and steers are written at the step boundary. They must be persisted, follow the
    // tool results (never split a tool call from its result), and be visible to the very next request.
    const h = await setup([{ toolCall: "noop" }, { text: "done" }], (pi) => {
      let sent = false;
      pi.on("turn_end", () => {
        if (sent) return undefined;
        sent = true;
        return { entries: [draft("probe-receipt", "RECEIPT-1")], continue: true };
      });
    });

    await h.session.prompt("go");

    expect(h.requests).toHaveLength(2);
    const [beforeLast, last] = lastMessages(h.requests[1], 2);
    expect(beforeLast.role).toBe("toolResult");
    expect(last.role).toBe("user");
    expect(last.text).toContain("RECEIPT-1");
    const branchTypes = h.session.sessionManager.getBranch().map((entry) =>
      entry.type === "message" ? entry.message.role : entry.type);
    expect(branchTypes.indexOf("custom_message")).toBeGreaterThan(branchTypes.indexOf("toolResult"));
  });

  it("continue: true on a final turn without tool calls requests exactly one more response (§7.1)", async () => {
    // A receipt that arrives during the last step must still be handled in the same run.
    const h = await setup([{ text: "first" }, { text: "second" }], (pi) => {
      let sent = false;
      pi.on("turn_end", () => {
        if (sent) return undefined;
        sent = true;
        return { entries: [draft("probe-receipt", "LATE-RECEIPT")], continue: true };
      });
    });

    await h.session.prompt("go");

    expect(h.requests).toHaveLength(2);
    expect(lastMessages(h.requests[1], 1)[0].text).toContain("LATE-RECEIPT");
  });

  it("agent_before_settle can hold a run open, then append entries and continue; ctx.signal is undefined there (§6, §7.2)", async () => {
    // Subagents and print/json sessions wait for their jobs here instead of ending the run.
    const release = gate();
    let calls = 0;
    let signalInHandler: AbortSignal | undefined | "not called" = "not called";
    const h = await setup([{ text: "waiting" }, { text: "processed" }], (pi) => {
      pi.on("agent_before_settle", async (_event, ctx) => {
        calls += 1;
        if (calls > 1) return undefined;
        signalInHandler = ctx.signal;
        await release.wait;
        return { entries: [draft("probe-receipt", "BG-RESULT")], continue: true };
      });
    });

    const run = h.session.prompt("go");
    await expect.poll(() => calls).toBe(1);
    expect(signalInHandler).toBeUndefined();
    expect(h.session.isIdle).toBe(false);
    expect(h.requests).toHaveLength(1);

    release.open();
    await run;

    expect(h.requests).toHaveLength(2);
    expect(lastMessages(h.requests[1], 1)[0].text).toContain("BG-RESULT");
  });

  it("session.abort() cannot interrupt a held agent_before_settle; entries still commit and the run ends (§7.4)", async () => {
    // This is why RPC must not hold the run, and why jobs are stopped before a session is aborted.
    const release = gate();
    let calls = 0;
    const h = await setup([{ text: "waiting" }, { text: "must not be requested" }], (pi) => {
      pi.on("agent_before_settle", async () => {
        calls += 1;
        if (calls > 1) return undefined;
        await release.wait;
        return { entries: [draft("probe-receipt", "STOPPED-RECEIPT")], continue: true };
      });
    });

    const run = h.session.prompt("go");
    await expect.poll(() => calls).toBe(1);
    let aborted = false;
    const abort = h.session.abort().then(() => { aborted = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(aborted).toBe(false);

    release.open();
    await abort;
    await run;

    expect(h.requests).toHaveLength(1);
    expect(customEntries(h.session, "probe-receipt")).toHaveLength(1);
  });

  it("wrapping session.agent.finishTurn ends the run after the current step; the next prompt starts a run with a new system prompt (§5.2 type switch)", async () => {
    // A steer that switches the subagent type ends the run at the step boundary, then starts a new
    // run so before_agent_start can apply the new role prompt.
    let settles = 0;
    let starts = 0;
    const h = await setup([{ toolCall: "noop" }, { text: "after switch" }], (pi) => {
      pi.on("agent_before_settle", () => { settles += 1; });
      pi.on("before_agent_start", () => {
        starts += 1;
        return starts === 2 ? { systemPrompt: "SWITCHED ROLE PROMPT" } : undefined;
      });
    });
    const installed = h.session.agent.finishTurn;
    let endAfterThisStep = true;
    h.session.agent.finishTurn = async (turn, signal) => {
      const decision = (await installed?.(turn, signal)) ?? undefined;
      if (!endAfterThisStep) return decision;
      endAfterThisStep = false;
      return { action: "end" };
    };

    await h.session.prompt("go");

    expect(h.requests).toHaveLength(1);
    expect(h.session.messages.at(-1)?.role).toBe("toolResult");
    expect(settles).toBe(1);

    await h.session.prompt("New input from the delegating agent: switch");

    expect(h.requests).toHaveLength(2);
    const [toolResult, steer] = lastMessages(h.requests[1], 2);
    expect(toolResult.role).toBe("toolResult");
    expect(steer.text).toContain("New input from the delegating agent: switch");
    const system = h.requests[1].messages.filter((message) => message.role === "system").map(getSystemMessageText).join("\n");
    expect(system).toContain("SWITCHED ROLE PROMPT");
  });

  it("pi.sendMessage starts a run while idle with triggerTurn, and only appends without it (§7.1)", async () => {
    // TUI/RPC main sessions are woken by a receipt; receipts that must not wake are only appended.
    const h = await setup([{ text: "first" }, { text: "woken" }]);
    await h.session.prompt("go");

    h.pi.sendMessage({ customType: "probe-receipt", content: "WAKE", display: true }, { triggerTurn: true });
    await expect.poll(() => h.requests.length).toBe(2);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(lastMessages(h.requests[1], 1)[0].text).toContain("WAKE");

    h.pi.sendMessage({ customType: "probe-quiet", content: "QUIET", display: true }, { triggerTurn: false });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.requests).toHaveLength(2);
    expect(customEntries(h.session, "probe-quiet")).toHaveLength(1);
  });

  it("a before_agent_start message is persisted and follows the starting user message (§9.2)", async () => {
    // Lost-job reminders are injected this way and act as end records afterwards.
    let starts = 0;
    const h = await setup([{ text: "ok" }], (pi) => {
      pi.on("before_agent_start", () => {
        starts += 1;
        if (starts > 1) return undefined;
        return {
          message: { customType: "probe-reminder", content: "REMINDER", display: true, details: { endedJobIds: ["jb_x"] } },
        };
      });
    });

    await h.session.prompt("go");

    const [user, reminder] = lastMessages(h.requests[0], 2);
    expect(user.text).toContain("go");
    expect(reminder.text).toContain("REMINDER");
    expect(customEntries(h.session, "probe-reminder")).toEqual([
      expect.objectContaining({ details: { endedJobIds: ["jb_x"] } }),
    ]);
  });

  it("a session_shutdown handler can still append to the outgoing session (§8.2)", async () => {
    // Session-closed receipts are written into the old session during session_shutdown.
    const h = await setup([], (pi) => {
      pi.on("session_shutdown", () => {
        pi.sendMessage({ customType: "probe-closed", content: "CLOSED", display: true }, { triggerTurn: false });
      });
    });

    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });

    expect(customEntries(h.session, "probe-closed")).toHaveLength(1);
  });

  it("aborting a running turn reports aborted: true in agent_settled (§8.3 Esc)", async () => {
    // A user abort of the main agent's run is detected from this event.
    const settled: boolean[] = [];
    const h = await setup([{ block: true }], (pi) => {
      pi.on("agent_settled", (event) => { settled.push(event.aborted); });
    });

    const run = h.session.prompt("go");
    await expect.poll(() => h.requests.length).toBe(1);
    await h.session.abort();
    await run;

    expect(settled).toEqual([true]);
  });

  it("a nested executeTool call gets the id `<calling id>/<n>` (§5.1, §5.2 nested calls)", async () => {
    // Background shell jobs are rejected and task runs synchronously inside nested calls.
    let innerId: string | undefined;
    let outerId: string | undefined;
    const h = await setup([{ toolCall: "outer" }, { text: "done" }], (pi) => {
      pi.registerTool({
        name: "inner", label: "inner", description: "Records its call id.", parameters: Type.Object({}),
        execute: async (toolCallId) => {
          innerId = toolCallId;
          return { content: [{ type: "text", text: "inner ok" }], details: {} };
        },
      });
      pi.registerTool({
        name: "outer", label: "outer", description: "Calls inner.", parameters: Type.Object({}),
        execute: async (toolCallId, _params, _signal, _onUpdate, ctx) => {
          outerId = toolCallId;
          await ctx.executeTool("inner", {});
          return { content: [{ type: "text", text: "outer ok" }], details: {} };
        },
      });
    });

    await h.session.prompt("go");

    expect(outerId).toBeDefined();
    expect(innerId).toBe(`${outerId}/1`);
    expect(h.requests).toHaveLength(2);
  });

  it("a context handler can place a message right after the compaction summary (§9.3)", async () => {
    // The compaction reminder is stored as a custom entry and projected after the summary on every request.
    let snapshot: string | undefined;
    const h = await setup([{ text: "one" }, { text: "two" }, { text: "SUMMARY-TEXT" }, { text: "after" }], (pi) => {
      pi.on("session_compact", () => {
        snapshot = "SNAPSHOT-REMINDER";
        pi.appendEntry("probe-snapshot", { text: snapshot });
      });
      pi.on("context", (event: ContextEvent) => {
        const index = event.messages.findIndex((message) => message.role === "compactionSummary");
        if (index < 0 || !snapshot) return undefined;
        const reminder: ContextEvent["messages"][number] = {
          role: "custom", customType: "probe-snapshot", content: snapshot, display: false, timestamp: Date.now(),
        };
        const messages = [...event.messages];
        messages.splice(index + 1, 0, reminder);
        return { messages };
      });
    });

    await h.session.prompt("first");
    await h.session.prompt("second");
    await h.session.compact();
    await h.session.prompt("third");

    const request = h.requests.at(-1)!;
    const texts = request.messages.map((message) => JSON.stringify(message));
    const summaryIndex = texts.findIndex((text) => text.includes("SUMMARY-TEXT"));
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(texts[summaryIndex + 1]).toContain("SNAPSHOT-REMINDER");
  });
});

function registerDeliveryProbe(pi: ExtensionAPI): void {
  registerJobSupport(pi);
  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    cleanups.unshift(() => {
      detachSession(id);
      jobTable.removeForRoot(id);
    });
  });
}

function receipt(sessionId: string, text: string, wake = true): void {
  sendToSession(sessionId, { text, customType: JOB_RESULT_MESSAGE, endedJobIds: [] }, { wake });
}

function jobTool(pi: ExtensionAPI, run: (job: ShellJob) => void | Promise<void> = () => {}) {
  let job: ShellJob | undefined;
  const stopReasons: StopReason[] = [];
  pi.registerTool({
    name: "start_test_job", label: "Start job", description: "Records a test job.", parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const id = newJobId();
      const sessionId = ctx.sessionManager.getSessionId();
      job = { id, kind: "shell", state: "running", ownerSessionId: sessionId, rootSessionId: sessionId,
        startedAt: 0, summary: "test job", command: "test", workdir: ctx.cwd, pid: 1, outputPath: "", deadlineAt: 0 };
      startJob(job, { stop: async (reason) => { stopReasons.push(reason); return "STOPPED TEST JOB"; } });
      const current = job;
      cleanups.unshift(async () => { await stopJobs([id], "model"); });
      await run(current);
      return { content: [{ type: "text", text: "Job registered" }], details: { job: { id, kind: "shell", summary: job.summary } } };
    },
  });
  return { get job() { return job!; }, stopReasons };
}

const jobSteps: Step[] = [{ toolCall: "start_test_job" }, { text: "First answer" }, { text: "Handled receipt" }];

function sessionId(h: Harness): string {
  return h.session.sessionManager.getSessionId();
}

describe("background job delivery with a real Pi session", () => {
  it("queues a receipt during tool execution and persists it after the tool result", async () => {
    // Intent: even a job that finishes before its start tool returns is delivered at turn_end, after its start record.
    const entered = gate();
    const release = gate();
    cleanups.push(release.open);
    let tool!: ReturnType<typeof jobTool>;
    const h = await setup(jobSteps.slice(0, 2), (pi) => {
      registerDeliveryProbe(pi);
      tool = jobTool(pi, async () => { entered.open(); await release.wait; });
    });
    const run = h.session.prompt("go");
    await entered.wait;
    expect(finishJob(tool.job.id, "completed", "FINISHED DURING TOOL")).toBe(true);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(0);
    release.open();
    await run;
    const [result, input] = lastMessages(h.requests[1]!, 2);
    expect(result?.role).toBe("toolResult");
    expect(input?.text).toContain("FINISHED DURING TOOL");
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ endedJobIds: [tool.job.id] }) }),
    ]);
  });

  it("wakes an idle TUI session only for a wake receipt", async () => {
    // Intent: idle delivery distinguishes append from wake and drops receipts for missing starts or detached sessions.
    const h = await setup([{ text: "first" }, { text: "woken" }], registerDeliveryProbe, "tui");
    await h.session.prompt("go");
    sendToSession(sessionId(h), {
      text: "INVALID START", customType: JOB_RESULT_MESSAGE, endedJobIds: [newJobId()],
    }, { wake: true });
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(0);
    expect(h.session.isIdle).toBe(true);
    receipt(sessionId(h), "IDLE QUIET", false);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(1);
    expect(h.session.isIdle).toBe(true);
    receipt(sessionId(h), "IDLE WAKE");
    await expect.poll(() => h.requests.length).toBe(2);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(lastMessages(h.requests[1]!, 2).map(({ text }) => text)).toEqual([
      expect.stringContaining("IDLE QUIET"), expect.stringContaining("IDLE WAKE"),
    ]);
    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    receipt(sessionId(h), "SHUT DOWN", false);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(2);
  });

  it("holds print settlement until a natural receipt and co-delivers input drafts", async () => {
    // Intent: waiting is visible, and a wake drains both receipt and input-source drafts into the same run.
    let tool!: ReturnType<typeof jobTool>;
    let source: CustomMessageEntryDraft[] = [];
    const h = await setup(jobSteps, (pi) => { registerDeliveryProbe(pi); tool = jobTool(pi); });
    const id = sessionId(h);
    cleanups.push(addInputSource((owner) => owner === id ? source.splice(0) : []));
    const run = h.session.prompt("go");
    await expect.poll(() => jobTable.isWaiting(id)).toBe(true);
    expect(h.session.isIdle).toBe(false);
    expect(h.requests).toHaveLength(2);
    source.push(draft("probe-source", "HOLD INPUT SOURCE"));
    expect(finishJob(tool.job.id, "completed", "HOLD RECEIPT")).toBe(true);
    await run;
    expect(h.requests).toHaveLength(3);
    expect(lastMessages(h.requests[2]!, 2).map(({ text }) => text)).toEqual([
      expect.stringContaining("HOLD RECEIPT"), expect.stringContaining("HOLD INPUT SOURCE"),
    ]);
    expect(customEntries(h.session, "probe-source")).toHaveLength(1);
    expect(jobTable.isWaiting(id)).toBe(false);
  });

  it("re-evaluates a waiting session on wakeSession and releases without a request when vetoed", async () => {
    // Intent: a pending type switch does not consume input or launch an extra request in the old run.
    const h = await setup(jobSteps, (pi) => { registerDeliveryProbe(pi); jobTool(pi); });
    const id = sessionId(h);
    let veto = false;
    cleanups.push(addHoldVeto((session) => session === id && veto));
    const run = h.session.prompt("go");
    await expect.poll(() => jobTable.isWaiting(id)).toBe(true);
    veto = true;
    wakeSession(id);
    await run;
    expect(jobTable.isWaiting(id)).toBe(false);
    expect(h.requests).toHaveLength(2);
  });

  it("releases a stopping subagent's hold and writes its child receipt without another request", async () => {
    // Intent: an owner stop avoids the Pi abort deadlock and leaves a persisted child receipt for resume.
    const h = await setup(jobSteps, (pi) => { registerDeliveryProbe(pi); jobTool(pi); });
    const id = sessionId(h);
    const parent = newJobId();
    startJob({ id: parent, sessionId: id, kind: "subagent", state: "running", ownerSessionId: "parent",
      rootSessionId: id, startedAt: 0, summary: "test agent", agentType: "probe", turns: 0, toolCount: 0 },
    { stop: async () => {
      await h.session.abort();
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({ details: expect.objectContaining({ reason: "owner_stopped" }) }),
      ]);
      return "agent stopped";
    } });
    cleanups.unshift(async () => { if (jobTable.get(parent)?.state === "running") finishJob(parent, "failed", "cleanup"); });
    const run = h.session.prompt("go");
    await expect.poll(() => jobTable.isWaiting(id)).toBe(true);
    await stopJobs([parent], "user", "jobs_panel");
    await run;
    expect(h.requests).toHaveLength(2);
    expect(jobTable.isWaiting(id)).toBe(false);
  });

  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    it(`stops all trees on ${signal} only while a finite session holds`, async () => {
      // Intent: process-wide shutdown covers nonholding owners, and never changes SIGINT behavior.
      const modes = { SIGTERM: process.listenerCount("SIGTERM"), SIGHUP: process.listenerCount("SIGHUP"),
        SIGINT: process.listenerCount("SIGINT") };
      let tool!: ReturnType<typeof jobTool>;
      const h = await setup(jobSteps, (pi) => { registerDeliveryProbe(pi); tool = jobTool(pi); }, "json");
      const outsider = newJobId();
      const outsiderReasons: StopReason[] = [];
      startJob({ id: outsider, kind: "shell", state: "running", ownerSessionId: "other session", rootSessionId: outsider,
        startedAt: 0, summary: "other job", command: "test", workdir: "", pid: 1, outputPath: "", deadlineAt: 0 },
      { stop: async (reason) => { outsiderReasons.push(reason); return "STOPPED OUTSIDER"; } });
      cleanups.push(async () => { await stopJobs([outsider], "model"); jobTable.removeForRoot(outsider); });
      const run = h.session.prompt("go");
      await expect.poll(() => jobTable.isWaiting(sessionId(h))).toBe(true);
      expect(process.listenerCount("SIGTERM")).toBe(modes.SIGTERM + 1);
      expect(process.listenerCount("SIGHUP")).toBe(modes.SIGHUP + 1);
      expect(process.listenerCount("SIGINT")).toBe(modes.SIGINT);
      expect(process.emit(signal)).toBe(true);
      await run;
      expect(tool.stopReasons).toEqual(["session_closed"]);
      expect(outsiderReasons).toEqual(["session_closed"]);
      expect(h.requests).toHaveLength(2);
      expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
        expect.objectContaining({ details: expect.objectContaining({ reason: "session_closed", cause: "quit" }) }),
      ]);
      for (const [name, count] of Object.entries(modes)) expect(process.listenerCount(name)).toBe(count);
    });
  }

  it("merges turn and late-settlement inputs with any existing boundary entries", async () => {
    // Intent: a source and receipts arriving after the turn boundary do not replace other handlers' entries or get lost.
    let before = 0;
    let id = "";
    const wakePendingAtSettle: boolean[] = [];
    const source = [draft("probe-source", "TURN INPUT SOURCE")];
    cleanups.push(addInputSource((owner) => owner === id ? source.splice(0) : []));
    const h = await setup([{ text: "first" }, { text: "turn input processed" }, { text: "before processed" }, { text: "settled processed" }], (pi) => {
      pi.on("session_start", (_event, ctx) => { id = ctx.sessionManager.getSessionId(); });
      pi.on("turn_end", (event) => event.turnIndex === 0 && source.length
        ? { entries: [...event.entries, draft("probe-earlier", "EARLIER TURN ENTRY")], continue: true } : undefined);
      pi.on("agent_before_settle", (_event, ctx) => { if (++before === 1) receipt(ctx.sessionManager.getSessionId(), "BEFORE SETTLE"); });
      // Queue after the core's before-settle check, but before Pi changes to idle.
      registerDeliveryProbe(pi);
      pi.on("agent_before_settle", () => { if (before === 2) receipt(id, "AT SETTLED"); });
      pi.on("agent_settled", () => { wakePendingAtSettle.push(hasPendingJobWake(id)); });
    }, "print");
    await h.session.prompt("go");
    expect(h.requests).toHaveLength(4);
    expect(lastMessages(h.requests[1]!, 2).map(({ text }) => text)).toEqual([
      expect.stringContaining("EARLIER TURN ENTRY"), expect.stringContaining("TURN INPUT SOURCE"),
    ]);
    expect(lastMessages(h.requests[2]!, 1)[0]?.text).toContain("BEFORE SETTLE");
    expect(lastMessages(h.requests[3]!, 1)[0]?.text).toContain("AT SETTLED");
    expect(wakePendingAtSettle).toEqual([true, false]);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(2);
  });
});
