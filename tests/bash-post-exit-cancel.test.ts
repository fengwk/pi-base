// Intent: post-exit cancellation remains bounded for the shell tool when descendants hold stdio open.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGracefulBashOperations } from "../src/bash-operations.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
// This test models the shell and its streams, not the guardian or its OS pipe.
vi.mock("../src/jobs/guardian.js", () => ({ registerProcessGroup: () => () => undefined }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: spawnMock,
}));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  ...await importOriginal<typeof import("@earendil-works/pi-coding-agent")>(),
  getShellConfig: () => ({ shell: "mock-shell", args: ["-c"] }),
}));

const drain = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

describe.skipIf(process.platform === "win32")("shell post-exit cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    spawnMock.mockReset();
  });

  it.each(["abort", "timeout"])("honors %s even if descendants keep writing after shell exit", async (mode) => {
    // Intent: the leader is gone before cancellation, and the descendant ignores TERM.
    // Continued output must not re-arm the drain timer forever; the pending
    // operation must reject within 100ms while group escalation stays armed.
    const child = Object.assign(new EventEmitter(), {
      pid: 12345,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    spawnMock.mockReturnValue(child);
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    const controller = new AbortController();
    let outcome: string | undefined;
    const pending = createGracefulBashOperations().exec("mock-command", process.cwd(), {
      onData: () => undefined,
      signal: controller.signal,
      ...(mode === "timeout" ? { timeout: 0.15 } : {}),
    }).then(() => { outcome = "resolved"; }, (error: Error) => { outcome = error.message; });
    child.emit("exit", 0);
    try {
      for (let i = 1; i <= 10; i++) {
        vi.advanceTimersByTime(25);
        await drain();
        if (i === 6 && mode === "abort") controller.abort();
        if (!child.stdout.destroyed) child.stdout.write("tick\n");
        await drain();
      }
      expect(outcome).toBe(mode === "abort" ? "aborted" : "timeout:0.15");
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
      expect(killSpy).toHaveBeenCalledWith(-child.pid, "SIGTERM");
      expect(killSpy).not.toHaveBeenCalledWith(-child.pid, "SIGKILL");
      vi.advanceTimersByTime(3000);
      expect(killSpy).toHaveBeenCalledWith(-child.pid, "SIGKILL");
    } finally {
      child.emit("close", 0);
      await pending;
    }
  });
});
