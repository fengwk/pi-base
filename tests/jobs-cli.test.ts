import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import { readJobStart } from "../src/jobs/records.js";
import manifest from "../package.json";

const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const provider = fileURLToPath(new URL("./fixtures/jobs-cli-provider.mjs", import.meta.url));
const timeout = 35000;

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function until(label: string, ready: () => boolean, ms = 10000) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error(`Timeout: ${label}`);
    await delay(20);
  }
}

let root: string;
let project: string;
let session: string;
let child: ChildProcessWithoutNullStreams;
let closed: boolean;
let output: string;
let errors: string;
const file = (name: string) => join(project, name);
function worker(tag = "") {
  const pidFile = tag ? `worker-${tag}.pid` : "worker.pid";
  if (!existsSync(file(pidFile))) return;
  const pid = Number(readFileSync(file(pidFile), "utf8"));
  if (Number.isSafeInteger(pid) && pid > 1) return pid;
}

beforeEach(() => {
  expect(VERSION).toBe(manifest.devDependencies["@earendil-works/pi-coding-agent"]);
  root = mkdtempSync(join(tmpdir(), "jobs-cli-"));
  project = join(root, "project");
  session = join(root, "session.jsonl");
  for (const dir of [project, join(root, "agent"), join(root, "tmp")]) mkdirSync(dir);
  copyFileSync(new URL("./fixtures/jobs-cli-worker.mjs", import.meta.url), file("worker.mjs"));
  writeFileSync(join(root, "agent/settings.json"), JSON.stringify({
    // Skip the first-run overlay that otherwise consumes Esc. Allow compact on a tiny transcript.
    radiusIntroShown: true, compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false },
    // Child sessions discover pi-base independently of the CLI's explicit -e.
    extensions: [extension],
  }));
});

function launch(mode: "print" | "json" | "rpc" | "tui", scenario = "hold", tuiMode?: "regular" | "fullscreen") {
  const args = [process.execPath, cli, "--offline", "--no-extensions", "--no-mcp", "--approve",
    "-e", extension, "-e", provider, "--model", "jobs-local/fixture", "--session", session];
  if (tuiMode) args.push("--tui-mode", tuiMode);
  if (scenario === "tui-task") args.push("--agent", "parent");
  if (mode === "rpc" || mode === "json") args.push("--mode", mode);
  if (mode === "print") args.push("--print");
  if (mode !== "rpc") args.push("begin");
  // util-linux script provides the PTY required by Pi; exec makes the CLI its direct child.
  // Keep both the expanded reply and the later receipt in the viewport.
  const size = scenario === "tui-task" ? "stty rows 48 cols 120 && " : "";
  const command = mode === "tui"
    ? ["/usr/bin/script", "-qec", `${size}exec ${args.map(s => `'${s.replaceAll("'", "'\\''")}'`).join(" ")}`, "/dev/null"]
    : args;
  output = errors = "";
  closed = false;
  child = spawn(command[0], command.slice(1), {
    cwd: project, timeout: 25000, killSignal: mode === "tui" ? "SIGTERM" : "SIGKILL",
    env: { HOME: root, TMPDIR: join(root, "tmp"), PI_CODING_AGENT_DIR: join(root, "agent"),
      PATH: process.env.PATH, TERM: "xterm-256color", JOBS_SCENARIO: scenario },
  });
  child.on("error", error => { errors += error.message; });
  child.on("close", () => { closed = true; });
  child.stdin.on("error", error => { errors += error.message; });
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  if (mode === "rpc") send("prompt");
  else if (mode !== "tui") child.stdin.end();
}

function send(type: string, message = "begin", id = type) {
  child.stdin.write(JSON.stringify({ type, id, message }) + "\n");
}

async function wait(label: string, condition: () => boolean) {
  try {
    await until(label, () => {
      if (condition()) return true;
      if (closed) throw new Error(`CLI exited before ${label}`);
      return false;
    });
  } catch (error) { throw new Error(`${error}\n${errors}\n${output.slice(-1200)}`); }
}

async function ready(marker: string) {
  await wait(marker, () => existsSync(file(marker)) && !!worker());
  expect(alive(worker()!)).toBe(true);
}

async function exit(code: number | null = 0, signal: NodeJS.Signals | null = null) {
  await wait("CLI close", () => closed);
  expect(child.signalCode, errors).toBe(signal);
  expect(child.exitCode, errors).toBe(code);
  expect(errors).not.toContain("Extension error");
}

function records(kind: "shell" | "detached" = "shell") {
  const branch = SessionManager.open(session).getBranch();
  const start = branch.find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "shell");
  const job = start?.type === "message" && start.message.role === "toolResult" ? readJobStart(start.message.details) : undefined;
  expect(job?.kind).toBe(kind);
  const custom = branch.filter(entry => entry.type === "custom_message");
  const assistants = branch.filter(e => e.type === "message" && e.message.role === "assistant");
  return { job: job!, id: job!.id, assistants, results: custom.filter(e => e.customType === "pi-base-job-result"),
    reminders: custom.filter(e => e.customType === "pi-base-job-reminder") };
}

function jobStarts() {
  return SessionManager.open(session).getBranch()
    .flatMap(e => {
      if (e.type !== "message" || e.message.role !== "toolResult" || e.message.toolName !== "shell") return [];
      const start = readJobStart(e.message.details);
      return start ? [{ id: start.id, call: e.message.toolCallId }] : [];
    });
}

async function runTwoJobs(mode: Parameters<typeof launch>[0], tuiMode?: "regular" | "fullscreen") {
  const finite = mode === "print" || mode === "json";
  launch(mode, "two-jobs", tuiMode);
  if (mode === "rpc") await response("prompt");
  // Finite hosts enter internal keepalive; interactive hosts settle the text turn.
  const initial = finite ? "holding" : "settled-2";
  await wait(`${initial} and both workers`, () => existsSync(file(initial)) && !!worker("a") && !!worker("b"));
  const starts = jobStarts();
  expect(starts.map(start => start.call).sort()).toEqual(["launch-a", "launch-b"]);
  const aId = starts.find(start => start.call === "launch-a")!.id;
  const bId = starts.find(start => start.call === "launch-b")!.id;
  expect(aId).not.toBe(bId);
  if (mode === "rpc") {
    await wait("RPC jobs status", () => output.split("\n").some(line => {
      try {
        const event = JSON.parse(line);
        if (event.type !== "extension_ui_request" || event.method !== "setStatus" || event.statusKey !== "pi-base:jobs" || !event.statusText) return false;
        const status = JSON.parse(event.statusText);
        return status.v === 1 && status.jobs.some((job: { id: string }) => job.id === aId)
          && status.jobs.some((job: { id: string }) => job.id === bId);
      } catch { return false; }
    }));
  }
  const receiptPainted = (id: string) => output.split("\n").some(line =>
    line.includes("[completed ·") && line.includes(`jb_…${id.slice(-6)}]`));
  const bothAlive = () => {
    expect(alive(worker("a")!)).toBe(true);
    expect(alive(worker("b")!)).toBe(true);
  };
  expect(records().results).toEqual([]);
  bothAlive();
  expect(existsSync(file("request-3"))).toBe(false);

  if (!finite) {
    // A new user turn succeeds before releasing either worker, without dispatching again.
    if (mode === "rpc") {
      send("prompt", "nextprompt", "followup");
      await response("followup");
    } else {
      await wait("initial answer painted", () => output.includes("JOBS_STARTED"));
      await tuiPrompt("nextprompt");
    }
    await wait("follow-up settlement", () => existsSync(file("settled-3")));
    expect(readFileSync(file("request-3"), "utf8")).toContain("nextprompt");
    expect(jobStarts()).toEqual(starts);
    expect(records().results).toEqual([]);
    bothAlive();
  }

  const aCall = finite ? 3 : 4;
  const bCall = aCall + 1;
  const receipt = (id: string, tag: string) => ({ content: expect.stringContaining(`WORKER_${tag}_FINISHED`),
    details: { endedJobIds: [id], jobs: [{ id, outcome: "completed" }] } });
  expect(existsSync(file(`request-${aCall}`))).toBe(false);
  writeFileSync(file("release-a"), "");
  const afterA = finite ? `holding-${aCall}` : `settled-${aCall}`;
  await wait(`worker A exit and ${afterA}`, () => !alive(worker("a")!) && existsSync(file(afterA)));
  if (mode === "tui") {
    await wait("A receipt and answer painted", () => receiptPainted(aId) && output.includes("ANSWER_A"));
  }
  expect(records().results).toMatchObject([receipt(aId, "A")]);
  const aRequest = readFileSync(file(`request-${aCall}`), "utf8");
  expect(aRequest.match(/WORKER_A_FINISHED/g)).toHaveLength(1);
  expect(aRequest).not.toContain("WORKER_B_FINISHED");
  expect(existsSync(file(`request-${bCall}`))).toBe(false);
  expect(closed).toBe(false);
  expect(alive(worker("b")!)).toBe(true);

  writeFileSync(file("release-b"), "");
  if (!finite) {
    await wait("B settlement", () => existsSync(file(`settled-${bCall}`)));
    if (mode === "tui") {
      await wait("B receipt and answer painted", () => receiptPainted(bId) && output.includes("ANSWER_B"));
      child.stdin.write("\x04");
    } else child.stdin.end();
  }
  await exit();
  if (mode === "rpc") {
    expect(output.split("\n").some(line => {
      try {
        const event = JSON.parse(line);
        return event.type === "extension_ui_request" && event.method === "setStatus"
          && event.statusKey === "pi-base:jobs" && event.statusText === undefined;
      } catch { return false; }
    })).toBe(true);
  }
  expect(alive(worker("b")!)).toBe(false);
  expect(output).toContain("ANSWER_B");
  const bRequest = readFileSync(file(`request-${bCall}`), "utf8");
  expect(bRequest.match(/WORKER_A_FINISHED/g)).toHaveLength(1);
  expect(bRequest.match(/WORKER_B_FINISHED/g)).toHaveLength(1);
  expect(existsSync(file(`request-${bCall + 1}`))).toBe(false);
  expect(jobStarts()).toEqual(starts);
  const { assistants, results } = records();
  expect(results).toMatchObject([receipt(aId, "A"), receipt(bId, "B")]);
  expect(assistants).toMatchObject([
    { message: { stopReason: "toolUse", content: ["a", "b"].map(tag => ({ type: "toolCall", name: "shell", id: `launch-${tag}` })) } },
    ...["JOBS_STARTED", ...(!finite ? ["FOLLOWUP_ANSWER"] : []), "ANSWER_A", "ANSWER_B"]
      .map(text => ({ message: { stopReason: "stop", content: [{ type: "text", text }] } })),
  ]);
}

async function cancelled(reason: string, cause: string) {
  await until("worker exit", () => !alive(worker()!));
  await until("cancellation receipt", () => records().results.length > 0);
  const { id, results } = records();
  expect(results).toMatchObject([{ details: { endedJobIds: [id], reason, cause, jobs: [{ id, outcome: "cancelled" }] } }]);
}

async function rpc(command: "abort" | "compact") {
  await response("prompt");
  send(command);
  await response(command);
}

async function tuiPrompt(text: string) {
  child.stdin.write(text);
  await wait("editor", () => output.includes(text));
  child.stdin.write("\r");
}

function naturalReceipt() {
  const { id, results } = records();
  expect(results).toMatchObject([{ content: expect.stringContaining("WORKER_FINISHED"),
    details: { endedJobIds: [id], jobs: [{ id, outcome: "completed" }] } }]);
  expect(results[0].details).not.toHaveProperty("reason");
  expect(results[0].details).not.toHaveProperty("cause");
}

async function finish(mode: "rpc" | "tui", nextCall: number, interrupted = false) {
  expect(alive(worker()!)).toBe(true);
  expect(records().results).toEqual([]);
  writeFileSync(file("release"), "");
  await wait("worker completion", () => !alive(worker()!) && records().results.length > 0);
  naturalReceipt();
  // Intent: quiet delivery paints the receipt without previewing output or waking the model.
  if (mode === "tui") {
    await wait("shell receipt", () => output.includes("[completed ·") && output.includes(records().id.slice(-6)));
    expect(output).not.toContain("WORKER_FINISHED");
  }
  if (interrupted) {
    // A racing automatic wake would consume this request number without the user prompt.
    expect(existsSync(file(`request-${nextCall}`))).toBe(false);
    if (mode === "rpc") {
      send("prompt", "readresult", "followup");
      await response("followup");
    } else await tuiPrompt("readresult");
  }
  await wait("final settlement", () => existsSync(file(`settled-${nextCall}`)));
  const request = readFileSync(file(`request-${nextCall}`), "utf8");
  expect(request).toContain("WORKER_FINISHED");
  if (interrupted) expect(request).toContain("readresult");
  if (mode === "rpc") child.stdin.end();
  else child.stdin.write("\x04");
  await exit();
  expect(existsSync(file(`request-${nextCall + 1}`))).toBe(false);
  expect(records().assistants.at(-1)).toMatchObject({ message: { content: [{ text: "FINAL_ANSWER" }] } });
  naturalReceipt();
}

afterEach(async () => {
  try {
    if (child && !closed) {
      child.kill("SIGTERM");
      await until("cleanup", () => closed, 3000).catch(() => child.kill("SIGKILL"));
      await until("close", () => closed, 2000);
    }
  } finally {
    try {
      for (const tag of ["", "a", "b"]) {
        const pid = project && worker(tag);
        if (pid && alive(pid)) {
          try { process.kill(pid, "SIGKILL"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
          await until(`worker${tag ? `-${tag}` : ""} cleanup`, () => !alive(pid), 2000);
        }
      }
    } finally {
      if (root) rmSync(root, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")("Pi CLI managed jobs", () => {
  // Intent: finite modes stay alive until the real worker result reaches a final model turn.
  it.each(["print", "json"] as const)("%s waits for the result", async mode => {
    launch(mode);
    await ready("holding");
    expect(records().results).toEqual([]);
    writeFileSync(file("release"), "");
    await exit();
    expect(output).toContain("FINAL_ANSWER");
    const { id, results, assistants } = records();
    expect(assistants.at(-1)).toMatchObject({ message: { content: [{ text: "FINAL_ANSWER" }] } });
    expect(results).toMatchObject([{ details: { endedJobIds: [id], jobs: [{ id, outcome: "completed" }] } }]);
    expect(alive(worker()!)).toBe(false);
  }, timeout);

  // Intent: natural text settlement leaves interactive input free and finite hosts alive.
  // Each worker wakes the model once with its own receipt, without interrupting the other worker.
  it.each([
    ["print", "print", undefined],
    ["json", "json", undefined],
    ["RPC", "rpc", undefined],
    ["TUI regular", "tui", "regular"],
    ["TUI fullscreen", "tui", "fullscreen"],
  ] as const)("%s handles two independent job completions after a text reply", async (_name, mode, tuiMode) => {
    await runTwoJobs(mode, tuiMode);
  }, timeout);

  // Intent: actual signals during hold release the CLI without another model turn.
  it.each(["SIGTERM", "SIGHUP"] as const)("handles %s while holding", async signal => {
    launch("json");
    await ready("holding");
    expect(child.kill(signal)).toBe(true);
    await exit(signal === "SIGTERM" ? 143 : 129);
    await cancelled("session_closed", "quit");
    expect(records().assistants).toHaveLength(2);
  }, timeout);

  // Intent: abrupt host death leaves a start but no receipt; two reopens consume it exactly once.
  it("guardian stops the worker and restart reconciles the lost job", async () => {
    launch("print");
    await ready("holding");
    const { id } = records();
    expect(child.kill("SIGKILL")).toBe(true);
    await exit(null, "SIGKILL");
    await until("guardian cleanup", () => !alive(worker()!));
    for (let i = 0; i < 2; i++) {
      // Intent: the first reopen shows the missing job in the TUI, the second must not add it again.
      const tui = i === 0 && process.platform === "linux" && existsSync("/usr/bin/script");
      launch(tui ? "tui" : "print", "resume");
      if (tui) {
        await wait("reopened with missing result", () => output.includes("REOPENED") && output.includes("shell, untracked"));
        expect(output).toContain("Session reopened");
        expect(output).toContain(id.slice(-6));
        child.stdin.write("\x04");
      }
      await exit();
      expect(output).toContain("REOPENED");
      expect(records()).toMatchObject({ id, results: [], reminders: [{ details: { endedJobIds: [id] },
        content: expect.stringContaining(`${id} shell, untracked`) }] });
    }
  }, timeout);

  // Intent: interrupt the stream, not the registered job; only a real user prompt resumes the root.
  it("RPC abort during a run", async () => {
    launch("rpc", "active");
    await ready("active");
    await rpc("abort");
    await ready("aborted-2");
    await finish("rpc", 3, true);
  }, timeout);

  // Intent: foreground work belongs to the interrupted run and must exit without release.
  it("RPC abort stops a foreground command", async () => {
    launch("rpc", "foreground");
    await ready("worker.pid");
    await rpc("abort");
    await wait("foreground abort", () => existsSync(file("aborted-1")) && !alive(worker()!));
    child.stdin.end();
    await exit();
    expect(existsSync(file("request-2"))).toBe(false);
  }, timeout);

  // Intent: the terminal Escape binding must reach a live foreground tool, not just a model stream.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI Esc stops a foreground command", async () => {
    launch("tui", "foreground");
    await ready("worker.pid");
    child.stdin.write("\x1b");
    await wait("foreground Escape", () => existsSync(file("aborted-1")) && !alive(worker()!));
    child.stdin.write("\x04");
    await exit();
    expect(existsSync(file("request-2"))).toBe(false);
  }, timeout);

  // Intent: a registered detach survives interruption and can finish independently.
  it("RPC abort preserves a detached process", async () => {
    launch("rpc", "detach");
    await ready("active");
    const { job } = records("detached");
    expect(job.pid).toBe(worker());
    await rpc("abort");
    await ready("aborted-2");
    writeFileSync(file("release"), "");
    await wait("detach exit", () => !alive(worker()!));
    expect(readFileSync(job.outputPath!, "utf8")).toContain("WORKER_FINISHED");
    expect(records("detached").results).toEqual([]);
    child.stdin.end();
    await exit();
  }, timeout);

  // Intent: idle Esc keeps background work running but pauses automatic delivery until a real user prompt.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI idle Esc pauses automatic wake until user input", async () => {
    launch("tui", "tui-idle");
    await ready("settled-2");
    child.stdin.write("\x1b");
    await wait("idle Esc", () => existsSync(file("escape")));
    await finish("tui", 3, true);
  }, timeout);

  // Intent: Esc closing an overlay must reach the panel instead of pausing idle automatic delivery.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI jobs-panel Esc close keeps automatic wake", async () => {
    launch("tui", "tui-idle");
    await ready("settled-2");
    child.stdin.write("/jobs");
    await wait("jobs command", () => output.includes("/jobs"));
    child.stdin.write("\r");
    await wait("jobs panel", () => output.includes("X stop all jobs"));
    output = "";
    child.stdin.write("\x1b");
    await wait("editor restored after panel close", () => output.includes("~/project") && !output.includes("X stop all jobs"));
    await finish("tui", 3);
  }, timeout);

  // Intent: Esc during a later prompt settles it as aborted and leaves a quiet receipt.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI active Esc", async () => {
    launch("tui", "tui");
    await ready("settled-2");
    await tuiPrompt("nextprompt");
    await ready("active");
    expect(readFileSync(file("request-3"), "utf8")).toContain("nextprompt");
    child.stdin.write("\x1b");
    await wait("active Esc", () => existsSync(file("active-escape")));
    await ready("aborted-3");
    await finish("tui", 4, true);
  }, timeout);

  // Intent: the root transcript shows the child's report separately from the expanded tool acknowledgment.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI expands the task reply and the delivered job result", async () => {
    const agents = join(root, "agent/agents");
    mkdirSync(agents);
    writeFileSync(join(agents, "parent.md"), "---\nname: parent\nsubagents: [worker]\n---\nDelegate once.\n");
    writeFileSync(join(agents, "worker.md"), "---\nname: worker\ntools: []\n---\nReport findings.\n");
    launch("tui", "tui-task");
    await wait("agent processed the report", () => output.includes("FINAL_ANSWER"));
    expect(output).toContain("dispatched worker");
    expect(output).toContain("worker · Verify sample");
    expect(output).not.toContain("CHILD_REPORT");
    expect(output).not.toContain("Dispatched ");
    expect(output).not.toContain("LAST_DETAIL");
    const saved = readFileSync(session, "utf8");
    output = "";
    child.stdin.write("\x0f"); // Ctrl+O
    await wait("expanded reply and receipt", () => output.includes("Dispatched ") && output.includes("LAST_DETAIL"));
    expect(output).toContain("CHILD_REPORT");
    expect(output).toContain("Check fixture");
    expect(output).not.toContain("<system_reminder>");
    output = "";
    child.stdin.write("\x0f");
    await wait("collapsed receipt", () => output.includes("worker · Verify sample"));
    expect(output).not.toContain("CHILD_REPORT");
    expect(readFileSync(session, "utf8")).toBe(saved);
    child.stdin.write("\x04");
    await exit();
    // Intent: replay reads the saved messages, not the completed job's runtime state.
    launch("tui", "resume");
    await wait("restored transcript", () => output.includes("REOPENED") && output.includes("worker · Verify sample"));
    expect(output).not.toContain("CHILD_REPORT");
    expect(output).toContain("dispatched worker");
    child.stdin.write("\x04");
    await exit();
  }, timeout);

  // Intent: exercise Pi's real overlay focus, modal return, selected command, quiet stop and editor restoration.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI /jobs confirms, opens and stops a background command", async () => {
    launch("tui", "tui");
    await ready("settled-2");
    child.stdin.write("/jobs");
    await wait("jobs command", () => output.includes("/jobs"));
    child.stdin.write("\r");
    await wait("jobs panel", () => output.includes("X stop all jobs"));
    child.stdin.write("X");
    await wait("confirmation", () => output.includes("Stop all jobs?"));
    output = "";
    child.stdin.write("\x1b");
    await wait("jobs focus restored", () => output.includes("X stop all jobs"));
    expect(alive(worker()!)).toBe(true);
    child.stdin.write("\r");
    await wait("command panel", () => output.includes("output (live)"));
    child.stdin.write("x");
    await cancelled("user", "jobs_panel");
    await wait("final command state", () => output.includes("cancelled"));
    // The receipt can already be visible above the overlay. Wait for the covered footer to repaint
    // before sending Ctrl+D, or Pi can read the two keys as one escape sequence.
    const beforeClose = output.length;
    child.stdin.write("\x1b");
    await wait("editor restored", () => output.slice(beforeClose).includes("~/project") && output.includes("[stopped ·"));
    expect(records().assistants).toHaveLength(2);
    child.stdin.write("\x04");
    await exit();
  }, timeout);

  // Intent: confirmed panel Stop all pauses root wake immediately, stops jobs, and only writes quiet records.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI /jobs stop all pauses automatic wake until user input", async () => {
    launch("tui", "tui-idle");
    await ready("settled-2");
    child.stdin.write("/jobs");
    await wait("jobs command", () => output.includes("/jobs"));
    child.stdin.write("\r");
    await wait("jobs panel", () => output.includes("X stop all jobs"));
    child.stdin.write("X");
    await wait("stop-all confirmation", () => output.includes("Stop all jobs?"));
    child.stdin.write("\r");
    await cancelled("user", "jobs_panel");
    await delay(300);
    expect(existsSync(file("request-3"))).toBe(false);
    expect(records().assistants).toHaveLength(2);
    output = "";
    child.stdin.write("\x1b");
    await wait("panel closed after stop-all", () => output.includes("~/project"));
    await tuiPrompt("afterstop");
    await wait("post-stop user turn", () => existsSync(file("settled-3")));
    expect(readFileSync(file("request-3"), "utf8")).toContain("afterstop");
    expect(records().results).toHaveLength(1);
    child.stdin.write("\x04");
    await exit();
  }, timeout);

  // Intent: the compaction repaint keeps the snapshot; reopening shows why the same job ended.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI shows the compaction snapshot and shutdown receipt on reopen", async () => {
    launch("tui", "tui-idle");
    await ready("settled-2");
    const { id } = records();
    await tuiPrompt("/compact");
    await wait("compaction and snapshot", () => output.includes("Compacted from") && output.includes("Jobs at compaction"));
    expect(output).toContain("[1 job]");
    expect(output).not.toContain(`${id} shell, running`);
    expect(records().reminders).toEqual([]);
    output = "";
    child.stdin.write("\x0f");
    // Expanding the compaction summary can push the snapshot above the default 24-row viewport.
    await wait("expanded output", () => output.includes("Tool output: expanded"));
    child.stdin.write("\x1b[5~"); // PageUp
    await wait("expanded snapshot", () => output.includes(`${id} shell, running`));
    child.stdin.write("\x04");
    await exit();
    await cancelled("session_closed", "quit");
    launch("tui", "resume");
    await wait("replayed shutdown receipt", () => output.includes("REOPENED") && output.includes("stop requested on exit"));
    expect(output).not.toContain("untracked");
    expect(records().reminders).toEqual([]);
    child.stdin.write("\x04");
    await exit();
  }, timeout);

  // Intent: forking after the start shows a notice before input, then commits one reminder in the fork.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI fork explains which jobs will not report", async () => {
    launch("tui", "tui-idle");
    await ready("settled-2");
    const { id } = records();
    await tuiPrompt("forkpoint");
    await ready("settled-3");
    await tuiPrompt("/fork");
    await wait("fork picker", () => output.includes("Fork from Message"));
    child.stdin.write("\r");
    await wait("stop before fork", () => output.includes("Stop background jobs?"));
    output = "";
    child.stdin.write("\r");
    await wait("fork notification", () => output.includes("Forked to new session") && output.includes("not inherited"));
    expect(output).toContain(id.slice(-6));
    expect(output).toContain("forked from another session");
    await cancelled("session_closed", "fork");
    expect(records().reminders).toEqual([]);
    output = "";
    child.stdin.write("\r"); // Submit the prefilled fork prompt.
    await wait("committed reminder", () => output.includes("[1 not inherited]") && existsSync(file("fork-request")));
    const request = readFileSync(file("fork-request"), "utf8");
    expect(request.split(`${id} shell, not inherited`)).toHaveLength(2);
    child.stdin.write("\x04");
    await exit();
  }, timeout);

  // Intent: idle RPC abort pauses automatic delivery without stopping the background job.
  it("idle RPC abort pauses wake until a new user prompt", async () => {
    launch("rpc", "idle");
    await ready("settled-2");
    await rpc("abort");
    await finish("rpc", 3, true);
  }, timeout);

  // Intent: manual compact preserves wake even when Pi first aborts an active stream.
  it.each(["idle", "active"])("RPC compact preserves wake while %s", async scenario => {
    launch("rpc", scenario);
    await ready(scenario === "active" ? "active" : "settled-2");
    await rpc("compact");
    if (scenario === "active") await ready("aborted-2");
    await finish("rpc", 4);
  }, timeout);
});

async function response(id: string) {
  const find = () => output.split("\n").slice(0, -1).map(line => JSON.parse(line) as { id?: string }).find(e => e.id === id);
  await wait(`RPC ${id}`, () => !!find());
  expect(find()).toMatchObject({ type: "response", success: true });
}
