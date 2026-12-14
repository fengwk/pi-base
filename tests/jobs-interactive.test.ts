import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { AgentSessionRuntime, initTheme, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import piBaseExtension from "../index.js";
import { finishJob, startJob, stopJobs } from "../src/jobs/control.js";
import { detachSession, pendingJobOutcomes } from "../src/jobs/delivery.js";
import { registerJobSupport } from "../src/jobs/index.js";
import { JOB_RESULT_MESSAGE, readBranchJobRecords } from "../src/jobs/records.js";
import { hasUnfinishedJobs, jobRegistry, type JobOutcome } from "../src/jobs/registry.js";
import { observePiSessions } from "../src/pi-session.js";
import { reloadRuntimePiBaseSettings } from "../src/runtime-settings.js";
import { DEPTH_ENTRY } from "../src/subagent/depth.js";
import { makeShellJob, registerManagedJobHarness } from "./support/managed-jobs.js";
import { cleanups, customEntries, gate, setup, type Harness, type MultiToolStep } from "./support/offline-session.js";

observePiSessions();
initTheme("dark", false);
afterEach(() => { reloadRuntimePiBaseSettings(); });

const jobTools = ["job_list", "job_cancel"] as const;
const owner = (h: Harness) => h.session.sessionManager.getSessionId();
const transcript = (h: Harness, index: number) => JSON.stringify(h.requests[index]!.messages);
const shell = (label: string) => ({ name: "shell", args: { label } });
const finish = (id: string, marker: string, outcome: Exclude<JobOutcome, "cancelled"> = "completed") => {
  expect(finishJob(id, outcome, `<shell_result job_id="${id}" state="${outcome}"><output>${marker}</output></shell_result>`)).toBe(true);
};

// Synchronize on the internal before-settle hold; nothing in the script asks the model to wait.
function nativeHold(h: Harness) {
  const ready = gate();
  const check = () => { if (jobRegistry.isWaiting(owner(h))) ready.open(); };
  const off = jobRegistry.onChange(check);
  cleanups.push(off);
  check();
  return ready.wait.finally(off);
}

async function expectIdleAfter(h: Harness, requests: number, timeout = 2_000) {
  await expect.poll(() => ({ requests: h.requests.length, idle: h.session.isIdle }), { timeout }).toEqual({ requests, idle: true });
}

function disposeRuntime(h: Harness) {
  const { modelRuntime, resourceLoader, settingsManager, sessionManager } = h.session;
  const cwd = sessionManager.getCwd();
  return new AgentSessionRuntime(h.session, {
    cwd, agentDir: join(cwd, "..", "agent"), modelRuntime, resourceLoader, settingsManager, diagnostics: [],
  }, async () => { throw new Error("runtime creation is not used by dispose"); }).dispose();
}

describe("job tool policy", () => {
  const starters = [[false, false], [false, true], [true, false], [true, true]] as const;
  const exclusions = [[], ["job_list"], ["job_cancel"], [...jobTools]];
  const cases = starters.flatMap(([hasShell, hasTask]) => exclusions.map(excluded => ({ hasShell, hasTask, excluded })));

  it.each(cases)("T2 exposes the available job tools (shell=$hasShell task=$hasTask excluded=$excluded)", async ({ hasShell, hasTask, excluded }) => {
    // Intent: each exclusion is independent of the role allowlist and does not remove delivery guidance.
    const h = await setup([{ text: "ok" }], api => {
      api.on("session_start", async (_event, ctx) => {
        const dir = join(ctx.cwd, "..", "agent", "agents");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "worker.md"), "---\nname: worker\ntools: [read]\n---\nWorker");
        const tools = hasShell ? "[read, shell]" : "[read]";
        const subagents = hasTask ? "\nsubagents: [worker]" : "";
        await writeFile(join(dir, "role.md"), `---\nname: role\ntools: ${tools}${subagents}\n---\nRole`);
      });
      const register = api.registerTool.bind(api);
      const spy = vi.spyOn(api, "registerTool").mockImplementation(tool => {
        if (!excluded.includes(tool.name)) register(tool);
      });
      try { piBaseExtension(api); } finally { spy.mockRestore(); }
    }, "tui");

    await h.session.prompt("/agent role");
    await h.session.prompt("check");
    const messages = h.requests[0]!.messages;
    const tools = getCurrentTools(messages);
    const hasStarter = hasShell || hasTask;
    const expected = ["read", ...(hasShell ? ["shell"] : []), ...(hasTask ? ["task"] : []),
      ...jobTools.filter(name => hasStarter && !excluded.includes(name))];
    expect(tools.map(tool => tool.name).sort()).toEqual(expected.sort());
    expect(h.session.getActiveToolNames()).not.toContain("job_wait");
    const rules = getCurrentSystemMessage(messages)?.sections?.rules ?? "";
    expect(rules.includes("<system_reminder>")).toBe(hasStarter);
    expect(rules.includes("While waiting for required managed job results")).toBe(hasStarter);
    expect(rules).not.toContain("job_wait");
    expect(rules.includes("Job cancellation is unavailable in this session.")).toBe(hasStarter && excluded.includes("job_cancel"));
    if (hasShell) expect(tools.find(tool => tool.name === "shell")!.description).not.toContain("`job_cancel`");
    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });

  it("T2 denies direct and nested job_cancel after mid-run setActiveTools removal", async () => {
    // Intent: a model retry or ctx.executeTool cannot rederive a revoked tool inside execution.
    const args = { ids: ["jb_fake"] };
    let nested: { isError: boolean; text: string } | undefined;
    const h = await setup([
      { toolCall: "noop" }, { toolCall: "job_cancel", args }, { toolCall: "nested_probe" }, { text: "done" },
    ], api => {
      piBaseExtension(api);
      api.registerTool({
        name: "nested_probe", label: "Probe", description: "Check nested cancellation authorization", parameters: Type.Object({}),
        async execute(_id, _params, _signal, _update, ctx) {
          try {
            const result = await ctx.executeTool("job_cancel", args);
            nested = { isError: result.isError === true, text: JSON.stringify(result.result.content) };
          } catch (error) {
            nested = { isError: true, text: String(error) };
          }
          return { content: [{ type: "text", text: "checked" }], details: {} };
        },
      });
      api.on("tool_execution_end", event => {
        if (event.toolName === "noop") api.setActiveTools(api.getActiveTools().filter(name => name !== "job_cancel"));
      });
    }, "tui");

    await h.session.prompt("drop cancel then call it");
    expect(getCurrentTools(h.requests[0]!.messages).map(tool => tool.name)).toContain("job_cancel");
    const names = getCurrentTools(h.requests[1]!.messages).map(tool => tool.name);
    expect(names).not.toContain("job_cancel");
    expect(names).toContain("job_list");
    const direct = h.session.messages.find(message => message.role === "toolResult" && message.toolName === "job_cancel");
    const denied = /not found|not allowed|unknown tool/i;
    expect(direct).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringMatching(denied) })] });
    expect(nested).toMatchObject({ isError: true, text: expect.stringMatching(denied) });
    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });

  it.each(["allow", "ask", "deny", { "*": "deny" }] as const)("T3 fails closed on real execution with permission.jobs=%j", async legacy => {
    // Intent: a legacy policy blocks execution with migration guidance rather than falling back to allow.
    const errors: unknown[] = [];
    const h = await setup([{ toolCall: "job_list" }, { text: "after" }], api => {
      api.on("session_start", async (_event, ctx) => {
        const dir = join(ctx.cwd, ".pi");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "pi-base.json"), JSON.stringify({ permission: { jobs: legacy } }));
        reloadRuntimePiBaseSettings();
      });
      piBaseExtension(api);
    }, "tui", { onExtensionError: error => errors.push(error) });
    await h.session.prompt("try list");
    const result = h.session.messages.find(message => message.role === "toolResult" && message.toolName === "job_list");
    expect(result).toMatchObject({ isError: true });
    const content = result && "content" in result ? JSON.stringify(result.content) : "";
    expect(content).toContain("permission.jobs");
    expect(content).toContain("job_list");
    expect(errors.length).toBeGreaterThan(0);
    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });
});

describe("natural job delivery", () => {
  it.each(["tui", "rpc"] as const)("accepts another user prompt before a natural result wakes %s", async mode => {
    // Intent: a plain reply yields control immediately, without waiting for a live job or disabling its wake.
    const ids: string[] = [];
    const h = await setup([
      { toolCall: "shell" }, { text: "background started" }, { text: "answered user" }, { text: "handled result" },
    ], api => registerManagedJobHarness(api, ids), mode);
    await h.session.prompt("start a job");
    expect(h.session.isIdle).toBe(true);
    expect(jobRegistry.isWaiting(owner(h))).toBe(false);
    expect(jobRegistry.get(ids[0]!)?.state).toBe("running");
    await h.session.prompt("separate user question");
    expect(h.requests).toHaveLength(3);
    expect(transcript(h, 2)).toContain("separate user question");
    expect(jobRegistry.get(ids[0]!)?.state).toBe("running");
    finish(ids[0]!, "INTERACTIVE_RESULT");
    await expectIdleAfter(h, 4);
    expect(transcript(h, 3)).toContain("INTERACTIVE_RESULT");
  });

  const modes = ["tui", "rpc", "print", "json", "subagent"] as const;
  const timings = ["before delivery turn_end", "after delivery turn_end", "after reply"] as const;
  const outcomes = ["failed", "timed_out", "completed", "completed"] as const;
  const matrix = modes.flatMap(mode => timings.flatMap(timing => [false, true].map(reverse => ({ mode, timing, reverse }))));

  it.each(matrix)("T6 batches mixed results in $mode ($timing, reversed=$reverse)", async ({ mode, timing, reverse }) => {
    // Intent: all natural outcomes reach one request. A receipt that starts an idle run can follow the receipts flushed during startup.
    const ids: string[] = [];
    const order = reverse ? [3, 2, 1, 0] : [0, 1, 2, 3];
    const complete = () => { for (const index of order) finish(ids[index]!, `MIXED_${index}_RESULT`, outcomes[index]!); };
    const h = await setup([
      { toolCalls: outcomes.map((_, i) => shell(`job-${i}`)) }, { text: "jobs started" }, { text: "handled batch" },
    ], api => {
      const atReply = () => api.on("turn_end", ({ message }) => {
        if (message.role === "assistant" && message.content.some(part => part.type === "text" && part.text === "jobs started")) complete();
      });
      if (timing === "before delivery turn_end") atReply();
      registerManagedJobHarness(api, ids);
      if (timing === "after delivery turn_end") atReply();
    }, mode === "subagent" ? "tui" : mode);
    if (mode === "subagent") h.session.sessionManager.appendCustomEntry(DEPTH_ENTRY, { depth: 2 });

    const run = h.session.prompt("start jobs");
    const holdsAtSettle = mode === "print" || mode === "json" || mode === "subagent";
    if (timing === "after reply") {
      if (holdsAtSettle) {
        await nativeHold(h);
        expect(h.session.isIdle).toBe(false);
      } else {
        await run;
        expect(h.session.isIdle).toBe(true);
        expect(jobRegistry.isWaiting(owner(h))).toBe(false);
      }
      expect(h.requests).toHaveLength(2);
      complete();
    }
    await run;
    await expectIdleAfter(h, 3);
    const seen = transcript(h, 2).match(/MIXED_\d_RESULT/g);
    const expected = order.map(index => `MIXED_${index}_RESULT`);
    if (timing === "after reply" && !holdsAtSettle) expect(seen?.sort()).toEqual(expected.sort());
    else expect(seen).toEqual(expected);
    const records = readBranchJobRecords(h.session.sessionManager.getBranch());
    expect(ids.map(id => records.outcomes.get(id))).toEqual(outcomes);
    expect(hasUnfinishedJobs(owner(h))).toBe(false);
    expect(jobRegistry.isWaiting(owner(h))).toBe(false);
  });

  it("T6 delivers a quiet stop with the following natural result without an extra wake", async () => {
    // Intent: a quiet user stop neither wakes by itself nor suppresses another job's natural wake.
    const ids: string[] = [];
    const h = await setup([
      { toolCalls: [shell("stop"), shell("finish")] }, { text: "jobs started" }, { text: "handled result" },
    ], api => {
      api.on("turn_end", async ({ message }) => {
        if (message.role !== "assistant" || !message.content.some(part => part.type === "text" && part.text === "jobs started")) return;
        await stopJobs([ids[0]!], "user", "jobs_panel");
        finish(ids[1]!, "NATURAL_AFTER_STOP");
      });
      registerManagedJobHarness(api, ids);
    }, "tui");
    await h.session.prompt("start jobs");
    await expectIdleAfter(h, 3);
    expect(transcript(h, 2)).toContain("NATURAL_AFTER_STOP");
    const records = readBranchJobRecords(h.session.sessionManager.getBranch());
    expect(ids.map(id => records.outcomes.get(id))).toEqual(["cancelled", "completed"]);
  });

  it("T6 wakes once for a same-boundary burst of 100 natural results", async () => {
    // Intent: all 100 bodies reach one request and each receipt is committed once.
    const ids: string[] = [];
    const h = await setup([
      { toolCalls: Array.from({ length: 100 }, (_, i) => shell(`burst-${i}`)) }, { text: "started" }, { text: "handled burst" },
    ], api => registerManagedJobHarness(api, ids), "tui");
    await h.session.prompt("start burst");
    expect(ids).toHaveLength(100);
    ids.forEach((id, i) => finish(id, `BURST_${i}_RESULT`));
    await expectIdleAfter(h, 3);
    expect(transcript(h, 2).match(/BURST_\d+_RESULT/g)?.sort()).toEqual(ids.map((_, i) => `BURST_${i}_RESULT`).sort());
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toHaveLength(100);
  });

  it("T6 persists ten successive wake rounds in reopened JSONL", async () => {
    // Intent: each distinct idle boundary wakes once and commits each job's receipt exactly once.
    const ids: string[] = [];
    const steps: MultiToolStep[] = [
      { toolCalls: Array.from({ length: 10 }, (_, i) => shell(`round-${i}`)) }, { text: "started" },
      ...Array.from({ length: 10 }, (_, i) => ({ text: `handled ${i}` })),
    ];
    const h = await setup(steps, api => registerManagedJobHarness(api, ids), "tui", { persistedSession: true });
    await h.session.prompt("start rounds");
    expect(ids).toHaveLength(10);
    for (const [i, id] of ids.entries()) {
      finish(id, `ROUND_${i}_RESULT`);
      await expectIdleAfter(h, 3 + i);
      expect(transcript(h, 2 + i)).toContain(`ROUND_${i}_RESULT`);
    }
    const branch = SessionManager.open(h.session.sessionFile!).getBranch();
    const receiptIds = branch.flatMap(entry => entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE
      ? (entry.details as { endedJobIds: string[] }).endedJobIds : []);
    expect(receiptIds).toEqual(ids);
    const records = readBranchJobRecords(branch);
    expect(ids.map(id => records.outcomes.get(id))).toEqual(ids.map(() => "completed"));
  });
});

describe("job lifecycle", () => {
  it.each(["print", "tui"] as const)("T9 double SDK disposal claims a %s job only once", async mode => {
    // Intent: synchronous raw dispose releases native holds and rejects late delivery even without session_shutdown.
    const release = gate();
    const stop = vi.fn(async () => { await release.wait; return "stopped"; });
    let job!: ReturnType<typeof makeShellJob>;
    const h = await setup([{ toolCall: "shell" }, { text: "started" }], api => {
      registerJobSupport(api);
      api.registerTool({
        name: "shell", label: "Shell", description: "Start a controlled job", parameters: Type.Object({}),
        async execute(_id, _params, _signal, _update, ctx) {
          const id = ctx.sessionManager.getSessionId();
          job = makeShellJob(id, id);
          startJob(job, { stop });
          cleanups.unshift(async () => {
            release.open();
            detachSession(id);
            await stopJobs([job.id], "model");
            jobRegistry.removeForRoot(id);
          });
          return { content: [{ type: "text", text: job.id }], details: { job: { id: job.id, kind: job.kind, summary: job.summary } } };
        },
      });
    }, mode);
    const beforeSignal = [process.listenerCount("SIGTERM"), process.listenerCount("SIGHUP")];
    const run = h.session.prompt("start job");
    if (mode === "print") {
      await nativeHold(h);
      expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGHUP")]).toEqual(beforeSignal.map(n => n + 1));
    } else await run;

    const dispose = h.session.dispose;
    const outer = () => dispose.call(h.session);
    h.session.dispose = outer;
    h.session.dispose();
    h.session.dispose();
    expect(h.session.dispose).toBe(outer);
    expect(stop).toHaveBeenCalledExactlyOnceWith("session_closed", "dispose");
    release.open();
    await Promise.all([run, job.ending!.done]);
    expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGHUP")]).toEqual(beforeSignal);
    expect(jobRegistry.isWaiting(owner(h))).toBe(false);
    expect(jobRegistry.get(job.id)).toBeUndefined();
    expect(pendingJobOutcomes(owner(h)).size).toBe(0);
    expect(customEntries(h.session, JOB_RESULT_MESSAGE)).toEqual([]);
    expect(h.requests).toHaveLength(2);
  });

  it("T11 a job retained by /tree can still deliver on the selected branch", async () => {
    // Intent: navigation keeps the start record and its future wake; lifecycle tests cover stopping the discarded branch.
    const ids: string[] = [];
    const h = await setup([
      { toolCall: "shell" }, { text: "started" }, { text: "handled result on selected branch" },
    ], api => registerManagedJobHarness(api, ids), "tui", { persistedSession: true });
    await h.session.prompt("start job");
    const manager = h.session.sessionManager;
    const start = manager.getBranch().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "shell");
    expect(start).toBeDefined();
    const result = await h.session.navigateTree(start!.id, { summarize: false });
    expect(result.cancelled).toBe(false);
    expect(jobRegistry.get(ids[0]!)?.state).toBe("running");
    finish(ids[0]!, "TREE_KEPT");
    await expectIdleAfter(h, 3);
    expect(transcript(h, 2)).toContain("TREE_KEPT");
    expect(readBranchJobRecords(manager.getBranch()).outcomes.get(ids[0]!)).toBe("completed");
  });

  it("T11 real full-extension reload and quit leave another session's job and wake intact", async () => {
    // Intent: exercise the real shell and SDK reload/shutdown; stale A callbacks may not affect B.
    const starts = (steps: MultiToolStep[], probe: (api: ExtensionAPI) => void = piBaseExtension) =>
      setup(steps, probe, "tui", { persistedSession: true });
    const node = (script: string, ...args: string[]) => [process.execPath, "-e", script, ...args]
      .map(arg => `'${arg.replace(/'/g, `'\\''`)}'`).join(" ");
    const background = (command: string) => ({ toolCall: "shell", args: { command, background: true } });
    const held = background(node("setTimeout(() => {}, 30_000);"));
    let dirB!: string;
    const a = await starts([held, { text: "A started" }, held, { text: "A restarted" }]);
    const b = await starts([
      { toolCall: "shell", getArgs: () => background(node(
        `const fs = require('node:fs'); const [dir, file] = process.argv.slice(1);
         let done = false;
         const ready = () => { if (!done && fs.existsSync(file)) { done = true; watcher.close(); console.log('B_RESULT'); } };
         const watcher = fs.watch(dir, ready); ready();`, dirB, join(dirB, "release"),
      )).args }, { text: "B started" }, { text: "B handled result" },
    ], api => {
      api.on("session_start", (_event, ctx) => { dirB = ctx.cwd; });
      piBaseExtension(api);
    });
    cleanups.unshift(async () => {
      await stopJobs([a, b].flatMap(h => jobRegistry.owned(owner(h)).map(job => job.id)), "model");
    });

    await a.session.prompt("A start");
    await b.session.prompt("B start");
    const [oldA] = jobRegistry.owned(owner(a));
    const [jobB] = jobRegistry.owned(owner(b));
    expect(oldA?.state).toBe("running");
    expect(jobB?.state).toBe("running");
    await a.session.reload();
    expect(jobRegistry.get(oldA!.id)).toBeUndefined();
    expect(pendingJobOutcomes(owner(a)).size).toBe(0);
    expect(finishJob(oldA!.id, "completed", "STALE_A")).toBe(false);
    expect(jobRegistry.get(jobB!.id)?.state).toBe("running");
    expect(customEntries(b.session, JOB_RESULT_MESSAGE)).toEqual([]);
    expect(a.requests).toHaveLength(2);
    expect(b.requests).toHaveLength(2);

    await a.session.prompt("A restart");
    const [newA] = jobRegistry.owned(owner(a));
    expect(newA?.state).toBe("running");
    expect(newA!.id).not.toBe(oldA!.id);
    await disposeRuntime(a);
    expect(jobRegistry.get(newA!.id)).toBeUndefined();
    expect(customEntries(a.session, JOB_RESULT_MESSAGE).at(-1)).toMatchObject({ details: { endedJobIds: [newA!.id], cause: "quit" } });
    expect(jobRegistry.get(jobB!.id)?.state).toBe("running");
    expect(b.requests).toHaveLength(2);

    await writeFile(join(dirB, "release"), "go\n");
    await expectIdleAfter(b, 3, 10_000);
    expect(transcript(b, 2)).toContain("B_RESULT");
    expect(transcript(b, 2)).not.toContain("STALE_A");
    expect(customEntries(b.session, JOB_RESULT_MESSAGE)).toMatchObject([{ details: { endedJobIds: [jobB!.id] } }]);
    expect(a.requests).toHaveLength(4);
  }, 15_000);
});
