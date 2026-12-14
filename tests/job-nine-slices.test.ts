// T13 exercises nine-slice collaboration with the real task tool, runner, and child adapter
// in offline tui and rpc sessions.
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAssistantMessageEventStream, type AssistantMessage, type ToolCall, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { detachSession, hasPendingJobWake, pendingJobOutcomes } from "../src/jobs/delivery.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { readBranchJobRecords, readJobStart } from "../src/jobs/records.js";
import { hasUnfinishedJobs, jobRegistry } from "../src/jobs/registry.js";
import { observePiSessions } from "../src/pi-session.js";
import { adaptChild } from "../src/subagent/adapter.js";
import { type SubagentSessionFactory } from "../src/subagent/runner.js";
import { registerSubagentTaskTool } from "../src/subagent/task-tool.js";
import { gate } from "./support/offline-session.js";

observePiSessions();

type SliceId = "A" | "B" | "C" | "D" | "F" | "G" | "E" | "J" | "I";
const ALL_SLICES: readonly SliceId[] = ["A", "B", "C", "D", "F", "G", "E", "J", "I"];
const DEPS: Record<SliceId, readonly SliceId[]> = {
  A: [],
  B: [],
  C: [],
  D: [],
  F: [],
  G: [],
  E: ["C", "D"],
  J: ["B", "D"],
  I: ["C", "F", "G"],
};

const USAGE = {
  input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const tempRoots: string[] = [];
const activeSessions = new Set<{ dispose(): void; abort(): Promise<void> }>();

afterEach(async () => {
  for (const s of activeSessions) {
    try { await s.abort(); } finally { s.dispose(); }
  }
  activeSessions.clear();
  for (const dir of tempRoots.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface SliceRun {
  release: ReturnType<typeof gate>;
  reworkRelease: ReturnType<typeof gate>;
  outcomeText: string;
}

interface NineSliceScenarioOptions {
  mode: "tui" | "rpc";
  maxConcurrency?: number;
  /** Initial report text per slice (supports blocked/rework scenarios). */
  initialReport?: Partial<Record<SliceId, string>>;
}

async function createNineSliceHarness(opts: NineSliceScenarioOptions) {
  const root = await mkdtemp(join(tmpdir(), "pi-nine-slices-"));
  tempRoots.push(root);
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd);
  await mkdir(agentDir);

  const sliceRuns = new Map<SliceId, SliceRun>();
  const sliceJobIds = new Map<SliceId, string>();
  const sliceSessionIds = new Map<SliceId, string>();
  const dispatched = new Set<SliceId>();
  const accepted = new Set<SliceId>();
  const needsRework = new Set<SliceId>();
  const blockedHandled = new Set<SliceId>();
  const reviewLog: string[] = [];
  const requests: TranscriptContext[] = [];
  const errors: unknown[] = [];

  const getSliceRun = (slice: SliceId): SliceRun => {
    let run = sliceRuns.get(slice);
    if (!run) {
      run = {
        release: gate(),
        reworkRelease: gate(),
        outcomeText: opts.initialReport?.[slice] ?? `SLICE_${slice}_COMPLETED_OK`,
      };
      sliceRuns.set(slice, run);
    }
    return run;
  };
  for (const s of ALL_SLICES) getSliceRun(s);

  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true, allowModelNetwork: false,
  });

  // Real offline subagent factory creating genuine AgentSession + adaptChild per slice!
  const createChildFactory = (): SubagentSessionFactory => {
    const childSessions = new Map<string, {
      session: Awaited<ReturnType<typeof createAgentSession>>["session"];
      slice: SliceId;
      agentType: string;
    }>();

    const makeChildSession = async (sm: SessionManager, reportText: () => string, waitGate: () => Promise<void>) => {
      const childSettings = SettingsManager.create(cwd, agentDir);
      childSettings.setProjectTrusted(false);
      childSettings.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });
      const childLoader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager: childSettings, noContextFiles: true, noSkills: true, noPromptTemplates: true,
        extensionFactories: [{ name: "child-jobs", factory: (pi) => registerJobSupport(pi) }],
      });
      await childLoader.reload();

      const childRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"), modelsPath: null,
        modelsStorePath: join(agentDir, "models-store.json"),
        refreshOnCreate: true, allowModelNetwork: false,
      });
      childRuntime.registerProvider("child-local", {
        api: "openai-completions", apiKey: "offline", baseUrl: "http://invalid.local",
        models: [{ id: "m1", name: "Child", reasoning: false, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
        streamSimple(model, _context, options) {
          const stream = createAssistantMessageEventStream();
          const msg: AssistantMessage = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id,
            usage: USAGE, stopReason: "stop", timestamp: Date.now(),
            content: [{ type: "text", text: reportText() }],
          };
          stream.push({ type: "start", partial: msg });
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            stream.push({ type: "done", reason: "stop", message: msg });
          };
          const abort = () => {
            if (settled) return;
            settled = true;
            stream.push({
              type: "error",
              reason: "aborted",
              error: { ...msg, content: [], stopReason: "aborted", errorMessage: "aborted" },
            });
          };
          if (options?.signal?.aborted) abort();
          else {
            options?.signal?.addEventListener("abort", abort, { once: true });
            void waitGate().then(() => {
              options?.signal?.removeEventListener("abort", abort);
              finish();
            });
          }
          return stream;
        },
      });
      const created = await createAgentSession({
        cwd, agentDir, settingsManager: childSettings, resourceLoader: childLoader,
        modelRuntime: childRuntime, model: childRuntime.getModel("child-local", "m1")!,
        sessionManager: sm,
      });
      await created.session.bindExtensions({});
      return created.session;
    };

    return {
      async spawn({ agentType }) {
        // Identify slice from the prompt when prompt() runs; capture via hook.
        let sliceTag: SliceId = "A";
        const sm = SessionManager.create(cwd, join(root, "child-sessions"));
        const sessionId = sm.getSessionId();
        let activeGate = () => getSliceRun(sliceTag).release.wait;
        let activeText = () => getSliceRun(sliceTag).outcomeText;
        const session = await makeChildSession(sm, () => activeText(), () => activeGate());
        const adapted = adaptChild(session, cwd, agentType, async () => {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          session.dispose();
        });
        const origPrompt = adapted.prompt.bind(adapted);
        adapted.prompt = async (text, onEntered, canEnter) => {
          const match = text.match(/SLICE:([A-Z])/);
          if (match) sliceTag = match[1] as SliceId;
          const run = getSliceRun(sliceTag);
          activeGate = () => run.release.wait;
          activeText = () => run.outcomeText;
          childSessions.set(sessionId, { session, slice: sliceTag, agentType });
          sliceSessionIds.set(sliceTag, sessionId);
          return origPrompt(text, onEntered, canEnter);
        };
        return adapted;
      },
      async resume({ sessionId, agentType }) {
        const prev = childSessions.get(sessionId);
        if (!prev) throw new Error(`Unknown child session ${sessionId}`);
        const slice = prev.slice;
        const sm = SessionManager.open(prev.session.sessionFile!);
        const run = getSliceRun(slice);
        const session = await makeChildSession(
          sm,
          () => `SLICE_${slice}_REWORK_OK`,
          () => run.reworkRelease.wait,
        );
        return adaptChild(session, cwd, agentType ?? prev.agentType, async () => {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          session.dispose();
        });
      },
    };
  };

  // Coordinator policy driven deterministically by current context messages + live job records!
  let callCounter = 0;

  const decideNextMessage = (model: Parameters<NonNullable<Parameters<ModelRuntime["registerProvider"]>[1]["streamSimple"]>>[0], context: TranscriptContext): AssistantMessage => {
    const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: USAGE, timestamp: Date.now() };
    const textAll = JSON.stringify(context.messages);

    // Track newly dispatched IDs from toolResult(task) entries and detect concurrency rejections on the last turn.
    let lastTurnHitConcurrencyLimit = false;
    for (let i = context.messages.length - 1; i >= 0; i--) {
      const msg = context.messages[i]!;
      if (msg.role === "assistant") break;
      if (msg.role === "toolResult" && msg.toolName === "task" && msg.isError && JSON.stringify(msg).toLowerCase().includes("concurren")) {
        lastTurnHitConcurrencyLimit = true;
      }
    }
    for (const msg of context.messages) {
      if (msg.role === "toolResult" && msg.toolName === "task" && !msg.isError) {
        const start = readJobStart((msg as { details?: unknown }).details);
        if (start) {
          const m = start.summary.match(/^Slice ([A-Z])/);
          if (m) {
            const slice = m[1] as SliceId;
            sliceJobIds.set(slice, start.id);
            dispatched.add(slice);
          }
        }
      }
    }

    // Check newly arrived <subagent_result> receipts not yet reviewed.
    const toReview: Array<{ slice: SliceId; kind: "ok" | "blocked" | "rework" }> = [];
    for (const slice of ALL_SLICES) {
      if (accepted.has(slice)) continue;
      if (textAll.includes(`SLICE_${slice}_REWORK_OK`)) {
        toReview.push({ slice, kind: "ok" });
      } else if (textAll.includes(`SLICE_${slice}_COMPLETED_OK`)) {
        toReview.push({ slice, kind: "ok" });
      } else if (textAll.includes(`SLICE_${slice}_BLOCKED`) && !blockedHandled.has(slice)) {
        toReview.push({ slice, kind: "blocked" });
      } else if (textAll.includes(`SLICE_${slice}_NEEDS_REWORK`) && !needsRework.has(slice)) {
        toReview.push({ slice, kind: "rework" });
      }
    }

    // 1. Review any arrived reports first (simulated zero-side-effect review tool).
    if (toReview.length > 0) {
      const calls: ToolCall[] = [];
      for (const item of toReview) {
        if (item.kind === "ok") {
          accepted.add(item.slice);
          calls.push({ type: "toolCall", id: `call-${++callCounter}`, name: "review_accept", arguments: { slice: item.slice, verdict: "accept" } });
        } else if (item.kind === "blocked") {
          blockedHandled.add(item.slice);
          calls.push({ type: "toolCall", id: `call-${++callCounter}`, name: "review_accept", arguments: { slice: item.slice, verdict: "blocked" } });
        } else {
          needsRework.add(item.slice);
          // Resume same subagent session_id for rework!
          calls.push({
            type: "toolCall",
            id: `call-${++callCounter}`,
            name: "task",
            arguments: {
              session_id: `se_${sliceSessionIds.get(item.slice)!}`,
              title: `Slice ${item.slice} rework`,
              prompt: `SLICE:${item.slice} fix gaps`,
            },
          });
        }
      }
      return { ...base, stopReason: "toolUse", content: calls };
    }

    // 2. Dispatch any newly ready slices when concurrency slots allow (after a concurrency rejection, wait for a slot to free first).
    const activeCount = [...sliceJobIds.values()].filter((id) => jobRegistry.get(id)).length;
    const readyToDispatch = ALL_SLICES.filter(
      (s) => !dispatched.has(s) && DEPS[s].every((d) => accepted.has(d)),
    );
    const maxConc = opts.maxConcurrency ?? 10;
    const canTryDispatch = readyToDispatch.length > 0 && !lastTurnHitConcurrencyLimit && (activeCount < maxConc);
    if (canTryDispatch) {
      const calls: ToolCall[] = readyToDispatch.map((slice) => ({
        type: "toolCall",
        id: `call-${++callCounter}`,
        name: "task",
        arguments: {
          subagent_type: "coder",
          title: `Slice ${slice} work`,
          prompt: `SLICE:${slice} implement`,
        },
      }));
      return { ...base, stopReason: "toolUse", content: calls };
    }

    // No independent work is ready. End this Run with a status update;
    // background receipts can wake the coordinator without another user prompt.
    if (activeCount > 0) {
      return {
        ...base,
        stopReason: "stop",
        content: [{ type: "text", text: `Accepted: ${[...accepted].sort().join(",") || "none"}; active: ${activeCount}.` }],
      };
    }

    // All reachable work finished.
    const status = blockedHandled.size > 0
      ? `PARTIAL_HANDOFF accepted=${[...accepted].sort().join(",")} blocked=${[...blockedHandled].sort().join(",")}`
      : `FINAL_HANDOFF accepted=${[...accepted].sort().join(",")}`;
    return { ...base, stopReason: "stop", content: [{ type: "text", text: status }] };
  };

  runtime.registerProvider("coord", {
    api: "openai-completions", apiKey: "offline", baseUrl: "http://invalid.local",
    models: [{ id: "m1", name: "Coord", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context) {
      requests.push(structuredClone(context));
      const stream = createAssistantMessageEventStream();
      const message = decideNextMessage(model, context);
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
      return stream;
    },
  });

  const settingsManager = SettingsManager.create(cwd, agentDir);
  settingsManager.setProjectTrusted(false);
  settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });

  let extPi!: ExtensionAPI;
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    extensionFactories: [{
      name: "nine-slices",
      factory: (pi) => {
        extPi = pi;
        registerJobSupport(pi);
        registerSubagentTaskTool(pi, {
          canDelegate: () => true,
          refreshAgentCatalog: () => undefined,
          getActiveAgentSubagents: () => ["coder"],
          hasAgent: (name) => name === "coder",
          getMaxConcurrency: () => opts.maxConcurrency ?? 10,
          getMaxTotalConcurrency: () => 20,
          getIdleTimeoutMs: () => 60_000,
          getMaxTurns: () => 20,
          factory: createChildFactory(),
        });
        pi.registerTool({
          name: "review_accept",
          label: "review_accept",
          description: "Record review verdict without mutating git.",
          parameters: Type.Object({ slice: Type.String(), verdict: Type.String() }),
          async execute(_id, params) {
            reviewLog.push(`${params.slice}:${params.verdict}`);
            return { content: [{ type: "text", text: `Reviewed ${params.slice}: ${params.verdict}` }], details: {} };
          },
        });
      },
    }],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);

  const sm = SessionManager.create(cwd, join(root, "parent-sessions"));
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    model: runtime.getModel("coord", "m1")!, sessionManager: sm,
  });
  activeSessions.add(session);
  session.extensionRunner.onError((err) => errors.push(err));
  await session.bindExtensions({ mode: opts.mode });

  const owner = session.sessionManager.getSessionId();
  const cleanup = async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    detachSession(owner);
    jobRegistry.removeForRoot(owner);
  };

  return {
    session, pi: extPi, owner, requests, errors, reviewLog,
    accepted, dispatched,
    release: (s: SliceId) => getSliceRun(s).release.open(),
    releaseRework: (s: SliceId) => getSliceRun(s).reworkRelease.open(),
    waitIdle: () => expect.poll(() => session.isIdle && !hasPendingJobWake(owner)).toBe(true),
    cleanup,
    reopenBranch: () => SessionManager.open(session.sessionFile!).getBranch(),
  };
}

describe("T13: nine-slice incremental subagent collaboration", () => {
  // Intent: Each receipt wakes an idle coordinator, which advances only ready dependencies.
  it.each(["tui", "rpc"] as const)(
    "dispatches six in parallel, reviews early reports, and hands off nine slices (%s)",
    async (mode) => {
      const h = await createNineSliceHarness({ mode });
      try {
        await h.session.prompt("execute 9 slices");
        await h.waitIdle();
        expect([...h.dispatched].sort()).toEqual(["A", "B", "C", "D", "F", "G"]);
        expect(h.session.messages.at(-1)).toMatchObject({
          role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Accepted: none; active: 6." }],
        });

        // Release one report at a time, after the preceding Run has ended.
        for (const slice of ["G", "A", "B", "C", "D", "E", "F", "J", "I"] as const) {
          const wakeRequestIndex = h.requests.length;
          h.release(slice);
          await expect.poll(() => h.reviewLog.at(-1)).toBe(`${slice}:accept`);
          await h.waitIdle();
          expect(JSON.stringify(h.requests[wakeRequestIndex]?.messages)).toContain(`SLICE_${slice}_COMPLETED_OK`);
          if (slice === "D") {
            expect(h.dispatched.has("E") && h.dispatched.has("J")).toBe(true);
            expect(h.dispatched.has("I")).toBe(false);
          } else if (slice === "E") {
            expect(h.accepted.has("F")).toBe(false);
          } else if (slice === "F") {
            expect(h.dispatched.has("I")).toBe(true);
          }
        }
        expect(JSON.stringify(h.session.messages.at(-1))).toContain("FINAL_HANDOFF");

        const records = readBranchJobRecords(h.reopenBranch());
        expect(records.starts.size).toBe(9);
        expect(records.ended.size).toBe(9);
        expect(h.errors).toEqual([]);
        expect(hasUnfinishedJobs(h.owner)).toBe(false);
        expect(hasPendingJobWake(h.owner)).toBe(false);
      } finally {
        await h.cleanup();
      }
    },
    30_000,
  );

  // Intent: The user can ask for progress between Runs without redispatching background work.
  it("answers a status question without duplicate dispatch", async () => {
    const hAsk = await createNineSliceHarness({ mode: "tui" });
    try {
      await hAsk.session.prompt("go");
      await hAsk.waitIdle();
      for (const s of ["A", "B", "C", "D", "G"] as const) {
        hAsk.release(s);
        await expect.poll(() => hAsk.reviewLog.at(-1)).toBe(`${s}:accept`);
        await hAsk.waitIdle();
      }
      expect(hAsk.dispatched.has("E") && hAsk.dispatched.has("J")).toBe(true);
      const beforeQuestion = hAsk.requests.length;
      await hAsk.session.prompt("PROGRESS?");
      await hAsk.waitIdle();
      expect(hAsk.requests).toHaveLength(beforeQuestion + 1);
      expect(hAsk.session.messages.at(-1)).toMatchObject({
        role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Accepted: A,B,C,D,G; active: 3." }],
      });
      hAsk.release("F");
      await expect.poll(() => hAsk.dispatched.has("I")).toBe(true);
      await hAsk.waitIdle();
      for (const slice of ["E", "J", "I"] as const) {
        hAsk.release(slice);
        await expect.poll(() => hAsk.reviewLog.at(-1)).toBe(`${slice}:accept`);
        await hAsk.waitIdle();
      }
      expect(JSON.stringify(hAsk.session.messages.at(-1))).toContain("FINAL_HANDOFF");
      expect(readBranchJobRecords(hAsk.reopenBranch()).starts.size).toBe(9);
      expect(hAsk.errors).toEqual([]);
    } finally {
      await hAsk.cleanup();
    }
  }, 30_000);

  // Intent: The real task tool caps parallel dispatch and a receipt frees a slot for independent work.
  it("respects maxConcurrency=4 and fills slots as they open", async () => {
    const hCap = await createNineSliceHarness({ mode: "rpc", maxConcurrency: 4 });
    try {
      await hCap.session.prompt("go");
      await hCap.waitIdle();
      expect(hCap.dispatched.size).toBe(4);
      expect(hCap.requests.at(-1)?.messages.filter((message) =>
        message.role === "toolResult" && message.toolName === "task" && message.isError
        && JSON.stringify(message).includes("concurrency limit reached"),
      )).toHaveLength(2);
      const [first, ...others] = [...hCap.dispatched];
      hCap.release(first!);
      await expect.poll(() => hCap.dispatched.size).toBe(5);
      await hCap.waitIdle();
      for (const slice of others) {
        hCap.release(slice);
        await expect.poll(() => hCap.reviewLog.at(-1)).toBe(`${slice}:accept`);
        await hCap.waitIdle();
      }
      expect(hCap.dispatched.size).toBeGreaterThanOrEqual(6);
      for (const slice of ALL_SLICES) {
        if (hCap.accepted.has(slice)) continue;
        expect(hCap.dispatched.has(slice)).toBe(true);
        hCap.release(slice);
        await expect.poll(() => hCap.reviewLog.at(-1)).toBe(`${slice}:accept`);
        await hCap.waitIdle();
      }
      expect(JSON.stringify(hCap.session.messages.at(-1))).toContain("FINAL_HANDOFF");
      expect(readBranchJobRecords(hCap.reopenBranch()).starts.size).toBe(9);
      expect(hCap.errors).toEqual([]);
    } finally {
      await hCap.cleanup();
    }
  }, 30_000);

  // Intent: Dependency order, not report order, drives dispatch; receipts queued at settle share one wake.
  it("dispatches I before E and J, then merges four receipts into one wake", async () => {
    const hOrder = await createNineSliceHarness({ mode: "tui" });
    const reportBarrier = gate();
    const sameStepTargets: SliceId[] = ["A", "I", "E", "J"];
    let barrierEntered = false;
    // Hold the Run that dispatches J after its text reply, so all four reports
    // queue before the coordinator can start a new Run.
    hOrder.pi.on("agent_before_settle", async () => {
      if (barrierEntered || !hOrder.dispatched.has("J")) return;
      barrierEntered = true;
      await reportBarrier.wait;
    });
    try {
      await hOrder.session.prompt("go");
      await hOrder.waitIdle();
      for (const s of ["C", "F", "G"] as const) {
        hOrder.release(s);
        await expect.poll(() => hOrder.reviewLog.at(-1)).toBe(`${s}:accept`);
        await hOrder.waitIdle();
      }
      expect(hOrder.dispatched.has("I")).toBe(true);
      expect(hOrder.dispatched.has("E")).toBe(false);
      expect(hOrder.dispatched.has("J")).toBe(false);

      hOrder.release("D");
      await expect.poll(() => hOrder.dispatched.has("E")).toBe(true);
      await hOrder.waitIdle();
      expect(hOrder.dispatched.has("J")).toBe(false);

      hOrder.release("B");
      await expect.poll(() => barrierEntered).toBe(true);

      // All dependencies passed before their dependants were dispatched: exactly nine starts, no blocked deps.
      const wakeRequestIndex = hOrder.requests.length;
      expect(hOrder.dispatched.size).toBe(9);
      expect([...hOrder.accepted].sort()).toEqual(["B", "C", "D", "F", "G"]);
      for (const slice of ["E", "J", "I"] as const) {
        expect(DEPS[slice].every((dependency) => hOrder.accepted.has(dependency))).toBe(true);
      }

      // Barrier: all four jobs report before the held settle boundary releases; one wake must carry all reports.
      for (const slice of sameStepTargets) hOrder.release(slice);
      await expect.poll(() => pendingJobOutcomes(hOrder.owner).size).toBe(4);
      reportBarrier.open();
      await expect.poll(() => JSON.stringify(hOrder.session.messages).includes("FINAL_HANDOFF")).toBe(true);
      await hOrder.waitIdle();
      expect(hOrder.requests).toHaveLength(wakeRequestIndex + 2);

      // The single wake request carries all four receipts; the following request has exactly one
      // assistant step containing all four corresponding review calls.
      const wakeRequest = hOrder.requests[wakeRequestIndex];
      expect(wakeRequest).toBeDefined();
      const wakeRequestText = JSON.stringify(wakeRequest!.messages);
      for (const slice of sameStepTargets) {
        expect(wakeRequestText).toContain(`SLICE_${slice}_COMPLETED_OK`);
      }
      const reviewRequest = hOrder.requests[wakeRequestIndex + 1];
      expect(reviewRequest).toBeDefined();
      const reviewAssistant = [...reviewRequest!.messages].reverse().find((message) => message.role === "assistant");
      const reviewCalls = reviewAssistant && Array.isArray(reviewAssistant.content)
        ? reviewAssistant.content.filter((part) => part.type === "toolCall" && part.name === "review_accept")
        : [];
      expect(reviewCalls).toHaveLength(4);
      expect(reviewCalls.map((call) => (call as { arguments?: { slice?: string } }).arguments?.slice).sort())
        .toEqual(["A", "E", "I", "J"]);

      expect([...hOrder.accepted].sort()).toEqual([...ALL_SLICES].sort());
      expect(hOrder.reviewLog).toHaveLength(9);
      expect(readBranchJobRecords(hOrder.reopenBranch()).starts.size).toBe(9);
      expect(hOrder.errors).toEqual([]);
    } finally {
      reportBarrier.open();
      await hOrder.cleanup();
    }
  }, 30_000);

  // Intent: A blocked report keeps its dependants undispatched; rework resumes the same session and role.
  it("keeps I blocked and resumes F for rework", async () => {
    const hBlockedRework = await createNineSliceHarness({
      mode: "tui",
      initialReport: { G: "SLICE_G_BLOCKED", F: "SLICE_F_NEEDS_REWORK" },
    });
    try {
      await hBlockedRework.session.prompt("go");
      await hBlockedRework.waitIdle();
      hBlockedRework.release("G");
      await expect.poll(() => hBlockedRework.reviewLog.includes("G:blocked")).toBe(true);
      await hBlockedRework.waitIdle();
      hBlockedRework.release("F");
      const starts = () => [...readBranchJobRecords(hBlockedRework.reopenBranch()).starts.values()];
      await expect.poll(() => starts().length).toBe(7);
      await hBlockedRework.waitIdle();
      const original = starts().find((start) => start.summary === "Slice F work");
      const resumed = starts().find((start) => start.summary === "Slice F rework");
      expect(original).toMatchObject({ sessionId: expect.any(String), agentType: "coder" });
      expect(resumed).toMatchObject({ sessionId: original!.sessionId, agentType: "coder" });
      expect(resumed!.id).not.toBe(original!.id);
      expect(hBlockedRework.accepted.has("F")).toBe(false);

      hBlockedRework.releaseRework("F");
      await expect.poll(() => hBlockedRework.reviewLog.at(-1)).toBe("F:accept");
      await hBlockedRework.waitIdle();
      for (const s of ["A", "B", "C", "D", "E", "J"] as const) {
        hBlockedRework.release(s);
        await expect.poll(() => hBlockedRework.reviewLog.at(-1)).toBe(`${s}:accept`);
        await hBlockedRework.waitIdle();
      }
      expect(JSON.stringify(hBlockedRework.session.messages.at(-1))).toContain("PARTIAL_HANDOFF");
      const records = readBranchJobRecords(hBlockedRework.reopenBranch());
      expect(records.starts.size).toBe(9); // Eight reachable slices, plus F's rework.
      expect(records.ended.size).toBe(9);
      // I depends on G (blocked) -> I MUST NOT have been dispatched or falsely marked accepted!
      expect(hBlockedRework.dispatched.has("I")).toBe(false);
      expect(hBlockedRework.accepted.has("G")).toBe(false);
      expect(hBlockedRework.accepted.has("F")).toBe(true);
      expect(hBlockedRework.errors).toEqual([]);
    } finally {
      await hBlockedRework.cleanup();
    }
  }, 30_000);
});
