// Intent: T13 — nine-slice parallel subagent collaboration using real task, job_wait, job_list, job_cancel,
// runSubagent, and adaptChild across tui & rpc, verifying incremental review/dispatch, concurrency limits,
// user status interrupts, blocked/rework slices, and persisted JSONL auditability.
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
import { detachSession, hasActiveJobWait, hasPendingJobWake, pendingJobOutcomes } from "../src/jobs/delivery.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { registerJobsTools } from "../src/jobs/jobs-tool.js";
import { JOB_RESULT_MESSAGE, readBranchJobRecords, readJobStart } from "../src/jobs/records.js";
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
  slice: SliceId;
  release: ReturnType<typeof gate>;
  started: ReturnType<typeof gate>;
  outcomeText: string;
}

interface NineSliceScenarioOptions {
  mode: "tui" | "rpc";
  maxConcurrency?: number;
  /** Override wait selection once when only waiting for F (anti-pattern control #3). */
  narrowWaitOnF?: boolean;
  /** Initial report text per slice (supports blocked/rework scenarios). */
  initialReport?: Partial<Record<SliceId, string>>;
  /** Rework report when a slice is resumed via session_id. */
  reworkReport?: Partial<Record<SliceId, string>>;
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
  const reviewBatches: SliceId[][] = [];
  const requests: TranscriptContext[] = [];
  const errors: unknown[] = [];

  const getSliceRun = (slice: SliceId): SliceRun => {
    let run = sliceRuns.get(slice);
    if (!run) {
      run = {
        slice,
        release: gate(),
        started: gate(),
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
      resumes: number;
    }>();

    const makeChildSession = async (sm: SessionManager, reportText: () => string, waitGate: () => Promise<void>) => {
      const childSettings = SettingsManager.create(cwd, agentDir);
      childSettings.setProjectTrusted(false);
      childSettings.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false } });
      const childLoader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager: childSettings, noContextFiles: true, noSkills: true, noPromptTemplates: true,
        extensionFactories: [{ name: "child-jobs", factory: (pi) => { registerJobsTools(pi); registerJobSupport(pi); } }],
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
          childSessions.set(sessionId, { session, slice: sliceTag, resumes: 0 });
          sliceSessionIds.set(sliceTag, sessionId);
          run.started.open();
          return origPrompt(text, onEntered, canEnter);
        };
        return adapted;
      },
      async resume({ sessionId, agentType }) {
        const prev = childSessions.get(sessionId);
        if (!prev) throw new Error(`Unknown child session ${sessionId}`);
        prev.resumes++;
        const slice = prev.slice;
        const sm = SessionManager.open(prev.session.sessionFile!);
        const reworkGate = gate();
        const run = getSliceRun(slice);
        run.release = reworkGate;
        run.started = gate();
        const session = await makeChildSession(
          sm,
          () => opts.reworkReport?.[slice] ?? `SLICE_${slice}_REWORK_OK`,
          () => reworkGate.wait,
        );
        const adapted = adaptChild(session, cwd, agentType ?? "coder", async () => {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          session.dispose();
        });
        const origPrompt = adapted.prompt.bind(adapted);
        adapted.prompt = async (text, onEntered, canEnter) => {
          run.started.open();
          return origPrompt(text, onEntered, canEnter);
        };
        return adapted;
      },
    };
  };

  // Coordinator policy driven deterministically by current context messages + live job records!
  let narrowedOnce = false;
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
      reviewBatches.push(toReview.map(({ slice }) => slice));
      const calls: ToolCall[] = [];
      for (const item of toReview) {
        if (item.kind === "ok") {
          accepted.add(item.slice);
          calls.push({ type: "toolCall", id: `call-${++callCounter}`, name: "review_accept", arguments: { slice: item.slice, verdict: "accept" } });
        } else if (item.kind === "blocked") {
          blockedHandled.add(item.slice);
          calls.push({ type: "toolCall", id: `call-${++callCounter}`, name: "review_accept", arguments: { slice: item.slice, verdict: "blocked" } });
        } else if (item.kind === "rework") {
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
    const activeIds = ALL_SLICES
      .filter((s) => dispatched.has(s) && !accepted.has(s) && !blockedHandled.has(s))
      .map((s) => sliceJobIds.get(s)!)
      .filter((id) => !!id && !!jobRegistry.get(id));
    const readyToDispatch = ALL_SLICES.filter(
      (s) => !dispatched.has(s) && DEPS[s].every((d) => accepted.has(d)),
    );
    const maxConc = opts.maxConcurrency ?? 10;
    const canTryDispatch = readyToDispatch.length > 0 && !lastTurnHitConcurrencyLimit && (activeIds.length < maxConc);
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

    // 3. Determine active outstanding jobs to wait on.

    // Check if last message was a user progress inquiry -> include brief progress text alongside job_wait!
    const lastMsg = context.messages.at(-1);
    const isProgressQuestion = lastMsg?.role === "user" && JSON.stringify(lastMsg).includes("PROGRESS?");

    if (activeIds.length > 0) {
      let waitIds = activeIds;
      // Anti-pattern control #3: narrow wait ONLY to F when E, F, J are active.
      if (opts.narrowWaitOnF && !narrowedOnce && sliceJobIds.get("F") && activeIds.includes(sliceJobIds.get("F")!) && sliceJobIds.get("E") && activeIds.includes(sliceJobIds.get("E")!)) {
        narrowedOnce = true;
        waitIds = [sliceJobIds.get("F")!];
      }
      return {
        ...base,
        stopReason: "toolUse",
        content: [
          ...(isProgressQuestion
            ? [{ type: "text" as const, text: `Accepted: ${[...accepted].sort().join(",")}; active: ${activeIds.length}.` }]
            : []),
          { type: "toolCall", id: `call-${++callCounter}`, name: "job_wait", arguments: { ids: waitIds } },
        ],
      };
    }

    // 4. All reachable work finished -> final handoff report!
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
        registerJobsTools(pi);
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
    session, pi: extPi, owner, requests, errors, reviewLog, reviewBatches,
    accepted, dispatched, sliceJobIds,
    release: (s: SliceId) => getSliceRun(s).release.open(),
    waitStarted: (s: SliceId) => getSliceRun(s).started.wait,
    cleanup,
    reopenBranch: () => SessionManager.open(session.sessionFile!).getBranch(),
  };
}

describe("T13: nine-slice incremental subagent collaboration", () => {
  it.each(["tui", "rpc"] as const)(
    "1. baseline: dispatches 6 in parallel, reviews G first, unlocks E/J after D, unlocks I after F, hands off 9 (%s)",
    async (mode) => {
      const h = await createNineSliceHarness({ mode });
      try {
        await h.session.prompt("execute 9 slices");
        await expect.poll(() => hasActiveJobWait(h.owner)).toBe(true);
        expect([...h.dispatched].sort()).toEqual(["A", "B", "C", "D", "F", "G"]);

        // G finishes first -> reviewed immediately while A, B, C, D, F still run!
        h.release("G");
        await expect.poll(() => h.accepted.has("G")).toBe(true);
        await expect.poll(() => hasActiveJobWait(h.owner)).toBe(true);
        expect(h.reviewLog).toEqual(["G:accept"]);

        // A, B, C, D arrive -> D unlocks E (C+D) and J (B+D) while F still runs!
        for (const s of ["A", "B", "C", "D"] as const) {
          h.release(s);
          await expect.poll(() => h.accepted.has(s)).toBe(true);
        }
        await expect.poll(() => h.dispatched.has("E") && h.dispatched.has("J")).toBe(true);
        expect(h.dispatched.has("I")).toBe(false);

        // F finishes -> unlocks I (C+F+G) in parallel with E and J!
        h.release("F");
        await expect.poll(() => h.dispatched.has("I")).toBe(true);

        // Release E, J, I -> final handoff!
        for (const s of ["E", "J", "I"] as const) h.release(s);
        await expect.poll(() => JSON.stringify(h.session.messages).includes("FINAL_HANDOFF")).toBe(true);
        await expect.poll(() => h.session.isIdle).toBe(true);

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

  it("2 & 3. waiting on {E,F,J} reviews E early vs anti-pattern waiting only on {F} delays E until F finishes", async () => {
    // 2. Normal wait on {E, F, J}: E finishes before F -> E reviewed immediately!
    const hGood = await createNineSliceHarness({ mode: "tui" });
    try {
      await hGood.session.prompt("go");
      await expect.poll(() => hasActiveJobWait(hGood.owner)).toBe(true);
      for (const s of ["A", "B", "C", "G", "D"] as const) {
        hGood.release(s);
        await expect.poll(() => hGood.accepted.has(s)).toBe(true);
      }
      await expect.poll(() => hGood.dispatched.has("E") && hGood.dispatched.has("J") && hasActiveJobWait(hGood.owner)).toBe(true);
      hGood.release("E");
      await expect.poll(() => hGood.accepted.has("E")).toBe(true);
      expect(hGood.accepted.has("F")).toBe(false); // E was reviewed WITHOUT waiting for F!
      hGood.release("F");
      await expect.poll(() => hGood.dispatched.has("I")).toBe(true);
      hGood.release("J");
      hGood.release("I");
      await expect.poll(() => JSON.stringify(hGood.session.messages).includes("FINAL_HANDOFF")).toBe(true);
      expect(hGood.errors).toEqual([]);
    } finally {
      await hGood.cleanup();
    }

    // 3. Anti-pattern: wait ONLY on {F} while E and J also run -> E records quietly (0 extra requests!) until F finishes.
    const hNarrow = await createNineSliceHarness({ mode: "tui", narrowWaitOnF: true });
    try {
      await hNarrow.session.prompt("go");
      await expect.poll(() => hasActiveJobWait(hNarrow.owner)).toBe(true);
      for (const s of ["A", "B", "C", "G", "D"] as const) {
        hNarrow.release(s);
        await expect.poll(() => hNarrow.accepted.has(s)).toBe(true);
      }
      await expect.poll(() => hNarrow.dispatched.has("E") && hNarrow.dispatched.has("J") && hasActiveJobWait(hNarrow.owner)).toBe(true);
      const reqCountBeforeE = hNarrow.requests.length;
      hNarrow.release("E");
      await expect.poll(() => hNarrow.reopenBranch().some((e) => e.type === "custom_message" && e.customType === JOB_RESULT_MESSAGE && String(e.content).includes("SLICE_E_COMPLETED_OK"))).toBe(true);
      expect(hNarrow.requests).toHaveLength(reqCountBeforeE); // Strictly 0 extra requests!
      expect(hNarrow.accepted.has("E")).toBe(false);

      // Now F finishes -> single wake sees BOTH E and F!
      hNarrow.release("F");
      await expect.poll(() => hNarrow.accepted.has("E") && hNarrow.accepted.has("F")).toBe(true);
      await expect.poll(() => hNarrow.dispatched.has("I")).toBe(true);
      hNarrow.release("J");
      hNarrow.release("I");
      await expect.poll(() => JSON.stringify(hNarrow.session.messages).includes("FINAL_HANDOFF")).toBe(true);
      expect(hNarrow.errors).toEqual([]);
    } finally {
      await hNarrow.cleanup();
    }
  }, 30_000);

  it("4 & 5. handles user status question during wait without duplicate dispatch, and respects maxConcurrency=4", async () => {
    // 4. User interrupts wait with progress question -> answers with text + new job_wait, no duplicate dispatches!
    const hAsk = await createNineSliceHarness({ mode: "tui" });
    try {
      await hAsk.session.prompt("go");
      await expect.poll(() => hasActiveJobWait(hAsk.owner)).toBe(true);
      for (const s of ["A", "B", "C", "D", "G"] as const) {
        hAsk.release(s);
        await expect.poll(() => hAsk.accepted.has(s)).toBe(true);
      }
      await expect.poll(() => hAsk.dispatched.has("E") && hAsk.dispatched.has("J") && hasActiveJobWait(hAsk.owner)).toBe(true);
      await hAsk.session.prompt("PROGRESS?");
      await expect.poll(() => hasActiveJobWait(hAsk.owner)).toBe(true);
      expect(JSON.stringify(hAsk.session.messages)).toContain("Accepted: A,B,C,D,G");
      hAsk.release("F");
      await expect.poll(() => hAsk.dispatched.has("I")).toBe(true);
      hAsk.release("E");
      hAsk.release("J");
      hAsk.release("I");
      await expect.poll(() => JSON.stringify(hAsk.session.messages).includes("FINAL_HANDOFF")).toBe(true);
      expect(readBranchJobRecords(hAsk.reopenBranch()).starts.size).toBe(9);
      expect(hAsk.errors).toEqual([]);
    } finally {
      await hAsk.cleanup();
    }

    // 5. Concurrency limit 4: 6 ready slices attempted -> 4 launch, 2 rejected; rejected slices dispatch once slots free!
    const hCap = await createNineSliceHarness({ mode: "rpc", maxConcurrency: 4 });
    try {
      await hCap.session.prompt("go");
      await expect.poll(() => hasActiveJobWait(hCap.owner)).toBe(true);
      expect(hCap.dispatched.size).toBe(4);
      // Release the 4 dispatched slices -> remaining 2 launch immediately once slots free!
      const firstFour = [...hCap.dispatched];
      for (const s of firstFour) {
        hCap.release(s);
        await expect.poll(() => hCap.accepted.has(s)).toBe(true);
      }
      await expect.poll(() => hCap.dispatched.size >= 6).toBe(true);
      for (const s of ALL_SLICES) hCap.release(s);
      await expect.poll(() => JSON.stringify(hCap.session.messages).includes("FINAL_HANDOFF")).toBe(true);
      expect(readBranchJobRecords(hCap.reopenBranch()).starts.size).toBe(9);
      expect(hCap.errors).toEqual([]);
    } finally {
      await hCap.cleanup();
    }
  }, 30_000);

  it("6, 7 & 8. handles late B (E before J), early C+F+G (I before E/J), blocked G (never unlocks I), and F rework via resume", async () => {
    // 6 & 7: C, F, G pass first -> I starts BEFORE E and J; then D passes -> E starts before B finishes -> J last!
    const hOrder = await createNineSliceHarness({ mode: "tui" });
    const reportBarrier = gate();
    const sameStepTargets: SliceId[] = ["A", "I", "E", "J"];
    let barrierArmed = false;
    let barrierEntered = false;
    // Hold the settle boundary once the final wait is selected, so all four reports
    // are queued before delivery commits them and starts a single wake request.
    hOrder.pi.on("turn_end", (event) => {
      if (barrierArmed || !event.toolResults.some((result) => result.toolName === "job_wait")) return;
      const allActive = sameStepTargets.every((slice) => {
        const id = hOrder.sliceJobIds.get(slice);
        return hOrder.dispatched.has(slice) && !!id && !!jobRegistry.get(id);
      });
      if (allActive) barrierArmed = true;
    });
    hOrder.pi.on("agent_before_settle", async () => {
      if (!barrierArmed) return;
      barrierEntered = true;
      await reportBarrier.wait;
    });
    try {
      await hOrder.session.prompt("go");
      await expect.poll(() => hasActiveJobWait(hOrder.owner)).toBe(true);
      for (const s of ["C", "F", "G"] as const) {
        hOrder.release(s);
        await expect.poll(() => hOrder.accepted.has(s)).toBe(true);
      }
      await expect.poll(() => hOrder.dispatched.has("I")).toBe(true);
      expect(hOrder.dispatched.has("E")).toBe(false);
      expect(hOrder.dispatched.has("J")).toBe(false);

      hOrder.release("D");
      await expect.poll(() => hOrder.dispatched.has("E")).toBe(true);
      expect(hOrder.dispatched.has("J")).toBe(false);

      hOrder.release("B");
      await expect.poll(() => hOrder.dispatched.has("J")).toBe(true);

      // All dependencies passed before their dependants were dispatched: exactly nine starts, no blocked deps.
      await expect.poll(() => barrierArmed && barrierEntered).toBe(true);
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

      // The model saw all four receipts in one request and reviewed them in one assistant step.
      const sameStepRequest = hOrder.requests.find((request) =>
        sameStepTargets.every((slice) => JSON.stringify(request.messages).includes(`SLICE_${slice}_COMPLETED_OK`)));
      expect(sameStepRequest).toBeDefined();
      const sameStepBatch = hOrder.reviewBatches.find((batch) =>
        batch.length === 4 && sameStepTargets.every((slice) => batch.includes(slice)));
      expect(sameStepBatch).toEqual(["A", "E", "J", "I"]);
      const reviewStep = hOrder.requests
        .flatMap((request) => request.messages)
        .filter((message) => message.role === "assistant")
        .map((message) => Array.isArray(message.content)
          ? message.content.filter((part) => part.type === "toolCall" && part.name === "review_accept")
          : [])
        .find((calls) => calls.length === 4 && sameStepTargets.every((slice) =>
          calls.some((call) => (call as { arguments?: { slice?: unknown } }).arguments?.slice === slice)));
      expect(reviewStep).toBeDefined();

      expect([...hOrder.accepted].sort()).toEqual([...ALL_SLICES].sort());
      expect(hOrder.reviewLog).toHaveLength(9);
      expect(readBranchJobRecords(hOrder.reopenBranch()).starts.size).toBe(9);
      expect(hOrder.errors).toEqual([]);
    } finally {
      reportBarrier.open();
      await hOrder.cleanup();
    }

    // 8: G reports BLOCKED (so dependent I must NEVER dispatch!), and F needs rework (resumed via session_id)!
    const hBlockedRework = await createNineSliceHarness({
      mode: "tui",
      initialReport: { G: "SLICE_G_BLOCKED", F: "SLICE_F_NEEDS_REWORK" },
      reworkReport: { F: "SLICE_F_REWORK_OK" },
    });
    try {
      await hBlockedRework.session.prompt("go");
      await expect.poll(() => hasActiveJobWait(hBlockedRework.owner)).toBe(true);
      hBlockedRework.release("G");
      await expect.poll(() => hBlockedRework.reviewLog.includes("G:blocked")).toBe(true);
      hBlockedRework.release("F");
      await expect.poll(() => hBlockedRework.reopenBranch().filter((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "task").length).toBe(7);
      // Release F's rework job + A, B, C, D, E, J!
      hBlockedRework.release("F");
      for (const s of ["A", "B", "C", "D"] as const) {
        hBlockedRework.release(s);
        await expect.poll(() => hBlockedRework.accepted.has(s)).toBe(true);
      }
      await expect.poll(() => hBlockedRework.dispatched.has("E") && hBlockedRework.dispatched.has("J")).toBe(true);
      hBlockedRework.release("E");
      hBlockedRework.release("J");
      await expect.poll(() => JSON.stringify(hBlockedRework.session.messages).includes("PARTIAL_HANDOFF")).toBe(true);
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
