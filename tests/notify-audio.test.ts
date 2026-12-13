import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("scripts/notify.sh");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createPlayerHarness(exits: Record<string, number>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-notify-audio-"));
  dirs.push(dir);
  const log = join(dir, "calls.log");
  writeFileSync(log, "", "utf8");
  const soundFile = join(dir, "sample.wav");
  writeFileSync(soundFile, "RIFF", "utf8");

  for (const [cmd, exitCode] of Object.entries(exits)) {
    const stub = join(dir, cmd);
    writeFileSync(
      stub,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(process.env.AUDIO_LOG, JSON.stringify([path.basename(process.argv[1]), ...process.argv.slice(2)]) + "\\n");
process.exit(${exitCode});
`,
      "utf8",
    );
    chmodSync(stub, 0o755);
  }

  return { dir, log, soundFile };
}

function readCalls(logPath: string): string[][] {
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("notify.sh audio player fallback", () => {
  it.skipIf(process.platform === "win32")("returns the real player exit code from play_with_backend and falls back paplay -> aplay -> ffplay", () => {
    // Intent: reproduce H10 — play_with_backend previously hardcoded `return 0`, preventing
    // fallback to aplay/ffplay when paplay was installed but failed.
    const { dir, log, soundFile } = createPlayerHarness({
      paplay: 7,
      aplay: 1,
      ffplay: 0,
    });

    const directResult = spawnSync(
      "bash",
      ["-c", 'source "$1"; rc=0; play_with_backend paplay "$2" || rc=$?; printf "%d" "$rc"', "bash", script, soundFile],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:/usr/bin:/bin`,
          AUDIO_LOG: log,
          PI_NOTIFY_PULSE_WAKEUP_SLEEP_SEC: "0",
        },
        timeout: 10_000,
      },
    );
    expect(directResult.status).toBe(0);
    expect(directResult.stdout).toBe("7");

    writeFileSync(log, "", "utf8");
    const fallbackResult = spawnSync(
      "bash",
      ["-c", 'source "$1"; play_linux_sound "$2"', "bash", script, soundFile],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:/usr/bin:/bin`,
          AUDIO_LOG: log,
          PI_NOTIFY_PULSE_WAKEUP_SLEEP_SEC: "0",
        },
        timeout: 10_000,
      },
    );
    expect(fallbackResult.status).toBe(0);
    expect(readCalls(log).map((entry) => entry[0])).toEqual(["paplay", "aplay", "ffplay"]);
  });

  it.skipIf(process.platform === "win32")("stops at aplay when paplay fails and aplay succeeds", () => {
    // Intent: fallback must stop on the first working player without invoking subsequent players.
    const { dir, log, soundFile } = createPlayerHarness({
      paplay: 1,
      aplay: 0,
      ffplay: 0,
    });

    const result = spawnSync(
      "bash",
      ["-c", 'source "$1"; play_linux_sound "$2"', "bash", script, soundFile],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:/usr/bin:/bin`,
          AUDIO_LOG: log,
          PI_NOTIFY_PULSE_WAKEUP_SLEEP_SEC: "0",
        },
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(0);
    expect(readCalls(log).map((entry) => entry[0])).toEqual(["paplay", "aplay"]);
  });

  it.skipIf(process.platform === "win32")("still sends the desktop notification when all audio players fail", () => {
    // Intent: audio playback is best-effort; failing every backend must return non-zero from
    // play_linux_sound yet never block notify-send delivery.
    const { dir, log } = createPlayerHarness({
      paplay: 1,
      aplay: 1,
      ffplay: 1,
      "notify-send": 0,
    });

    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:/usr/bin:/bin`,
        AUDIO_LOG: log,
        PI_NOTIFY_KIND: "permission.requested",
        PI_NOTIFY_PROJECT: "demo",
        PI_NOTIFY_SESSION_ID: "s1",
        PI_NOTIFY_SESSION_TITLE: "Task",
        PI_NOTIFY_PULSE_WAKEUP_SLEEP_SEC: "0",
        PI_NOTIFY_SESSION_TYPE: "x11",
        PI_NOTIFY_CURRENT_DESKTOP: "i3",
        PI_NOTIFY_DESKTOP_SESSION: "i3",
        PI_NOTIFY_TMUX_PANE: "",
        TMUX_PANE: "",
        TMUX: "",
        PI_NOTIFY_WINDOW_ID: "",
        WINDOWID: "",
        WINDOW_ID: "",
        ALACRITTY_WINDOW_ID: "",
        WSL_DISTRO_NAME: "",
      },
      timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const commands = readCalls(log).map((entry) => entry[0]);
    expect(commands).toEqual(["paplay", "aplay", "ffplay", "notify-send"]);
  });
});
