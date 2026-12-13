import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
  type Api,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { finishJob, startJob, stopJobs } from "../src/jobs/control.js";
import { detachSession, hasActiveJobWait, hasPendingJobWake, isJobWakePaused, pendingJobOutcomes } from "../src/jobs/delivery.js";
import { newJobId } from "../src/jobs/ids.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { registerJobsTools } from "../src/jobs/jobs-tool.js";
import { JOB_RESULT_MESSAGE, JOB_SNAPSHOT_ENTRY } from "../src/jobs/records.js";
import { observePiSessions } from "../src/pi-session.js";
import { cleanups, customEntries, type Step } from "./support/offline-session.js";

observePiSessions();

const USAGE = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const COMPACT_TRIGGER_USAGE = {
  input: 90,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 100,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function compactionFixture(
  steps: Step[],
  mode: ExtensionContext["mode"] = "tui",
  opts: {
    onSummaryStart?: () => Promise<void> | void;
    onBeforeCompact?: () => Promise<{ cancel?: boolean } | void> | { cancel?: boolean } | void;
    failSummary?: boolean;
    overflowOnce?: boolean;
    virtualModel?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "pi-base-t14-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  const ids: string[] = [];
  const workingRequests: Context[] = [];
  const summaryRequests: Context[] = [];
  let compacting = false;
  let stepIndex = 0;
  let overflowed = false;

  const settingsManager = SettingsManager.create(cwd, agentDir);
  settingsManager.setProjectTrusted(false);
  settingsManager.applyOverrides({
    retry: { enabled: false },
    compaction: {
      enabled: true,
      reserveTokens: 99950,
      keepRecentTokens: 1,
    },
  });

  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true,
    allowModelNetwork: false,
  });

  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const makeModel = (id: string): Model<Api> => ({
    id,
    name: id,
    api: "openai-completions",
    provider: "t14",
    baseUrl: "http://invalid.local",
    reasoning: false,
    input: ["text"],
    cost,
    contextWindow: 100000,
    maxTokens: 1000,
  });

  runtime.registerProvider("t14", {
    api: "openai-completions",
    apiKey: "test-key",
    baseUrl: "http://invalid.local",
    models: [makeModel("m1"), makeModel("m2")].map(({ id, name, reasoning, input, cost: c, contextWindow, maxTokens }) => ({
      id, name, reasoning, input, cost: c, contextWindow, maxTokens,
    })),
    streamSimple(model, ctx) {
      const stream = createAssistantMessageEventStream();
      const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id };
      if (compacting) {
        summaryRequests.push(ctx);
        void (async () => {
          await opts.onSummaryStart?.();
          if (opts.failSummary) {
            const msg: AssistantMessage = {
              ...base,
              stopReason: "error",
              errorMessage: "summary provider failed",
              usage: USAGE,
              timestamp: Date.now(),
              content: [],
            };
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "error", reason: "error", error: msg });
            return;
          }
          const msg: AssistantMessage = {
            ...base,
            stopReason: "stop",
            usage: USAGE,
            timestamp: Date.now(),
            content: [{ type: "text", text: "COMPACT SUMMARY" }],
          };
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: "stop", message: msg });
        })();
        return stream;
      }

      workingRequests.push(ctx);
      const step = steps[stepIndex++] ?? { text: "fallback" };
      if (opts.overflowOnce && !overflowed && "text" in step && step.text === "__OVERFLOW__") {
        overflowed = true;
        const msg: AssistantMessage = {
          ...base,
          stopReason: "error",
          errorMessage: "prompt is too long: 120000 tokens > 100000 maximum",
          usage: COMPACT_TRIGGER_USAGE,
          timestamp: Date.now(),
          content: [],
        };
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "error", reason: "error", error: msg });
        return stream;
      }
      const message: AssistantMessage = "toolCall" in step
        ? {
          ...base,
          stopReason: "toolUse",
          usage: COMPACT_TRIGGER_USAGE,
          timestamp: Date.now(),
          content: [{ type: "toolCall", id: `call-${stepIndex}`, name: step.toolCall, arguments: step.getArgs ? step.getArgs() : (step.args ?? {}) }],
        }
        : {
          ...base,
          stopReason: "stop",
          usage: COMPACT_TRIGGER_USAGE,
          timestamp: Date.now(),
          content: [{ type: "text", text: "text" in step ? step.text : "ok" }],
        };
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
      return stream;
    },
  });

  if (opts.virtualModel) {
    runtime.registerVirtualModel({
      provider: "t14-virtual",
      id: "router",
      name: "Router",
      route: () => ({ model: runtime.getModel("t14", "m1")!, thinkingLevel: "off" }),
    });
  }

  let extPi!: ExtensionAPI;
  const factory: ExtensionFactory = (pi) => {
    extPi = pi;
    registerJobsTools(pi);
    registerJobSupport(pi);
    pi.on("session_before_compact", async () => {
      compacting = true;
      // Disable further threshold compactions after the first trigger.
      settingsManager.applyOverrides({ compaction: { enabled: false } });
      return await opts.onBeforeCompact?.();
    });
    pi.on("session_compact", () => {
      compacting = false;
    });
    pi.registerTool({
      name: "shell",
      label: "shell",
      description: "Start a background job",
      parameters: Type.Object({}),
      async execute(_call, _params, _signal, _update, ctx) {
        const id = newJobId();
        const ownerSessionId = ctx.sessionManager.getSessionId();
        ids.push(id);
        const record = { id, kind: "shell" as const, summary: `job-${ids.length}` };
        startJob(
          {
            ...record,
            ownerSessionId,
            rootSessionId: ownerSessionId,
            state: "running",
            startedAt: Date.now(),
            command: `cmd-${ids.length}`,
            workdir: ctx.cwd,
            outputPath: `/tmp/t14-${ids.length}.log`,
            pid: 1000 + ids.length,
            deadlineAt: 0,
          },
          { stop: async () => `STOP ${id}` },
        );
        return {
          content: [{ type: "text", text: `${id} ${"x".repeat(400)}` }],
          details: { job: record },
        };
      },
    });
  };

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [{ name: "t14-harness", factory }],
  });
  await resourceLoader.reload();

  const sessionManager = SessionManager.create(cwd, sessionDir);
  const initialModel = opts.virtualModel
    ? runtime.getModel("t14-virtual", "router")!
    : runtime.getModel("t14", "m1")!;
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    model: initialModel,
    thinkingLevel: "off",
    resourceLoader,
    settingsManager,
    sessionManager,
  });
  await session.bindExtensions({ mode, onError(err) { throw err; } });
  const owner = session.sessionManager.getSessionId();
  cleanups.push(async () => {
    detachSession(owner);
    await stopJobs(ids, "model");
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });

  // Subscribe to compaction_end so compacting flag always clears on failure/cancel too.
  const offSub = session.subscribe((event) => {
    if (event.type === "compaction_end") compacting = false;
  });
  cleanups.push(offSub);

  return {
    session,
    pi: extPi,
    owner,
    ids,
    settingsManager,
    workingRequests,
    summaryRequests,
    results: () => customEntries(session, JOB_RESULT_MESSAGE),
    reopenResults: () => {
      const reopened = SessionManager.open(session.sessionFile!);
      return reopened.getBranch().filter(
        (e): e is Extract<typeof e, { type: "custom_message" }> =>
          e.type === "custom_message" && e.customType === JOB_RESULT_MESSAGE,
      );
    },
    reopenSnapshots: () => {
      const reopened = SessionManager.open(session.sessionFile!);
      return reopened.getBranch().filter(
        (e): e is Extract<typeof e, { type: "custom" }> =>
          e.type === "custom" && e.customType === JOB_SNAPSHOT_ENTRY,
      );
    },
  };
}

const POST_TOOL_MATRIX = (["tui", "rpc"] as const).flatMap((mode) =>
  (["A", "B", "AB", "BA"] as const).map((order) => ({ mode, order })),
);

it.each(POST_TOOL_MATRIX)(
  "T14: post-tool-result auto-compaction delivers receipts on the first post-compact working request without an extra turn ($mode / $order)",
  async ({ mode, order }) => {
    // Intent: T14 §6.1 — when auto-compaction runs after tool results and before the next assistant reply,
    // jobs finishing during summary generation MUST be committed and visible on the VERY FIRST working
    // request after compaction, with zero extra follow-up request and exactly one JSONL entry per job.
    const finishDuringSummary = () => {
      const expected = order === "A" ? [0] : order === "B" ? [1] : order === "AB" ? [0, 1] : [1, 0];
      for (const idx of expected) {
        expect(finishJob(h.ids[idx]!, "completed", `T14-RESULT-${idx}`)).toBe(true);
      }
      // Still queued in outbox while compaction summary is running.
      expect(pendingJobOutcomes(h.owner).size).toBe(expected.length);
    };

    let h!: Awaited<ReturnType<typeof compactionFixture>>;
    h = await compactionFixture(
      [{ toolCall: "shell" }, { toolCall: "shell" }, { text: "FINAL-AFTER-COMPACT" }],
      mode,
      {
        onSummaryStart: () => {
          finishDuringSummary();
        },
      },
    );
    // Keep compaction disabled during step 0->1 so both jobs A and B launch before compact triggers on step 1->2.
    h.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
    h.pi.on("turn_end", () => {
      if (h.ids.length === 2 && h.summaryRequests.length === 0) {
        h.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 99950, keepRecentTokens: 1 } });
      }
    });

    await h.session.prompt("launch A and B");
    await h.session.waitForIdle();

    expect(h.ids).toHaveLength(2);
    expect(h.summaryRequests).toHaveLength(1);
    // Exactly 3 working requests: launch A, launch B, and ONE post-compact reply (no extra catch-up request!).
    expect(h.workingRequests).toHaveLength(3);

    const postCompactText = JSON.stringify(h.workingRequests[2]);
    const expected = order === "A" ? [0] : order === "B" ? [1] : order === "AB" ? [0, 1] : [1, 0];
    for (const idx of expected) {
      expect(postCompactText).toContain(`T14-RESULT-${idx}`);
      // Each receipt appears exactly once in that working request.
      expect(postCompactText.split(`T14-RESULT-${idx}`)).toHaveLength(2);
    }

    // Reopen persisted JSONL: exact receipt entries and accurate active-only compaction snapshot.
    const reopenedResults = h.reopenResults();
    const persistedIds = reopenedResults.flatMap((e) => (e.details as { endedJobIds?: string[] })?.endedJobIds ?? []);
    expect(persistedIds).toEqual(expected.map((idx) => h.ids[idx]));
    expect(pendingJobOutcomes(h.owner).size).toBe(0);
    expect(hasPendingJobWake(h.owner)).toBe(false);

    const snapshots = h.reopenSnapshots();
    if (expected.length === 2) {
      // Both jobs ended before session_compact wrote the snapshot, so no active jobs remained at compaction.
      expect(snapshots).toHaveLength(0);
    } else {
      // Only the still-running job appears in the compaction snapshot.
      const remaining = expected[0] === 0 ? h.ids[1]! : h.ids[0]!;
      expect(snapshots).toHaveLength(1);
      expect(JSON.stringify(snapshots[0])).toContain(remaining);
      expect(JSON.stringify(snapshots[0])).not.toContain(h.ids[expected[0]!]!);
    }
  },
);

it("T14: virtual-model auto-compaction inside prepareRequest delivers receipts on that routed working request", async () => {
  // Intent: T14 §6.1 — when a virtual model triggers auto-compaction inside prepareRequest,
  // receipts arriving during that compaction must be committed and rebuilt into that exact request.
  let h!: Awaited<ReturnType<typeof compactionFixture>>;
  h = await compactionFixture(
    [{ toolCall: "shell" }, { toolCall: "shell" }, { text: "VIRTUAL-FINAL" }],
    "tui",
    {
      virtualModel: true,
      onSummaryStart: () => {
        expect(finishJob(h.ids[0]!, "completed", "VIRTUAL-COMPACT-RECEIPT")).toBe(true);
      },
    },
  );
  h.settingsManager.applyOverrides({ compaction: { enabled: false } });
  h.pi.on("turn_end", () => {
    if (h.ids.length === 2 && h.summaryRequests.length === 0) {
      h.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 99950, keepRecentTokens: 1 } });
    }
  });

  await h.session.prompt("launch on virtual router");
  await h.session.waitForIdle();

  expect(h.summaryRequests).toHaveLength(1);
  expect(h.workingRequests).toHaveLength(3);
  expect(JSON.stringify(h.workingRequests[2])).toContain("VIRTUAL-COMPACT-RECEIPT");
  expect(h.reopenResults()).toHaveLength(1);
  expect(pendingJobOutcomes(h.owner).size).toBe(0);
});

it.each(["cancel", "fail"] as const)(
  "T14: post-tool-result compaction %s still delivers arriving receipts on the next working request",
  async (outcome) => {
    // Intent: T14 §6.1 — if post-tool-result auto-compaction is cancelled by an extension or fails in
    // summary generation, receipts arriving during compaction still land on the next working request once.
    let finishedOnce = false;
    let h!: Awaited<ReturnType<typeof compactionFixture>>;
    h = await compactionFixture(
      [{ toolCall: "shell" }, { toolCall: "shell" }, { text: "AFTER-COMPACT-ABORT" }],
      "tui",
      {
        failSummary: outcome === "fail",
        onBeforeCompact: () => {
          if (outcome === "cancel" && !finishedOnce) {
            finishedOnce = true;
            expect(finishJob(h.ids[0]!, "completed", `COMPACT-${outcome}-RECEIPT`)).toBe(true);
            return { cancel: true };
          }
        },
        onSummaryStart: () => {
          if (outcome === "fail" && !finishedOnce) {
            finishedOnce = true;
            expect(finishJob(h.ids[0]!, "completed", `COMPACT-${outcome}-RECEIPT`)).toBe(true);
          }
        },
      },
    );
    h.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
    h.pi.on("turn_end", () => {
      if (h.ids.length === 2 && !finishedOnce) {
        h.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 99950, keepRecentTokens: 1 } });
      }
    });

    await h.session.prompt("launch");
    await h.session.waitForIdle();

    expect(h.workingRequests).toHaveLength(3);
    expect(JSON.stringify(h.workingRequests[2])).toContain(`COMPACT-${outcome}-RECEIPT`);
    expect(h.reopenResults()).toHaveLength(1);
    expect(pendingJobOutcomes(h.owner).size).toBe(0);
  },
);

it("T14: overflow compact-and-retry delivers receipts arriving during overflow compaction on the retried request", async () => {
  // Intent: T14 §6.1 — when a context overflow triggers compact-and-retry, receipts finishing during
  // overflow compaction are visible on the retried working request without spawning an extra turn.
  let h!: Awaited<ReturnType<typeof compactionFixture>>;
  h = await compactionFixture(
    [{ toolCall: "shell" }, { text: "__OVERFLOW__" }, { text: "RETRIED-FINAL" }],
    "tui",
    {
      overflowOnce: true,
      onSummaryStart: () => {
        expect(finishJob(h.ids[0]!, "completed", "OVERFLOW-COMPACT-RECEIPT")).toBe(true);
      },
    },
  );
  // Keep threshold compaction off until overflow happens; overflow uses contextOverflow path while enabled=true.
  h.settingsManager.applyOverrides({ compaction: { enabled: false } });
  h.pi.on("turn_end", () => {
    if (h.ids.length === 1 && h.workingRequests.length === 1) {
      // Enable compaction with high reserveTokens so only explicit overflow triggers it after __OVERFLOW__.
      h.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 1 } });
    }
  });

  await h.session.prompt("launch and overflow");
  await h.session.waitForIdle();

  expect(h.summaryRequests).toHaveLength(1);
  // Working requests: 0 = launch shell, 1 = __OVERFLOW__ error, 2 = retried working request with receipt.
  expect(h.workingRequests).toHaveLength(3);
  expect(JSON.stringify(h.workingRequests[2])).toContain("OVERFLOW-COMPACT-RECEIPT");
  expect(h.reopenResults()).toHaveLength(1);
  expect(pendingJobOutcomes(h.owner).size).toBe(0);
});

it("T14: post-reply auto-compaction before agent_before_settle delivers receipts without extra wake", async () => {
  // Intent: T14 §6.1 — post-reply threshold compaction before agent_before_settle preserves receipt delivery
  // on the continuation request and commits once.
  let h!: Awaited<ReturnType<typeof compactionFixture>>;
  h = await compactionFixture(
    [{ toolCall: "shell" }, { text: "reply triggering threshold compact" }, { text: "post-compact wake" }],
    "tui",
    {
      onSummaryStart: () => {
        expect(finishJob(h.ids[0]!, "completed", "POST-REPLY-COMPACT-RECEIPT")).toBe(true);
      },
    },
  );
  h.settingsManager.applyOverrides({ compaction: { enabled: false } });
  h.pi.on("turn_end", () => {
    if (h.workingRequests.length === 2 && h.summaryRequests.length === 0) {
      h.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 99950, keepRecentTokens: 1 } });
    }
  });

  await h.session.prompt("launch and finish");
  await h.session.waitForIdle();

  expect(h.summaryRequests).toHaveLength(1);
  expect(h.workingRequests).toHaveLength(3);
  expect(JSON.stringify(h.workingRequests[2])).toContain("POST-REPLY-COMPACT-RECEIPT");
  expect(h.reopenResults()).toHaveLength(1);
  expect(pendingJobOutcomes(h.owner).size).toBe(0);
  expect(isJobWakePaused(h.owner)).toBe(false);
});

it.each(["manual", "post_reply"] as const)(
  "T14 + job_wait (%s compact): summary does not consume wait, non-target B stays quiet, and target A later wakes once with both B and A",
  async (compactKind) => {
    // Intent: T14 — while waiting ONLY on A, compaction summary must NOT consume job_wait;
    // non-target B finishing during compaction is recorded quietly without waking; later A wakes once seeing both B and A.
    let h!: Awaited<ReturnType<typeof compactionFixture>>;
    h = await compactionFixture(
      [
        { toolCall: "shell" },
        { toolCall: "shell" },
        { toolCall: "job_wait", getArgs: () => ({ ids: [h.ids[0]!] }) },
        { text: "FINAL-AFTER-WAIT-AND-COMPACT" },
      ],
      "tui",
      {
        onSummaryStart: () => {
          // Non-target B finishes during summary generation!
          expect(finishJob(h.ids[1]!, "completed", "NON-TARGET-B-DURING-COMPACT")).toBe(true);
        },
      },
    );
    h.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
    if (compactKind === "post_reply") {
      h.pi.on("turn_end", (event) => {
        if (event.toolResults.some((tr) => tr.toolName === "job_wait") && h.summaryRequests.length === 0) {
          h.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 99950, keepRecentTokens: 1 } });
        }
      });
    }

    await h.session.prompt("start A and B then wait on A");
    await h.session.waitForIdle();

    if (compactKind === "manual") {
      expect(hasActiveJobWait(h.owner)).toBe(true);
      await h.session.compact();
      await h.session.waitForIdle();
    }

    // Summary ran, wait on A is STILL active, non-target B committed quietly with ZERO extra working request!
    expect(h.summaryRequests).toHaveLength(1);
    expect(hasActiveJobWait(h.owner)).toBe(true);
    expect(h.workingRequests).toHaveLength(3);
    expect(h.reopenResults().map((e) => JSON.stringify(e)).join("\n")).toContain("NON-TARGET-B-DURING-COMPACT");

    // Now target A finishes -> wakes ONCE, and request #4 sees BOTH B and A!
    expect(finishJob(h.ids[0]!, "completed", "TARGET-A-AFTER-COMPACT")).toBe(true);
    await expect.poll(() => h.workingRequests.length).toBe(4);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(hasActiveJobWait(h.owner)).toBe(false);
    const wakeText = JSON.stringify(h.workingRequests[3]);
    expect(wakeText).toContain("NON-TARGET-B-DURING-COMPACT");
    expect(wakeText).toContain("TARGET-A-AFTER-COMPACT");
    expect(h.reopenResults()).toHaveLength(2);
  },
);

it("T14 + job_wait: target A finishing during post-reply compaction clears wait and appears on the first post-compact working request", async () => {
  let h!: Awaited<ReturnType<typeof compactionFixture>>;
  h = await compactionFixture(
    [
      { toolCall: "shell" },
      { toolCall: "shell" },
      { toolCall: "job_wait", getArgs: () => ({ ids: [h.ids[0]!] }) },
      { text: "SAW-TARGET-A-IMMEDIATELY" },
    ],
    "tui",
    {
      onSummaryStart: () => {
        expect(finishJob(h.ids[0]!, "completed", "TARGET-A-IN-COMPACT")).toBe(true);
      },
    },
  );
  h.settingsManager.applyOverrides({ compaction: { enabled: false } });
  h.pi.on("turn_end", (event) => {
    if (event.toolResults.some((tr) => tr.toolName === "job_wait") && h.summaryRequests.length === 0) {
      h.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 99950, keepRecentTokens: 1 } });
    }
  });

  await h.session.prompt("start A and B then wait on A");
  await h.session.waitForIdle();

  expect(h.summaryRequests).toHaveLength(1);
  expect(h.workingRequests).toHaveLength(4);
  expect(hasActiveJobWait(h.owner)).toBe(false);
  expect(JSON.stringify(h.workingRequests[3])).toContain("TARGET-A-IN-COMPACT");
  expect(h.reopenResults()).toHaveLength(1);
});
