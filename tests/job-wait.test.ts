// Intent: formal behavioral regression coverage for job_list, job_cancel, and job_wait (T1–T11).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import {
  AgentSessionRuntime, initTheme, SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import piBaseExtension from "../index.js";
import { finishJob, finishJobAfter, startJob, stopJobs, stopSelectedJobs } from "../src/jobs/control.js";
import {
  detachSession, getActiveWaitTargetCount, hasActiveJobWait, hasPendingJobWake, isJobWakePaused,
  pendingJobOutcomes, sendToSession,
} from "../src/jobs/delivery.js";
import { newJobId, sessionRef } from "../src/jobs/ids.js";
import { makeShellJob, registerManagedJobHarness } from "./support/managed-jobs.js";
import { JOB_RESULT_MESSAGE, readBranchJobRecords } from "../src/jobs/records.js";
import { hasUnfinishedJobs, jobRegistry, type DetachedProcess } from "../src/jobs/registry.js";
import { observePiSessions } from "../src/pi-session.js";
import { hasSubagentPermissionHost } from "../src/subagent/permission-host.js";
import { adaptChild } from "../src/subagent/adapter.js";
import { runSubagent, type SubagentSessionFactory } from "../src/subagent/runner.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { reloadRuntimePiBaseSettings } from "../src/runtime-settings.js";
import {
  cleanups, customEntries, gate, setup, type Harness, type MultiToolStep,
} from "./support/offline-session.js";

observePiSessions();
initTheme("dark", false);

const extraDirs: string[] = [];

afterEach(async () => {
  reloadRuntimePiBaseSettings();
  for (const dir of extraDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createDisposalRuntime(h: Harness): AgentSessionRuntime {
  const { modelRuntime, resourceLoader, settingsManager, sessionManager } = h.session;
  const cwd = sessionManager.getCwd();
  return new AgentSessionRuntime(h.session, {
    cwd, agentDir: join(cwd, "..", "agent"), modelRuntime, resourceLoader, settingsManager, diagnostics: [],
  }, async () => { throw new Error("runtime creation is not used by dispose"); });
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const head = items[i]!;
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([head, ...tail]);
  }
  return out;
}

function requestText(req: Harness["requests"][number]): string {
  return JSON.stringify(req.messages);
}

describe("T2: job tool set exposure, single exclusion, hooks, and prompt projection", () => {
  const STARTERS: Array<[boolean, boolean]> = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ];
  const SUBSETS: Array<Array<"job_list" | "job_cancel" | "job_wait">> = [
    [],
    ["job_list"],
    ["job_cancel"],
    ["job_wait"],
    ["job_list", "job_cancel"],
    ["job_list", "job_wait"],
    ["job_cancel", "job_wait"],
    ["job_list", "job_cancel", "job_wait"],
  ];

  it("derives each available job tool independently across all 4 starter x 8 exclusion combinations", async () => {
    // Intent: excluding any subset of job_list/job_cancel/job_wait must not pollute siblings;
    // job_wait rules appear only when job_wait is declared; shell projection strips only job_cancel when absent.
    for (const [hasShell, hasTask] of STARTERS) {
      for (const excluded of SUBSETS) {
        const excludedSet = new Set<string>(excluded);
        const { session, requests } = await setup([{ text: "ok" }], (api) => {
          api.on("session_start", async (_e, ctx) => {
            const dir = join(ctx.cwd, "..", "agent", "agents");
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, "worker.md"), "---\nname: worker\ntools: [read]\n---\nWorker");
            const toolsYaml = hasShell ? "[read, shell]" : "[read]";
            const subagentsYaml = hasTask ? "\nsubagents: [worker]" : "";
            await writeFile(join(dir, "role.md"), `---\nname: role\ntools: ${toolsYaml}${subagentsYaml}\n---\nRole`);
          });
          const register = api.registerTool.bind(api);
          const spy = vi.spyOn(api, "registerTool").mockImplementation((tool) => {
            if (!excludedSet.has(tool.name)) register(tool);
          });
          piBaseExtension(api);
          spy.mockRestore();
        }, "tui");

        await session.prompt("/agent role");
        await session.prompt("check");
        const tools = getCurrentTools(requests[0]!.messages);
        const names = tools.map((t) => t.name);
        const hasStarter = hasShell || hasTask;
        for (const jobTool of ["job_list", "job_cancel", "job_wait"] as const) {
          expect(names.includes(jobTool)).toBe(hasStarter && !excludedSet.has(jobTool));
        }
        const rules = getCurrentSystemMessage(requests[0]!.messages)?.sections?.rules ?? "";
        expect(rules.includes("<system_reminder>")).toBe(hasStarter);
        expect(rules.includes("job_wait")).toBe(hasStarter && !excludedSet.has("job_wait"));
        if (hasShell) {
          const shellDesc = tools.find((t) => t.name === "shell")?.description ?? "";
          if (excludedSet.has("job_cancel")) {
            expect(shellDesc).not.toContain("`job_cancel`");
            expect(shellDesc).toContain("Job cancellation is unavailable in this session.");
          } else {
            expect(shellDesc).toContain("`job_cancel`");
          }
        }
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      }
    }
  }, 60_000);

  it("preserves pre/post hook single-tool removal across silent runs and blocks nested job_wait", async () => {
    // Intent: removing only job_wait via pre-hook stays removed on the next silent run without breaking natural wake,
    // and nested ctx.executeTool('job_wait') is always rejected while nested job_list works when visible.
    let stripWaitOnce = true;
    const nestedOutcomes: Record<string, boolean> = {};
    const { session, requests } = await setup([
      { toolCall: "nested_probe" },
      { text: "run1" },
      { text: "run2" },
    ], (api) => {
      api.on("before_agent_start", (event) => {
        if (stripWaitOnce) {
          stripWaitOnce = false;
          event.systemPromptOptions.selectedTools = event.systemPromptOptions.selectedTools.filter((n) => n !== "job_wait");
        }
      });
      piBaseExtension(api);
      api.registerTool({
        name: "nested_probe",
        label: "nested_probe",
        description: "Probe nested calls",
        parameters: Type.Object({}),
        async execute(_id, _params, _sig, _upd, ctx) {
          const listRes = await ctx.executeTool("job_list", {});
          nestedOutcomes.job_list = !listRes.isError;
          try {
            const waitRes = await ctx.executeTool("job_wait", { ids: ["jb_1"] });
            nestedOutcomes.job_wait = !waitRes.isError;
          } catch {
            nestedOutcomes.job_wait = false;
          }
          return { content: [{ type: "text", text: "probed" }], details: {} };
        },
      });
    }, "tui");

    await session.prompt("turn 1");
    expect(getCurrentTools(requests[0]!.messages).map((t) => t.name)).toContain("job_list");
    expect(getCurrentTools(requests[0]!.messages).map((t) => t.name)).toContain("job_cancel");
    expect(getCurrentTools(requests[0]!.messages).map((t) => t.name)).not.toContain("job_wait");
    expect(getCurrentSystemMessage(requests[0]!.messages)?.sections?.rules ?? "").not.toContain("job_wait");
    expect(nestedOutcomes).toEqual({ job_list: true, job_wait: false });

    // Next Run: hook is silent -> job_wait remains omitted (live narrowing preserved).
    await session.prompt("turn 2");
    expect(getCurrentTools(requests[2]!.messages).map((t) => t.name)).not.toContain("job_wait");
    expect(getCurrentTools(requests[2]!.messages).map((t) => t.name)).toContain("job_list");
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });

  it("blocks direct and nested job_cancel execution when an extension removes it mid-run via setActiveTools", async () => {
    // Intent: removing job_cancel during tool_execution_end must both hide it from the next provider request
    // and block direct or nested job_cancel calls rather than re-deriving job_cancel inside tool_call.
    let nestedCancelResult: { isError?: boolean; text: string } | undefined;
    const { session, requests } = await setup([
      { toolCall: "drop_cancel" },
      { toolCall: "job_cancel", args: { ids: ["jb_fake"] } },
      { toolCall: "try_nested_cancel" },
      { text: "done" },
    ], (api) => {
      piBaseExtension(api);
      api.registerTool({
        name: "drop_cancel",
        label: "drop_cancel",
        description: "Trigger mid-run removal of job_cancel",
        parameters: Type.Object({}),
        async execute() {
          return { content: [{ type: "text", text: "dropped" }], details: {} };
        },
      });
      api.registerTool({
        name: "try_nested_cancel",
        label: "try_nested_cancel",
        description: "Try nested job_cancel after mid-run removal",
        parameters: Type.Object({}),
        async execute(_id, _params, _sig, _upd, ctx) {
          try {
            const res = await ctx.executeTool("job_cancel", { ids: ["jb_fake"] });
            const text = res.result.content.map((c) => c.type === "text" ? c.text : "").join("\n");
            nestedCancelResult = { isError: res.isError, text };
          } catch (error) {
            nestedCancelResult = { isError: true, text: error instanceof Error ? error.message : String(error) };
          }
          return { content: [{ type: "text", text: "checked" }], details: {} };
        },
      });
      api.on("tool_execution_end", (event) => {
        if (event.toolName === "drop_cancel") {
          api.setActiveTools(api.getActiveTools().filter((name) => name !== "job_cancel"));
        }
      });
    }, "tui");

    await session.prompt("drop cancel then call it");
    expect(getCurrentTools(requests[1]!.messages).map((t) => t.name)).not.toContain("job_cancel");
    const directCancelResult = session.messages.find((m) => m.role === "toolResult" && m.toolName === "job_cancel");
    expect(directCancelResult && directCancelResult.role === "toolResult" && directCancelResult.isError).toBe(true);
    expect(nestedCancelResult?.isError).toBe(true);
    expect(nestedCancelResult?.text).toMatch(/not found|not allowed/);
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });
});

describe("T3: permission migration fail-closed and approval race", () => {
  it.each(["allow", "ask", "deny", { "*": "deny" }] as const)(
    "fails closed on real execution when legacy permission.jobs=%j is configured",
    async (legacyRule) => {
      // Intent: legacy permission.jobs must block actual execution with migration guidance, never default to allow.
      const capturedErrors: unknown[] = [];
      const { session } = await setup([
        { toolCall: "job_list", args: {} },
        { text: "after" },
      ], (api) => {
        api.on("session_start", async (_e, ctx) => {
          await mkdir(join(ctx.cwd, ".pi"), { recursive: true });
          await writeFile(join(ctx.cwd, ".pi", "pi-base.json"), JSON.stringify({ permission: { jobs: legacyRule } }));
          reloadRuntimePiBaseSettings();
        });
        piBaseExtension(api);
      }, "tui", { onExtensionError: (error) => capturedErrors.push(error) });

      await session.prompt("try list");
      const tr = session.messages.find((m) => m.role === "toolResult" && m.toolName === "job_list");
      expect(tr).toMatchObject({ isError: true });
      const text = tr && "content" in tr ? JSON.stringify(tr.content) : "";
      expect(text).toContain("permission.jobs");
      expect(text).toContain("job_list");
      expect(capturedErrors.length).toBeGreaterThan(0);
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    },
  );

  it("immediately reports target status when target finishes during permission.job_wait=ask approval", async () => {
    // Intent: if target completes while the user is confirming job_wait, execute() re-checks and returns status without pausing.
    const started: string[] = [];
    const approvalEntered = gate();
    const approve = gate();
    cleanups.push(approve.open);

    const { session, requests } = await setup([
      { toolCall: "shell", args: { label: "slow" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
      { text: "got immediate status" },
    ], (api) => {
      api.on("session_start", async (_e, ctx) => {
        await mkdir(join(ctx.cwd, ".pi"), { recursive: true });
        await writeFile(join(ctx.cwd, ".pi", "pi-base.json"), JSON.stringify({
          permission: { shell: "allow", job_wait: "ask" },
        }));
        reloadRuntimePiBaseSettings();
      });
      piBaseExtension(api);
      // Override shell with controllable job starter to avoid spawning real child processes.
      api.registerTool({
        name: "shell",
        label: "shell",
        description: "controllable shell",
        parameters: Type.Object({ label: Type.Optional(Type.String()) }),
        async execute(_id, _p, _s, _u, ctx) {
          const owner = ctx.sessionManager.getSessionId();
          const id = newJobId();
          const job = makeShellJob(owner, owner, id, "slow");
          startJob(job, { stop: async () => "stopped" });
          started.push(id);
          cleanups.unshift(async () => { await stopJobs([id], "model").catch(() => undefined); });
          return { content: [{ type: "text", text: `started ${id}` }], details: { job: { id, kind: "shell", summary: "slow" } } };
        },
      });
    }, "tui", {
      uiContext: (baseUi) => ({
        ...baseUi,
        select: async (title: string) => {
          if (title.includes("job_wait")) {
            approvalEntered.open();
            await approve.wait;
          }
          return "Yes";
        },
      }),
    });

    const run = session.prompt("start and wait");
    await approvalEntered.wait;
    expect(finishJob(started[0]!, "completed", `<shell_result job_id="${started[0]}" state="completed"><output>DONE_IN_ASK</output></shell_result>`)).toBe(true);
    approve.open();
    await run;

    const owner = session.sessionManager.getSessionId();
    expect(hasActiveJobWait(owner)).toBe(false);
    const waitResult = session.messages.find((m) => m.role === "toolResult" && m.toolName === "job_wait");
    expect(waitResult).toMatchObject({ isError: false });
    expect(JSON.stringify(waitResult)).toContain("completed; receipt pending delivery.");
    expect(requests).toHaveLength(3);
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });
});

describe("T4 & T5: identity boundaries, batch validation, and tool_result post-hook recovery", () => {
  it("enforces Priority 2/3/4 rules without leaking foreign IDs and rejects mixed valid+invalid batches", async () => {
    // Intent: foreign, se_, invisible detached -> generic non-leaking error; visible detached / untracked / lost ->
    // explicit unwaitable error; valid+invalid mixed -> entire batch fails; completed/failed/unconfirmed -> Priority 4 report.
    const started: string[] = [];
    const foreignJobId = newJobId();
    const visibleDetachedId = newJobId();
    const invisibleDetachedId = newJobId();
    let ownerId = "";

    const h = await setup([
      { toolCall: "shell", args: { label: "live" } },
      { toolCall: "shell", args: { label: "ended-ok" } },
      { toolCall: "shell", args: { label: "ended-unconfirmed" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!, foreignJobId] }) },
      { toolCall: "job_wait", getArgs: () => ({ ids: [sessionRef("child-sess"), invisibleDetachedId] }) },
      { toolCall: "job_wait", getArgs: () => ({ ids: [visibleDetachedId] }) },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!, started[1]!] }) },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!, started[2]!] }) },
      { text: "all checked" },
    ], (api) => {
      registerManagedJobHarness(api, started);
      api.on("session_start", (_e, ctx) => {
        ownerId = ctx.sessionManager.getSessionId();
        const foreign = makeShellJob("foreign-session", "foreign-session", foreignJobId, "secret-foreign-cmd");
        startJob(foreign, { stop: async () => "stopped" });
        const visDet: DetachedProcess = {
          id: visibleDetachedId, ownerSessionId: ownerId, rootSessionId: ownerId,
          command: "npm run dev", workdir: "/tmp", pid: 4444, outputPath: "/tmp/det.log", startedAt: Date.now(),
        };
        const invDet: DetachedProcess = {
          id: invisibleDetachedId, ownerSessionId: "other-session", rootSessionId: "other-root",
          command: "secret-detached", workdir: "/tmp", pid: 5555, outputPath: "/tmp/secret-det.log", startedAt: Date.now(),
        };
        jobRegistry.addDetached(visDet);
        jobRegistry.addDetached(invDet);
        cleanups.unshift(async () => {
          await stopJobs([foreignJobId], "model").catch(() => undefined);
          jobRegistry.removeDetached(visibleDetachedId);
          jobRegistry.removeDetached(invisibleDetachedId);
        });
      });
      api.on("turn_end", (event) => {
        if (event.toolResults.some((tr) => tr.toolName === "shell") && started.length === 3) {
          finishJob(started[1]!, "failed", `<shell_result job_id="${started[1]}" state="failed"><output>FAIL_BODY</output></shell_result>`);
          finishJobAfter(started[2]!, "timed_out", async () => { throw new Error("kill denied"); });
        }
      });
    }, "tui");

    await h.session.prompt("check identity boundaries");
    const waitResults = h.session.messages.filter(
      (m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "job_wait",
    );
    expect(waitResults).toHaveLength(5);

    // 1. Mixed valid + foreign -> whole batch fails, zero leak of foreign cmd/pid/log.
    expect(waitResults[0]).toMatchObject({ isError: true });
    expect(JSON.stringify(waitResults[0])).toContain("not a waitable job in this session");
    expect(JSON.stringify(waitResults[0])).not.toMatch(/secret-foreign|1001|foreign-session/);
    // 2. se_ and invisible detached -> generic non-leaking error.
    expect(waitResults[1]).toMatchObject({ isError: true });
    expect(JSON.stringify(waitResults[1])).toContain("not a waitable job in this session");
    expect(JSON.stringify(waitResults[1])).not.toMatch(/secret-detached|5555|secret-det/);
    // 3. Visible detached -> explicit detached error.
    expect(waitResults[2]).toMatchObject({ isError: true });
    expect(JSON.stringify(waitResults[2])).toContain("detached process");
    // 4. Priority 4: ended(failed) + live -> immediate report, NOT isError (job failure != wait error).
    expect(waitResults[3]).toMatchObject({ isError: false });
    expect(JSON.stringify(waitResults[3])).toContain("failed; result recorded in this session");
    expect(JSON.stringify(waitResults[3])).toContain(`${started[0]}: running`);
    // 5. Priority 4: ended(unconfirmed cleanup) + live -> immediate report WITH isError: true.
    expect(waitResults[4]).toMatchObject({ isError: true });
    expect(JSON.stringify(waitResults[4])).toContain("stop unconfirmed");
    expect(hasActiveJobWait(ownerId)).toBe(false);
  });

  it("rejects mixed-batch and double job_wait calls without repeating sibling tools, and accepts text+single job_wait", async () => {
    // Intent: T5 — mixed batch (both orders) and double job_wait are rejected; sibling executes exactly once;
    // text + single job_wait in one assistant message succeeds and yields.
    const started: string[] = [];
    let sideEffectCount = 0;

    const h = await setup([
      { toolCall: "shell", args: { label: "a" } },
      // Mixed order 1: [job_wait, side_effect]
      { toolCalls: [{ name: "job_wait", getArgs: () => ({ ids: [started[0]!] }) }, { name: "side_effect", args: {} }] },
      // Mixed order 2: [side_effect, job_wait]
      { toolCalls: [{ name: "side_effect", args: {} }, { name: "job_wait", getArgs: () => ({ ids: [started[0]!] }) }] },
      // Double job_wait in one batch
      { toolCalls: [{ name: "job_wait", getArgs: () => ({ ids: [started[0]!] }) }, { name: "job_wait", getArgs: () => ({ ids: [started[0]!] }) }] },
      // Text + single job_wait -> VALID!
      { text: "Progress update: waiting on job a.", toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
      { text: "final after wake" },
    ], (api) => {
      registerManagedJobHarness(api, started);
      api.registerTool({
        name: "side_effect",
        label: "side_effect",
        description: "Counts calls",
        parameters: Type.Object({}),
        async execute() {
          sideEffectCount++;
          return { content: [{ type: "text", text: `call-${sideEffectCount}` }], details: {} };
        },
      });
    }, "tui");

    await h.session.prompt("batch tests");
    const owner = h.session.sessionManager.getSessionId();
    expect(sideEffectCount).toBe(2);
    expect(hasActiveJobWait(owner)).toBe(true);
    expect(getActiveWaitTargetCount(owner)).toBe(1);
    expect(h.requests).toHaveLength(5);

    const waitResults = h.session.messages.filter(
      (m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "job_wait",
    );
    expect(waitResults.slice(0, 4).every((m) => m.isError === true)).toBe(true);
    expect(waitResults[4]).toMatchObject({ isError: false, details: { waitFor: [started[0]] } });

    expect(finishJob(started[0]!, "completed", `<shell_result job_id="${started[0]}" state="completed"><output>WAKE_A</output></shell_result>`)).toBe(true);
    await expect.poll(() => h.requests.length).toBe(6);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(hasActiveJobWait(owner)).toBe(false);
    expect(requestText(h.requests[5]!)).toContain("WAKE_A");
  });

  it.each(["tui", "rpc", "print", "json"] as const)(
    "recovers when a post-hook turns proposed job_wait into error or rewrites details (%s)",
    async (mode) => {
      // Intent: T5 — execute() returned terminate:true, then a tool_result hook errored or rewrote details;
      // turn_end must clear the proposal and continue once so the model sees the error instead of hanging.
      for (const mutation of ["error", "rewrite"] as const) {
        const started: string[] = [];
        const h = await setup([
          { toolCall: "shell", args: { label: "stay-live" } },
          { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
          { text: "recovered after hook mutation" },
          { text: "finished after job ends" },
        ], (api) => {
          registerManagedJobHarness(api, started);
          api.on("tool_result", (event) => {
            if (event.toolName !== "job_wait") return;
            if (mutation === "error") {
              return { content: [{ type: "text", text: "hook rejected wait" }], details: {}, isError: true };
            }
            return { content: event.content, details: { waitFor: ["jb_tampered"] }, isError: false };
          });
        }, mode);

        const run = h.session.prompt("go");
        await expect.poll(() => h.requests.length).toBe(3);
        const owner = h.session.sessionManager.getSessionId();
        expect(hasActiveJobWait(owner)).toBe(false);
        if (mutation === "error") {
          expect(requestText(h.requests[2]!)).toContain("hook rejected wait");
        }
        // Finish the job so finite modes can settle cleanly.
        finishJob(started[0]!, "completed", `<shell_result job_id="${started[0]}" state="completed"><output>CLEAN_EXIT</output></shell_result>`);
        await run;
        await expect.poll(() => h.session.isIdle).toBe(true);
        expect(hasActiveJobWait(owner)).toBe(false);
      }
    },
  );
});

describe("T6: 288-combination ordering matrix, 100-receipt burst, 10-round replay, and session isolation", () => {
  const PERMS = permutations(["A", "B", "C", "D"] as const);
  const MODES = ["tui", "rpc", "print", "json"] as const;
  const TIMINGS = ["before_turn_end", "after_delivery_turn_end", "suspended"] as const;

  it.each(MODES)("passes all 72 ordering x timing combinations in %s mode (288 total across 4 modes)", async (mode) => {
    // Intent: §2 & T6 — A (failed) & B (timed_out) are targets; C & D (completed) are non-targets.
    // First target clears wait and triggers one wake carrying all prior receipts; remaining jobs restore default wake.
    for (const timing of TIMINGS) {
      for (const order of PERMS) {
        const started: string[] = [];
        const idOf = (k: "A" | "B" | "C" | "D") => started[["A", "B", "C", "D"].indexOf(k)]!;
        const outcomeOf = (k: "A" | "B" | "C" | "D") => k === "A" ? "failed" as const : k === "B" ? "timed_out" as const : "completed" as const;
        const finishOne = (k: "A" | "B" | "C" | "D") => {
          const id = idOf(k);
          const outcome = outcomeOf(k);
          expect(finishJob(id, outcome, `<shell_result job_id="${id}" state="${outcome}"><output>MARK_${k}</output></shell_result>`)).toBe(true);
        };

        const firstTargetIdx = order.findIndex((k) => k === "A" || k === "B");
        const prefix = order.slice(0, firstTargetIdx + 1);
        const rest = order.slice(firstTargetIdx + 1);
        let firedInTiming = false;

        const steps: MultiToolStep[] = [
          {
            toolCalls: [
              { name: "shell", args: { label: "A" } },
              { name: "shell", args: { label: "B" } },
              { name: "shell", args: { label: "C" } },
              { name: "shell", args: { label: "D" } },
            ],
          },
          { toolCall: "job_wait", getArgs: () => ({ ids: [idOf("A"), idOf("B")] }) },
          { text: "handled first target" },
          ...rest.map((k) => ({ text: `handled rest ${k}` })),
        ];

        const h = await setup(steps, (api) => {
          if (timing === "before_turn_end") {
            api.on("turn_end", (event) => {
              if (!firedInTiming && event.toolResults.some((tr) => tr.toolName === "job_wait")) {
                firedInTiming = true;
                for (const k of prefix) finishOne(k);
              }
            });
          }
          registerManagedJobHarness(api, started);
          if (timing === "after_delivery_turn_end") {
            api.on("turn_end", (event) => {
              if (!firedInTiming && event.toolResults.some((tr) => tr.toolName === "job_wait")) {
                firedInTiming = true;
                for (const k of prefix) finishOne(k);
              }
            });
          }
        }, mode);

        const owner = h.session.sessionManager.getSessionId();
        const run = h.session.prompt("go");

        if (timing === "suspended") {
          await expect.poll(() => hasActiveJobWait(owner)).toBe(true);
          if (mode === "tui" || mode === "rpc") {
            await run;
            expect(h.session.isIdle).toBe(true);
          } else {
            await expect.poll(() => jobRegistry.isWaiting(owner)).toBe(true);
          }
          expect(h.requests).toHaveLength(2);
          for (const k of prefix) {
            const isTarget = k === "A" || k === "B";
            finishOne(k);
            if (!isTarget) {
              if (mode === "tui" || mode === "rpc") {
                await expect.poll(() => customEntries(h.session, JOB_RESULT_MESSAGE).some((e) => String(e.content).includes(`MARK_${k}`))).toBe(true);
                expect(h.session.isIdle).toBe(true);
              }
              expect(hasActiveJobWait(owner)).toBe(true);
              expect(h.requests).toHaveLength(2);
            }
          }
        }

        // First wake must deliver ALL prefix receipts (non-targets before first target + first target) in request #3.
        await expect.poll(() => h.requests.length).toBeGreaterThanOrEqual(3);
        const wakeReqText = requestText(h.requests[2]!);
        for (const k of prefix) {
          expect(wakeReqText).toContain(`MARK_${k}`);
        }
        expect(hasActiveJobWait(owner)).toBe(false);

        // Release remaining jobs one by one; default wake behavior must be restored!
        let expectedRequests = 3;
        for (const k of rest) {
          if (mode === "tui" || mode === "rpc") {
            await expect.poll(() => h.session.isIdle).toBe(true);
          } else {
            await expect.poll(() => jobRegistry.isWaiting(owner)).toBe(true);
          }
          finishOne(k);
          expectedRequests++;
          await expect.poll(() => h.requests.length).toBe(expectedRequests);
          expect(requestText(h.requests[expectedRequests - 1]!)).toContain(`MARK_${k}`);
        }

        await run;
        await expect.poll(() => h.session.isIdle).toBe(true);
        expect(h.requests).toHaveLength(expectedRequests);

        // Every ID recorded once in branch; all state returned to baseline.
        const records = readBranchJobRecords(h.session.sessionManager.getBranch());
        for (const k of ["A", "B", "C", "D"] as const) {
          expect(records.ended.has(idOf(k))).toBe(true);
          expect(records.outcomes.get(idOf(k))).toBe(outcomeOf(k));
        }
        expect(hasUnfinishedJobs(owner)).toBe(false);
        expect(hasActiveJobWait(owner)).toBe(false);
        expect(hasPendingJobWake(owner)).toBe(false);
        expect(jobRegistry.isWaiting(owner)).toBe(false);

        // Clean up this sub-case before next permutation.
        await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        h.session.dispose();
        detachSession(owner);
        jobRegistry.removeForRoot(owner);
      }
    }
  }, 120_000);

  it("handles 100 receipts on one boundary, 10 consecutive wait rounds with JSONL reopen, and dual-session isolation", async () => {
    // 1) 100-receipt burst: 99 non-targets + 1 target -> single wake carrying all 100 bodies.
    {
      const started: string[] = [];
      const h = await setup([
        { toolCalls: Array.from({ length: 100 }, (_, i) => ({ name: "shell", args: { label: `b${i}` } })) },
        { toolCall: "job_wait", getArgs: () => ({ ids: [started[99]!] }) },
        { text: "burst done" },
      ], (api) => registerManagedJobHarness(api, started), "tui");
      const owner = h.session.sessionManager.getSessionId();
      await h.session.prompt("burst");
      expect(hasActiveJobWait(owner)).toBe(true);
      for (let i = 0; i < 99; i++) {
        finishJob(started[i]!, "completed", `<shell_result job_id="${started[i]}" state="completed"><output>BURST_${i}</output></shell_result>`);
      }
      expect(h.requests).toHaveLength(2);
      expect(hasActiveJobWait(owner)).toBe(true);
      finishJob(started[99]!, "completed", `<shell_result job_id="${started[99]}" state="completed"><output>BURST_99</output></shell_result>`);
      await expect.poll(() => h.requests.length).toBe(3);
      await expect.poll(() => h.session.isIdle).toBe(true);
      const text = requestText(h.requests[2]!);
      for (let i = 0; i < 100; i++) expect(text).toContain(`BURST_${i}`);
      expect(hasActiveJobWait(owner)).toBe(false);
    }

    // 2) 10 consecutive wait rounds + persisted JSONL reopen (wait never reconstructed from history).
    {
      const started: string[] = [];
      const steps: MultiToolStep[] = [
        { toolCalls: Array.from({ length: 10 }, (_, i) => ({ name: "shell", args: { label: `r${i}` } })) },
        ...Array.from({ length: 10 }, (_, i) => ({
          toolCall: "job_wait",
          getArgs: () => ({ ids: started.slice(i) }),
        })),
        { text: "all 10 rounds done" },
      ];
      const h = await setup(steps, (api) => registerManagedJobHarness(api, started), "tui", { persistedSession: true });
      const owner = h.session.sessionManager.getSessionId();
      await h.session.prompt("10 rounds");
      for (let i = 0; i < 10; i++) {
        await expect.poll(() => hasActiveJobWait(owner)).toBe(true);
        expect(getActiveWaitTargetCount(owner)).toBe(10 - i);
        finishJob(started[i]!, "completed", `<shell_result job_id="${started[i]}" state="completed"><output>ROUND_${i}</output></shell_result>`);
        await expect.poll(() => h.requests.length).toBe(3 + i);
      }
      await expect.poll(() => h.session.isIdle).toBe(true);
      expect(hasActiveJobWait(owner)).toBe(false);
      const reopened = SessionManager.open(h.session.sessionFile!);
      const records = readBranchJobRecords(reopened.getBranch());
      for (const id of started) expect(records.ended.has(id)).toBe(true);
    }

    // 3) Dual-session isolation: finishing jobs in session B must not wake or clear wait in session A.
    {
      const idsA: string[] = [];
      const idsB: string[] = [];
      const hA = await setup([
        { toolCall: "shell", args: { label: "a" } },
        { toolCall: "job_wait", getArgs: () => ({ ids: [idsA[0]!] }) },
        { text: "A done" },
      ], (api) => registerManagedJobHarness(api, idsA), "tui");
      const hB = await setup([
        { toolCall: "shell", args: { label: "b" } },
        { toolCall: "job_wait", getArgs: () => ({ ids: [idsB[0]!] }) },
        { text: "B done" },
      ], (api) => registerManagedJobHarness(api, idsB), "tui");
      await hA.session.prompt("A");
      await hB.session.prompt("B");
      const idA = hA.session.sessionManager.getSessionId();
      const idB = hB.session.sessionManager.getSessionId();
      expect(hasActiveJobWait(idA)).toBe(true);
      expect(hasActiveJobWait(idB)).toBe(true);

      finishJob(idsB[0]!, "completed", `<shell_result job_id="${idsB[0]}" state="completed"><output>ONLY_B</output></shell_result>`);
      await expect.poll(() => hB.requests.length).toBe(3);
      expect(hasActiveJobWait(idB)).toBe(false);
      expect(hasActiveJobWait(idA)).toBe(true);
      expect(hA.requests).toHaveLength(2);

      finishJob(idsA[0]!, "completed", `<shell_result job_id="${idsA[0]}" state="completed"><output>ONLY_A</output></shell_result>`);
      await expect.poll(() => hA.requests.length).toBe(3);
      expect(hasActiveJobWait(idA)).toBe(false);
    }

    // 4) Pre-turn_end outbox ordering: quiet user stop on target A followed by natural completion of non-target C
    // in the same outbox batch must clear wait at A so C keeps its wake and wakes the model.
    {
      const started: string[] = [];
      let injectedBeforeTurnEnd = false;
      const h = await setup([
        { toolCalls: [{ name: "shell", args: { label: "target-A" } }, { name: "shell", args: { label: "later-C" } }] },
        { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
        { text: "SAW_C_AFTER_QUIET_A_STOP" },
      ], (api) => {
        registerManagedJobHarness(api, started);
        api.on("tool_execution_end", async (event) => {
          if (!injectedBeforeTurnEnd && event.toolName === "job_wait") {
            injectedBeforeTurnEnd = true;
            await stopJobs([started[0]!], "user", "jobs_panel");
            finishJob(started[1]!, "completed", `<shell_result job_id="${started[1]}" state="completed"><output>LATER_C_OK</output></shell_result>`);
          }
        });
      }, "tui");
      await h.session.prompt("wait on A while A stops quietly then C finishes before turn_end");
      const owner = h.session.sessionManager.getSessionId();
      await expect.poll(() => h.requests.length).toBe(3);
      expect(hasActiveJobWait(owner)).toBe(false);
      expect(requestText(h.requests[2]!)).toContain("LATER_C_OK");
    }
  }, 30_000);
});

describe("T7, T8 & T9: stopping, user input, abort, and finite-root followUp/steer hold", () => {
  it("handles user silent stop clearing wait, job_cancel clearing wait, and job_wait on stopping job (T8)", async () => {
    // Intent: user /jobs stop on target clears wait without waking root so later natural job wakes normally;
    // user stop on non-target keeps wait active; waiting on a stopping job waits until final publish.
    const started: string[] = [];
    const releaseStopping = gate();
    cleanups.push(releaseStopping.open);

    const h = await setup([
      {
        toolCalls: [
          { name: "shell", args: { label: "target" } },
          { name: "shell", args: { label: "non-target" } },
          { name: "shell", args: { label: "later" } },
        ],
      },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
      { text: "woken by later" },
    ], (api) => registerManagedJobHarness(api, started), "tui");

    const owner = h.session.sessionManager.getSessionId();
    await h.session.prompt("go");
    expect(hasActiveJobWait(owner)).toBe(true);

    // User stops non-target -> wait remains active, no wake.
    await stopSelectedJobs([started[1]!], "user", "jobs_panel");
    await expect.poll(() => customEntries(h.session, JOB_RESULT_MESSAGE).length).toBe(1);
    expect(hasActiveJobWait(owner)).toBe(true);
    expect(h.requests).toHaveLength(2);

    // User stops target -> wait clears WITHOUT waking root.
    await stopSelectedJobs([started[0]!], "user", "jobs_panel");
    await expect.poll(() => customEntries(h.session, JOB_RESULT_MESSAGE).length).toBe(2);
    expect(hasActiveJobWait(owner)).toBe(false);
    expect(h.requests).toHaveLength(2);

    // Later job finishes naturally -> normal wake restored!
    finishJob(started[2]!, "completed", `<shell_result job_id="${started[2]}" state="completed"><output>LATER_WOKE</output></shell_result>`);
    await expect.poll(() => h.requests.length).toBe(3);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(requestText(h.requests[2]!)).toContain("LATER_WOKE");

    // Separate check: waiting on a job that is already in `stopping` state waits until final publish.
    const stopIds: string[] = [];
    const h2 = await setup([
      { toolCall: "shell", args: { label: "slow-stop" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [stopIds[0]!] }) },
      { text: "saw final stopping publish" },
    ], (api) => {
      registerManagedJobHarness(api, stopIds);
      api.on("turn_end", (event) => {
        if (event.toolResults.some((tr) => tr.toolName === "shell")) {
          finishJobAfter(stopIds[0]!, "timed_out", async () => {
            await releaseStopping.wait;
            return `<shell_result job_id="${stopIds[0]}" state="timed_out"><output>STOPPING_PUBLISHED</output></shell_result>`;
          });
        }
      });
    }, "tui");

    const owner2 = h2.session.sessionManager.getSessionId();
    await h2.session.prompt("wait on stopping");
    expect(jobRegistry.get(stopIds[0]!)?.state).toBe("stopping");
    expect(hasActiveJobWait(owner2)).toBe(true);
    expect(h2.requests).toHaveLength(2);

    releaseStopping.open();
    await expect.poll(() => h2.requests.length).toBe(3);
    await expect.poll(() => h2.session.isIdle).toBe(true);
    expect(hasActiveJobWait(owner2)).toBe(false);
    expect(requestText(h2.requests[2]!)).toContain("STOPPING_PUBLISHED");
  });

  it("handles idle abort no-op, quiet custom non-clear, custom triggerTurn clear without unpausing, and user clear (T9)", async () => {
    const started: string[] = [];
    const h = await setup([
      { toolCall: "shell", args: { label: "job1" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
      { text: "custom run reply" },
      { text: "user reply" },
    ], (api) => registerManagedJobHarness(api, started), "tui");

    const owner = h.session.sessionManager.getSessionId();
    await h.session.prompt("start");
    expect(hasActiveJobWait(owner)).toBe(true);

    // Idle abort is a no-op on TUI root.
    await h.session.abort();
    expect(hasActiveJobWait(owner)).toBe(true);
    expect(isJobWakePaused(owner)).toBe(false);

    // Quiet custom message does NOT clear wait.
    await h.session.sendCustomMessage({ customType: "note", content: "quiet note", display: true }, { triggerTurn: false });
    expect(hasActiveJobWait(owner)).toBe(true);
    expect(h.requests).toHaveLength(2);

    // Triggered custom Run enters prepareRequest -> clears wait.
    await h.session.sendCustomMessage({ customType: "ext-run", content: "continue work", display: true }, { triggerTurn: true });
    await expect.poll(() => h.requests.length).toBe(3);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(hasActiveJobWait(owner)).toBe(false);

    // Finish job cleanly.
    finishJob(started[0]!, "completed", `<shell_result job_id="${started[0]}" state="completed"><output>OK</output></shell_result>`);
    await expect.poll(() => h.requests.length).toBe(4);
    await expect.poll(() => h.session.isIdle).toBe(true);
  });

  it.each(["print", "json"] as const)(
    "holds finite root before queue drain so late followUp sees quiet non-target receipt without an extra bare-wait request (%s)",
    async (mode) => {
      // Intent: §5.2 & T9 — while holding an active job_wait in print/json, non-target C finishes quietly,
      // then followUp arrives; the VERY NEXT request must contain [toolResult(wait), receipt(C), user(followUp)]
      // with ZERO intermediate request seeing bare toolResult(wait).
      const started: string[] = [];
      const h = await setup([
        { toolCalls: [{ name: "shell", args: { label: "target-A" } }, { name: "shell", args: { label: "other-C" } }] },
        { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
        { text: "answered follow-up" },
        { text: "handled A" },
      ], (api) => registerManagedJobHarness(api, started), mode);

      const owner = h.session.sessionManager.getSessionId();
      const run = h.session.prompt("initial");
      await expect.poll(() => hasActiveJobWait(owner) && jobRegistry.isWaiting(owner)).toBe(true);
      expect(h.requests).toHaveLength(2);

      // Non-target C finishes while holding -> must NOT wake.
      finishJob(started[1]!, "completed", `<shell_result job_id="${started[1]}" state="completed"><output>QUIET_C</output></shell_result>`);
      await new Promise((r) => setTimeout(r, 25));
      expect(h.requests).toHaveLength(2);
      expect(hasActiveJobWait(owner)).toBe(true);

      // Late followUp arrives during finite-root finishTurn hold!
      await h.session.followUp("what is the status?");
      await expect.poll(() => h.requests.length).toBe(3);
      const req3 = h.requests[2]!;
      const req3Str = requestText(req3);
      expect(req3Str).toContain("QUIET_C");
      expect(req3Str).toContain("what is the status?");
      // Verify the last message in request #3 is the user follow-up (NOT bare toolResult(wait)!).
      const lastMsg = req3.messages.at(-1);
      expect(lastMsg?.role).toBe("user");
      expect(hasActiveJobWait(owner)).toBe(false);

      // Target A finishes -> normal wake in request #4, then clean exit.
      finishJob(started[0]!, "completed", `<shell_result job_id="${started[0]}" state="completed"><output>TARGET_A</output></shell_result>`);
      await run;
      expect(h.requests).toHaveLength(4);
      expect(requestText(h.requests[3]!)).toContain("TARGET_A");
      expect(jobRegistry.isWaiting(owner)).toBe(false);
    },
  );

  it("releases a held finite-root wait on double abort without leaking SIGTERM/SIGHUP listeners (T9)", async () => {
    const beforeSigterm = process.listenerCount("SIGTERM");
    const beforeSighup = process.listenerCount("SIGHUP");
    const started: string[] = [];
    const h = await setup([
      { toolCall: "shell", args: { label: "long" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
    ], (api) => registerManagedJobHarness(api, started), "print");

    const owner = h.session.sessionManager.getSessionId();
    const run = h.session.prompt("go");
    await expect.poll(() => hasActiveJobWait(owner) && jobRegistry.isWaiting(owner)).toBe(true);
    // The active hold installed its process-exit guards before either abort is issued.
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm + 1);
    expect(process.listenerCount("SIGHUP")).toBe(beforeSighup + 1);

    // Intent: both aborts land before the held step unwinds; neither starts a new request or stops the job.
    await Promise.all([h.session.abort(), h.session.abort()]);
    expect(h.requests).toHaveLength(2);
    expect(jobRegistry.get(started[0])?.state).toBe("running");
    await run;
    expect(hasActiveJobWait(owner)).toBe(false);
    expect(jobRegistry.isWaiting(owner)).toBe(false);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
    expect(process.listenerCount("SIGHUP")).toBe(beforeSighup);
  });

  it("releases a held finite-root wait on real runtime dispose and persists the quit receipt (T9)", async () => {
    // Intent: T9 — real runtime disposal must abort a held active wait, persist the quit receipt,
    // and leave no SIGTERM/SIGHUP listener or unfinished-job residue.
    const beforeSigterm = process.listenerCount("SIGTERM");
    const beforeSighup = process.listenerCount("SIGHUP");
    const started: string[] = [];
    const h = await setup([
      { toolCall: "shell", args: { label: "long" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
    ], (api) => registerManagedJobHarness(api, started), "print");
    const owner = h.session.sessionManager.getSessionId();
    const runtime = createDisposalRuntime(h);

    const run = h.session.prompt("go");
    await expect.poll(() => hasActiveJobWait(owner) && jobRegistry.isWaiting(owner)).toBe(true);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm + 1);
    expect(process.listenerCount("SIGHUP")).toBe(beforeSighup + 1);

    // runtime.dispose() aborts the held Run first, then emits real session_shutdown(quit).
    await Promise.all([runtime.dispose(), run]);
    expect(hasActiveJobWait(owner)).toBe(false);
    expect(jobRegistry.isWaiting(owner)).toBe(false);
    expect(hasUnfinishedJobs(owner)).toBe(false);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
    expect(process.listenerCount("SIGHUP")).toBe(beforeSighup);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ endedJobIds: [started[0]], cause: "quit" }) }),
    ]);
  });

  it.each(["print", "tui"] as const)("retires a %s wait safely on direct SDK disposal without a shutdown event", async mode => {
    // Intent: low-level SDK users can dispose without AgentSessionRuntime. The invalidated
    // extension context must not receive late callbacks or retain the selected job.
    const id = newJobId();
    const h = await setup([{ text: "seed" }, { toolCall: "job_wait", args: { ids: [id] } }], piBaseExtension, mode,
      mode === "tui" ? { uiContext: ui => ({ ...ui }) } : {});
    const { session } = h;
    const owner = session.sessionManager.getSessionId();
    await session.prompt("seed");
    const release = gate();
    const stop = vi.fn(async () => { await release.wait; return "stopped"; });
    const job = makeShellJob(owner, owner, id);
    cleanups.unshift(release.open, async () => { detachSession(owner); await stopJobs([id], "model"); });
    startJob(job, { stop });
    session.sessionManager.appendMessage({
      role: "toolResult", toolName: "shell", toolCallId: "started", timestamp: Date.now(), isError: false,
      content: [{ type: "text", text: id }], details: { job: { id, kind: "shell", summary: job.summary } },
    });
    session.refreshContext();
    const run = session.prompt("wait");
    if (mode === "print") await expect.poll(() => jobRegistry.isWaiting(owner)).toBe(true);
    else await run;
    expect(hasActiveJobWait(owner)).toBe(true);
    expect(hasSubagentPermissionHost(owner)).toBe(mode === "tui");
    const dispose = session.dispose;
    const outer = () => dispose.call(session);
    session.dispose = outer;
    session.dispose();
    session.dispose();
    expect(session.dispose).toBe(outer);
    expect(hasSubagentPermissionHost(owner)).toBe(false);
    expect(hasActiveJobWait(owner)).toBe(false);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith("session_closed", "dispose");
    release.open();
    await Promise.all([run, job.ending!.done]);
    expect(jobRegistry.get(id)).toBeUndefined();
    expect(jobRegistry.isWaiting(owner)).toBe(false);
    expect(pendingJobOutcomes(owner).size).toBe(0);
    expect(customEntries(session, JOB_RESULT_MESSAGE)).toEqual([]);
    expect(h.requests).toHaveLength(2);
  });

  it("retries a dropped draft and ignores duplicate receipts after commit (T7)", async () => {
    const started: string[] = [];
    let droppedOnce = false;
    const h = await setup([
      { toolCall: "shell", args: { label: "j1" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
      { text: "got j1" },
    ], (api) => {
      registerManagedJobHarness(api, started);
      api.on("agent_before_settle", () => {
        if (!droppedOnce && started.length === 1 && !hasActiveJobWait(h.session.sessionManager.getSessionId())) {
          droppedOnce = true;
          return { entries: [], continue: false };
        }
      });
    }, "print");

    const owner = h.session.sessionManager.getSessionId();
    const run = h.session.prompt("go");
    await expect.poll(() => hasActiveJobWait(owner) && jobRegistry.isWaiting(owner)).toBe(true);
    finishJob(started[0]!, "completed", `<shell_result job_id="${started[0]}" state="completed"><output>DRAFT_RETRY</output></shell_result>`);
    await run;
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(requestText(h.requests.at(-1)!)).toContain("DRAFT_RETRY");
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(1);

    // Duplicate delivery after commit must not append or wake.
    const countBefore = h.requests.length;
    sendToSession(owner, {
      customType: JOB_RESULT_MESSAGE, text: "DUP", endedJobIds: [started[0]!],
    }, { wake: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.requests).toHaveLength(countBefore);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(1);
  });
});

describe("T10: real subagent runner + adaptChild integration with job_wait, unread, max_turns, and steer rollback", () => {
  async function createChildSession(steps: MultiToolStep[], childIds: string[], roleTools = "[read, shell]") {
    const dir = await mkdtemp(join(tmpdir(), "pi-job-wait-child-"));
    extraDirs.push(dir);
    const cwd = join(dir, "project");
    const agentDir = join(dir, "agent");
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await mkdir(join(agentDir, "agents"), { recursive: true });
    await writeFile(join(cwd, ".pi", "pi-base.json"), JSON.stringify({ yolo: true }));
    await writeFile(join(agentDir, "agents", "worker.md"), `---\nname: worker\ntools: ${roleTools}\n---\nWorker`);
    await writeFile(join(agentDir, "agents", "broken.md"), "---\nname: broken\nmodel: missing/nope\ntools: [read]\n---\nBroken");

    const { session, requests } = await setup(steps, (api) => {
      registerManagedJobHarness(api, childIds);
    }, "tui", { persistedSession: true });

    return { dir, cwd, agentDir, session, requests };
  }

  it.each(["during_hold", "before_turn_end"] as const)(
    "suppresses unread non-target receipts and max_turns=2 reminder during subagent job_wait (%s), then wakes once on target",
    async (c2Timing) => {
      // Intent: T10 — Subagent B starts C1 (target) and C2 (non-target) with max_turns=2, waits on [C1].
      // Whether C2 commits at turn_end (setting adapter unread=true) or arrives while holding,
      // B must NOT reenter or fire max_turns reminder; when C1 finishes, B wakes ONCE seeing both C2 and C1.
      const childJobIds: string[] = [];
      let firedC2BeforeTurnEnd = false;
      const firstTurn = gate();
      const waiting = gate();
      const dir = await mkdtemp(join(tmpdir(), "pi-job-wait-child-"));
      extraDirs.push(dir);
      const cwd = join(dir, "project");
      await mkdir(cwd, { recursive: true });

      const child = await setup([
        {
          toolCalls: [
            { name: "shell", args: { label: "C1-target" } },
            { name: "shell", args: { label: "C2-other" } },
          ],
        },
        { toolCall: "job_wait", getArgs: () => ({ ids: [childJobIds[0]!] }) },
        { text: "SUBAGENT_FINAL_REPORT_WITH_C1_AND_C2" },
      ], (api) => {
        if (c2Timing === "before_turn_end") {
          api.on("turn_end", (event) => {
            if (!firedC2BeforeTurnEnd && event.toolResults.some((tr) => tr.toolName === "job_wait")) {
              firedC2BeforeTurnEnd = true;
              finishJob(childJobIds[1]!, "completed", `<shell_result job_id="${childJobIds[1]}" state="completed"><output>CHILD_C2</output></shell_result>`);
            }
          });
        }
        registerManagedJobHarness(api, childJobIds);
        api.on("turn_end", event => {
          if (event.toolResults.some(result => result.toolName === "shell")) firstTurn.open();
        });
      }, "tui", { persistedSession: true });

      const childSessionId = child.session.sessionManager.getSessionId();
      const factory: SubagentSessionFactory = {
        spawn: async () => adaptChild(child.session, cwd, "worker", async () => {
          await child.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          child.session.dispose();
        }),
        resume: async () => { throw new Error("unused"); },
      };

      const rootId = `root-${newJobId()}`;
      const ctx = {
        cwd,
        sessionManager: { getSessionId: () => rootId, getBranch: () => [], getEntries: () => [] },
      } as never;

      let startedSubagentId: string | undefined;
      let runSettled = false;
      let runPromise!: ReturnType<typeof runSubagent>;
      const offWaiting = jobRegistry.onChange(() => {
        if (jobRegistry.isWaiting(childSessionId) && hasActiveJobWait(childSessionId)) waiting.open();
      });
      // The 500ms idle timer is armed under the fake clock before job_wait clears it.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        // Turn 1 starts C1 and C2 (turns=1); Turn 2 calls job_wait exactly at maxTurns=2.
        // Yielding job_wait must NOT append or consume the reminder; it stays due for the next tool turn.
        runPromise = runSubagent(ctx, {
          agentType: "worker",
          prompt: "coordinate C1 and C2",
          childDepth: 2,
          maxTurns: 2,
          idleTimeoutMs: 500,
          onStarted: (job) => { startedSubagentId = job.id; },
        }, factory);
        void runPromise.then(() => { runSettled = true; }, () => { runSettled = true; });

        await firstTurn.wait;
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        await waiting.wait;
        expect(hasActiveJobWait(childSessionId)).toBe(true);
        expect(jobRegistry.isWaiting(childSessionId)).toBe(true);
        expect(child.requests).toHaveLength(2);
        expect(vi.getTimerCount()).toBe(0);

        // Cross the 500ms threshold on fake time while the selected wait is still active.
        await vi.advanceTimersByTimeAsync(600);
        expect(runSettled).toBe(false);
        expect(child.requests).toHaveLength(2);
        expect(hasActiveJobWait(childSessionId)).toBe(true);
        expect(child.session.messages.some((m) => m.role === "custom" && m.customType === "pi-base-turn-budget")).toBe(false);
      } finally {
        offWaiting();
        vi.useRealTimers();
      }

      if (c2Timing === "during_hold") {
        // Non-target C2 arrives while beforeSettle holds -> buffered quietly in outbox without waking!
        finishJob(childJobIds[1]!, "completed", `<shell_result job_id="${childJobIds[1]}" state="completed"><output>CHILD_C2</output></shell_result>`);
        await expect.poll(() => pendingJobOutcomes(childSessionId).has(childJobIds[1]!)).toBe(true);
      } else {
        // Non-target C2 was committed at turn_end -> unread=true in adapter MUST stay suppressed!
        expect(customEntries(child.session, JOB_RESULT_MESSAGE)).toHaveLength(1);
      }
      // Target C1 finishes -> B wakes ONCE seeing BOTH C2 and C1, and delivers ONE final report!
      finishJob(childJobIds[0]!, "completed", `<shell_result job_id="${childJobIds[0]}" state="completed"><output>CHILD_C1</output></shell_result>`);
      const result = await runPromise;
      expect(startedSubagentId).toBeDefined();
      expect(result.state).toBe("completed");
      expect(result.report).toBe("SUBAGENT_FINAL_REPORT_WITH_C1_AND_C2");
      expect(child.requests).toHaveLength(3);
      const req3Text = requestText(child.requests[2]!);
      expect(req3Text).toContain("CHILD_C2");
      expect(req3Text).toContain("CHILD_C1");
      expect(req3Text).not.toContain("pi-base-turn-budget");
      expect(hasActiveJobWait(childSessionId)).toBe(false);
      jobRegistry.removeForRoot(rootId);
    },
  );

  it("defers max_turns reminder from a yielding job_wait turn to the next normal tool-calling turn", async () => {
    // Intent: T10 — job_wait yielding at turns === maxTurns must neither emit nor consume the soft budget reminder;
    // when the subagent wakes and executes a normal tool on the following turn, the reminder fires there.
    const childJobIds: string[] = [];
    const child = await createChildSession([
      { toolCall: "shell", args: { label: "C1" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [childJobIds[0]!] }) },
      { toolCall: "job_list", args: {} },
      { text: "FINAL_AFTER_DEFERRED_BUDGET_REMINDER" },
    ], childJobIds);

    const childSessionId = child.session.sessionManager.getSessionId();
    const factory: SubagentSessionFactory = {
      spawn: async () => adaptChild(child.session, child.cwd, "worker", async () => {
        await child.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        child.session.dispose();
      }),
      resume: async () => { throw new Error("unused"); },
    };

    const rootId = `root-${newJobId()}`;
    const ctx = {
      cwd: child.cwd,
      sessionManager: { getSessionId: () => rootId, getBranch: () => [], getEntries: () => [] },
    } as never;

    const runPromise = runSubagent(ctx, {
      agentType: "worker",
      prompt: "start C1, wait, then inspect",
      childDepth: 2,
      maxTurns: 2,
    }, factory);

    await expect.poll(() => hasActiveJobWait(childSessionId) && jobRegistry.isWaiting(childSessionId)).toBe(true);
    expect(child.requests).toHaveLength(2);
    expect(child.session.messages.some((m) => m.role === "custom" && m.customType === "pi-base-turn-budget")).toBe(false);

    finishJob(childJobIds[0]!, "completed", `<shell_result job_id="${childJobIds[0]}" state="completed"><output>C1_DONE</output></shell_result>`);
    const result = await runPromise;
    expect(result.state).toBe("completed");
    expect(result.report).toBe("FINAL_AFTER_DEFERRED_BUDGET_REMINDER");
    expect(child.requests).toHaveLength(4);
    // Turn 3 (waking request) did NOT have the reminder yet; Turn 4 (after Turn 3 called job_list) DOES receive it!
    expect(requestText(child.requests[2]!)).not.toContain("turn budget");
    expect(requestText(child.requests[3]!)).toContain("turn budget");
    expect(child.session.messages.filter((m) => m.role === "custom" && m.customType === "pi-base-turn-budget")).toHaveLength(1);
    jobRegistry.removeForRoot(rootId);
  });

  it("preserves subagent wait when a role-switch steer fails cleanly with confirmed rollback, then wakes on target", async () => {
    // Intent: T10 — failed role switch with confirmed rollback must not prematurely consume active job_wait
    // or trigger an extra run on the old role.
    const childJobIds: string[] = [];
    const child = await createChildSession([
      { toolCall: "shell", args: { label: "C1" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [childJobIds[0]!] }) },
      { text: "ORIGINAL_ROLE_FINAL" },
    ], childJobIds);

    const childSessionId = child.session.sessionManager.getSessionId();
    const factory: SubagentSessionFactory = {
      spawn: async () => adaptChild(
        child.session,
        child.cwd,
        "worker",
        async () => {
          await child.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          child.session.dispose();
        },
        async () => ({ ok: false, error: "model unavailable", rollback: "confirmed" }),
      ),
      resume: async () => { throw new Error("unused"); },
    };

    const rootId = `root-${newJobId()}`;
    const ctx = {
      cwd: child.cwd,
      sessionManager: { getSessionId: () => rootId, getBranch: () => [], getEntries: () => [] },
    } as never;

    let subagentJob!: ReturnType<typeof jobRegistry.owned>[number];
    const runPromise = runSubagent(ctx, {
      agentType: "worker",
      prompt: "start C1 and wait",
      childDepth: 2,
      onStarted: (job) => { subagentJob = job; },
    }, factory);

    await expect.poll(() => hasActiveJobWait(childSessionId) && jobRegistry.isWaiting(childSessionId)).toBe(true);
    expect(child.requests).toHaveLength(2);

    // Send a role-switch steer that fails with confirmed rollback.
    const steerQueue = getSteerQueue(subagentJob.id);
    expect(steerQueue).toBeDefined();
    const steerOutcome = await steerQueue!.enqueue("switch now", "broken", 5);
    expect(steerOutcome).toMatchObject({ delivered: false, reason: "failed" });

    // Original wait MUST still be active, with ZERO extra runs on the old role!
    await expect.poll(() => jobRegistry.isWaiting(childSessionId)).toBe(true);
    expect(hasActiveJobWait(childSessionId)).toBe(true);
    expect(child.requests).toHaveLength(2);

    // Finish C1 -> wakes original role once and completes.
    finishJob(childJobIds[0]!, "completed", `<shell_result job_id="${childJobIds[0]}" state="completed"><output>C1_OK</output></shell_result>`);
    const result = await runPromise;
    expect(result.state).toBe("completed");
    expect(result.report).toBe("ORIGINAL_ROLE_FINAL");
    expect(child.requests).toHaveLength(3);
    jobRegistry.removeForRoot(rootId);
  });
});

describe("T11: lifecycle (/tree, reload, shutdown) clears wait cleanly without leaking across branches", () => {
  it("clears wait on /tree navigation (both leaving and keeping branches)", async () => {
    // Intent: T11 — /tree navigation clears the selected wait; keeping the job start leaves the job running,
    // leaving it stops the job. Reload/shutdown isolation is covered by the separate active-wait test below.
    const started: string[] = [];
    const h = await setup([
      { toolCall: "shell", args: { label: "keep-job" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started[0]!] }) },
      { text: "woken after tree keep" },
    ], (api) => registerManagedJobHarness(api, started), "tui", { persistedSession: true });

    const owner = h.session.sessionManager.getSessionId();
    const sm = h.session.sessionManager;
    const beforeStartLeaf = sm.appendCustomMessageEntry("checkpoint", "before-start", true);
    await h.session.prompt("start and wait");
    expect(hasActiveJobWait(owner)).toBe(true);
    const afterStartEntry = sm.getBranch().find((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "shell")!;

    // Navigate to a branch that STILL contains the job's start record -> wait clears, job stays alive, default wake restored.
    await h.session.navigateTree(afterStartEntry.id);
    expect(hasActiveJobWait(owner)).toBe(false);
    expect(jobRegistry.get(started[0]!)?.state).toBe("running");

    // Finish the job -> wakes normally!
    finishJob(started[0]!, "completed", `<shell_result job_id="${started[0]}" state="completed"><output>TREE_KEPT</output></shell_result>`);
    await expect.poll(() => h.requests.length).toBe(3);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(requestText(h.requests[2]!)).toContain("TREE_KEPT");

    // Start another job, wait, then /tree BEFORE its start -> wait clears AND job is stopped by branch_left!
    const started2: string[] = [];
    const h2 = await setup([
      { toolCall: "shell", args: { label: "leave-job" } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [started2[0]!] }) },
    ], (api) => registerManagedJobHarness(api, started2), "tui");
    const owner2 = h2.session.sessionManager.getSessionId();
    const preBranch = h2.session.sessionManager.appendCustomMessageEntry("checkpoint", "pre", true);
    await h2.session.prompt("start and wait 2");
    expect(hasActiveJobWait(owner2)).toBe(true);
    await h2.session.navigateTree(preBranch);
    expect(hasActiveJobWait(owner2)).toBe(false);
    expect(jobRegistry.get(started2[0]!)).toBeUndefined();
    expect(beforeStartLeaf).toBeTruthy();
  });

  it("isolates an active wait across a real reload and shutdown, leaving the other session waiting", async () => {
    // Intent: T11 — real session reload/shutdown on the full pi-base extension must clear only
    // the selected wait of that session, stop its owned job, re-attach cleanly across Pi 1.2+,
    // and never deliver stale wake receipts into another waiting session.
    const gateDir = await mkdtemp(join(tmpdir(), "pi-job-wait-t11-"));
    extraDirs.push(gateDir);
    const gateFileB = join(gateDir, "release-b");
    const startedA: string[] = [];
    const startedB: string[] = [];
    const ownerIds = new Set<string>();
    const cleanupJobs = async () => {
      const ids = [...ownerIds].flatMap((owner) => jobRegistry.owned(owner).map((job) => job.id));
      if (ids.length) await stopJobs(ids, "model");
    };
    cleanups.unshift(cleanupJobs);

    let ownerA = "";
    let ownerB = "";
    const captureNewest = (owner: string, bucket: string[]): string => {
      const next = jobRegistry.owned(owner).find((job) => !bucket.includes(job.id));
      if (!next) throw new Error(`Expected active shell job for ${owner}`);
      bucket.push(next.id);
      return next.id;
    };

    const sleepCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("setTimeout(() => {}, 30000)")}`;
    const waitGateCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `const fs = require("node:fs"); const p = ${JSON.stringify(gateFileB)}; const t = setInterval(() => { if (fs.existsSync(p)) { console.log("B_RESULT"); clearInterval(t); } }, 15);`,
    )}`;

    const hA = await setup([
      { toolCall: "shell", args: { command: sleepCmd, background: true } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [captureNewest(ownerA, startedA)] }) },
      { toolCall: "shell", args: { command: sleepCmd, background: true } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [captureNewest(ownerA, startedA)] }) },
    ], piBaseExtension, "tui", { persistedSession: true });
    const hB = await setup([
      { toolCall: "shell", args: { command: waitGateCmd, background: true } },
      { toolCall: "job_wait", getArgs: () => ({ ids: [captureNewest(ownerB, startedB)] }) },
      { text: "B_WOKE" },
    ], piBaseExtension, "tui");

    ownerA = hA.session.sessionManager.getSessionId();
    ownerB = hB.session.sessionManager.getSessionId();
    ownerIds.add(ownerA);
    ownerIds.add(ownerB);
    await hA.session.prompt("A start");
    await hB.session.prompt("B start");
    await expect.poll(() => hasActiveJobWait(ownerA) && hasActiveJobWait(ownerB)).toBe(true);
    expect(startedA).toHaveLength(1);
    expect(startedB).toHaveLength(1);
    expect(hA.requests).toHaveLength(2);
    expect(hB.requests).toHaveLength(2);

    // Real reload: shutdown(reload) clears A's selected wait and stops its owned job; B stays selected.
    await hA.session.reload();
    expect(hasActiveJobWait(ownerA)).toBe(false);
    expect(jobRegistry.get(startedA[0]!)).toBeUndefined();
    expect(pendingJobOutcomes(ownerA).size).toBe(0);
    expect(hasActiveJobWait(ownerB)).toBe(true);
    expect(hA.requests).toHaveLength(2);
    expect(hB.requests).toHaveLength(2);
    expect(customEntries(hB.session, JOB_RESULT_MESSAGE)).toEqual([]);

    // A stale completion cannot re-wake the outgoing A binding.
    expect(finishJob(startedA[0]!, "completed", `<shell_result job_id="${startedA[0]}" state="completed"><output>STALE_A</output></shell_result>`)).toBe(false);
    expect(hA.requests).toHaveLength(2);
    expect(hasActiveJobWait(ownerB)).toBe(true);

    // A fresh selected wait after reload is independent of the old branch and old job.
    await hA.session.prompt("A restart");
    expect(hasActiveJobWait(ownerA)).toBe(true);
    expect(startedA).toHaveLength(2);
    expect(jobRegistry.get(startedA[1]!)).toBeDefined();
    expect(hA.requests).toHaveLength(4);

    // Real runtime shutdown(quit) clears only A's active wait; B remains waiting.
    await createDisposalRuntime(hA).dispose();
    expect(hasActiveJobWait(ownerA)).toBe(false);
    expect(jobRegistry.get(startedA[1]!)).toBeUndefined();
    expect(hasActiveJobWait(ownerB)).toBe(true);
    expect(hB.requests).toHaveLength(2);
    expect(customEntries(hA.session, JOB_RESULT_MESSAGE).at(-1)).toEqual(
      expect.objectContaining({ details: expect.objectContaining({ endedJobIds: [startedA[1]], cause: "quit" }) }),
    );

    // B's still-live real shell job wakes B exactly once; A's stale callbacks made no request.
    await writeFile(gateFileB, "go\n");
    await expect.poll(() => hB.requests.length, { timeout: 10_000 }).toBe(3);
    await expect.poll(() => hB.session.isIdle, { timeout: 10_000 }).toBe(true);
    expect(hasActiveJobWait(ownerB)).toBe(false);
    expect(requestText(hB.requests[2]!)).toContain("B_RESULT");
    expect(hA.requests).toHaveLength(4);
  });
});
