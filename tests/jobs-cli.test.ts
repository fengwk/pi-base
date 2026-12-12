import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import { readJobStart } from "../src/jobs/records.js";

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
function worker() {
  if (!existsSync(file("worker.pid"))) return;
  const pid = Number(readFileSync(file("worker.pid"), "utf8"));
  if (Number.isSafeInteger(pid) && pid > 1) return pid;
}

beforeEach(() => {
  expect(VERSION).toBe("1.9.1");
  root = mkdtempSync(join(tmpdir(), "jobs-cli-"));
  project = join(root, "project");
  session = join(root, "session.jsonl");
  for (const dir of [project, join(root, "agent"), join(root, "tmp")]) mkdirSync(dir);
  copyFileSync(new URL("./fixtures/jobs-cli-worker.mjs", import.meta.url), file("worker.mjs"));
  writeFileSync(join(root, "agent/settings.json"), JSON.stringify({
    // Skip the first-run overlay that otherwise consumes Esc. Allow compact on a tiny transcript.
    radiusIntroShown: true, compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false },
  }));
});

function launch(mode: "print" | "json" | "rpc" | "tui", scenario = "hold") {
  const args = [process.execPath, cli, "--offline", "--no-extensions", "--no-mcp", "--approve",
    "-e", extension, "-e", provider, "--model", "jobs-local/fixture", "--session", session];
  if (mode === "rpc" || mode === "json") args.push("--mode", mode);
  if (mode === "print") args.push("--print");
  if (mode !== "rpc") args.push("begin");
  // util-linux script provides the PTY required by Pi; exec makes the CLI its direct child.
  const command = mode === "tui"
    ? ["/usr/bin/script", "-qec", `exec ${args.map(s => `'${s.replaceAll("'", "'\\''")}'`).join(" ")}`, "/dev/null"]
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

function send(type: string) {
  child.stdin.write(JSON.stringify({ type, id: type, message: "begin" }) + "\n");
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

function records() {
  const branch = SessionManager.open(session).getBranch();
  const start = branch.find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "shell");
  const job = start?.type === "message" && start.message.role === "toolResult" ? readJobStart(start.message.details) : undefined;
  expect(job?.kind).toBe("shell");
  const custom = branch.filter(entry => entry.type === "custom_message");
  const assistants = branch.filter(e => e.type === "message" && e.message.role === "assistant");
  return { id: job!.id, assistants, results: custom.filter(e => e.customType === "pi-base-job-result"),
    reminders: custom.filter(e => e.customType === "pi-base-job-reminder") };
}

async function cancelled(reason: string, cause: string) {
  await until("worker exit", () => !alive(worker()!));
  await until("cancellation receipt", () => records().results.length > 0);
  const { id, results } = records();
  expect(results).toMatchObject([{ details: { endedJobIds: [id], reason, cause, jobs: [{ id, outcome: "cancelled" }] } }]);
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
      const pid = project && worker();
      if (pid && alive(pid)) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        await until("worker cleanup", () => !alive(pid), 2000);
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
      launch("print", "resume");
      await exit();
      expect(output).toContain("REOPENED");
      expect(records()).toMatchObject({ id, results: [], reminders: [{ details: { endedJobIds: [id] },
        content: expect.stringContaining("unexpected exit") }] });
    }
  }, timeout);

  // Intent: explicit RPC abort of an active stream cancels its already registered job.
  it("RPC abort during a run", async () => {
    launch("rpc", "active");
    await ready("active");
    send("abort");
    await response("abort");
    await cancelled("user", "turn_aborted");
    child.stdin.end();
    await exit();
  }, timeout);

  // Intent: idle Esc leaves the job alone; active Esc must abort the next run and stop it.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI idle and active Esc", async () => {
    launch("tui", "tui");
    await ready("settled");
    child.stdin.write("\x1b");
    await wait("idle Esc", () => existsSync(file("escape")));
    child.stdin.write("nextprompt");
    await wait("editor", () => output.includes("nextprompt"));
    child.stdin.write("\r");
    await ready("active");
    expect(records().results).toEqual([]);
    expect(readFileSync(file("active"), "utf8")).toContain("nextprompt");
    child.stdin.write("\x1b");
    await wait("active Esc", () => existsSync(file("active-escape")));
    await cancelled("user", "turn_aborted");
    child.stdin.write("\x04");
    await exit();
  }, timeout);

  // Intent: exercise Pi's real overlay focus, modal return, selected command, quiet stop and editor restoration.
  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/script"))("TUI /jobs confirms, opens and stops a background command", async () => {
    launch("tui", "tui");
    await ready("settled");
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
    child.stdin.write("\x1b");
    await wait("editor restored", () => output.includes("you stopped 1 job"));
    expect(records().assistants).toHaveLength(2);
    child.stdin.write("\x04");
    await exit();
  }, timeout);

  // Intent: pin the Pi 1.9.1 host limitation, NOT the desired waiting-state cancellation contract (T28).
  it("Pi 1.9.1 host probe: idle RPC abort does not expose a cancellation event", async () => {
    launch("rpc", "idle");
    await ready("settled");
    send("abort");
    await response("abort");
    expect(alive(worker()!)).toBe(true);
    expect(records().results).toEqual([]);
    writeFileSync(file("release"), "");
    await wait("natural completion after idle abort", () => output.includes("FINAL_ANSWER"));
    child.stdin.end();
    await exit();
    expect(records().results).toMatchObject([{ details: { jobs: [{ outcome: "completed" }] } }]);
  }, timeout);

  // Intent: internal abort used by compact is not a user cancellation.
  it("RPC compact preserves waiting jobs", async () => {
    launch("rpc", "idle");
    await ready("settled");
    send("compact");
    await response("compact");
    expect(alive(worker()!)).toBe(true);
    writeFileSync(file("release"), "");
    await wait("post-compact result", () => output.includes("FINAL_ANSWER"));
    child.stdin.end();
    await exit();
    expect(records().results).toMatchObject([{ details: { jobs: [{ outcome: "completed" }] } }]);
    expect(alive(worker()!)).toBe(false);
  }, timeout);
});

async function response(id: string) {
  const find = () => output.split("\n").slice(0, -1).map(line => JSON.parse(line) as { id?: string }).find(e => e.id === id);
  await wait(`RPC ${id}`, () => !!find());
  expect(find()).toMatchObject({ type: "response", success: true });
}
