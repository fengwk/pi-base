// Intent: process-group termination remains the safety contract for shell and other command wrappers.
import { once } from "node:events";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { createGracefulTerminator } from "../src/process-termination.js";

describe("createGracefulTerminator", () => {
  it("lets child processes handle SIGTERM before a force kill", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-base-term-"));
    const markerPath = join(root, "marker.txt");
    const command = `MARKER=${JSON.stringify(markerPath)}; trap 'printf term > "$MARKER"; exit 0' TERM; while true; do :; done`;
    const child = spawn("bash", ["-c", command], { stdio: "ignore" });
    const terminator = createGracefulTerminator(child, { forceKillAfterMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 50));

    terminator.terminate();
    await once(child, "close");
    terminator.cleanup();

    await expect(readFile(markerPath, "utf8")).resolves.toBe("term");
  });

  it("sends SIGTERM once, force-kills later, and cleanup cancels pending force kill", async () => {
    // Intent: the terminator's idempotence and delayed hard-kill behavior are
    // the safety contract used by grep/find/shell wrappers.
    vi.useFakeTimers();
    try {
      class FakeChild extends EventEmitter {
        pid = 12345;
        killedSignals: string[] = [];
        kill(signal?: NodeJS.Signals) {
          this.killedSignals.push(String(signal));
          return true;
        }
      }
      const child = new FakeChild();
      const terminator = createGracefulTerminator(child as any, { forceKillAfterMs: 50 });

      terminator.terminate();
      terminator.terminate();
      expect(terminator.isTerminating()).toBe(true);
      expect(child.killedSignals).toEqual(["SIGTERM"]);

      await vi.advanceTimersByTimeAsync(49);
      expect(child.killedSignals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(child.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);

      const cleanupChild = new FakeChild();
      const cleanupTerminator = createGracefulTerminator(cleanupChild as any, { forceKillAfterMs: 50 });
      cleanupTerminator.terminate();
      cleanupTerminator.cleanup();
      await vi.advanceTimersByTimeAsync(100);
      expect(cleanupChild.killedSignals).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("keeps process-tree escalation armed after the leader exits", async () => {
    // Intent: a detached shell can exit before descendants that ignored SIGTERM,
    // so leader exit and caller cleanup must not cancel the process-group SIGKILL.
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      class FakeChild extends EventEmitter {
        pid = 12345;
        kill() {
          return true;
        }
      }
      const child = new FakeChild();
      const terminator = createGracefulTerminator(child as any, { killTree: true, forceKillAfterMs: 50 });

      terminator.terminate();
      child.emit("exit", 0);
      terminator.cleanup();
      await vi.advanceTimersByTimeAsync(50);

      expect(killSpy).toHaveBeenCalledWith(-child.pid, "SIGTERM");
      expect(killSpy).toHaveBeenCalledWith(-child.pid, "SIGKILL");
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("starts graceful group termination after the leader already exited", async () => {
    // A shell may exit before cancellation while its descendants keep inherited
    // pipes open. The surviving group still needs TERM and later escalation.
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const child = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn(() => true) });
      const terminator = createGracefulTerminator(child as any, { killTree: true, forceKillAfterMs: 50 });
      child.emit("exit", 0);
      terminator.terminate();
      terminator.cleanup();
      expect(killSpy).toHaveBeenCalledWith(-child.pid, "SIGTERM");
      await vi.advanceTimersByTimeAsync(50);
      expect(killSpy).toHaveBeenCalledWith(-child.pid, "SIGKILL");
      expect(child.kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("does not re-arm termination for a vanished post-exit group", () => {
    // Avoid arming a delayed kill after both the leader and its group are gone.
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    try {
      const child = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn(() => true) });
      const terminator = createGracefulTerminator(child as any, { killTree: true });
      child.emit("exit", 0);
      terminator.terminate();
      terminator.cleanup();
      expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
      expect(child.kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not signal a child that already exited", () => {
    // Intent: late cancellation after process exit must be a no-op and must not
    // resurrect a force-kill timer.
    vi.useFakeTimers();
    try {
      class FakeChild extends EventEmitter {
        killedSignals: string[] = [];
        kill(signal?: NodeJS.Signals) {
          this.killedSignals.push(String(signal));
          return true;
        }
      }
      const child = new FakeChild();
      const terminator = createGracefulTerminator(child as any, { forceKillAfterMs: 50 });
      child.emit("exit", 0);

      terminator.terminate();

      expect(child.killedSignals).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
