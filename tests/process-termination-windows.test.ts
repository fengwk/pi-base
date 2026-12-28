import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stopSelectedJobs } from "../src/jobs/control.js";
import * as delivery from "../src/jobs/delivery.js";
import { startBackgroundShell } from "../src/jobs/shell-jobs.js";

const childProcessMock = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawn: childProcessMock.spawn,
}));

const { createGracefulTerminator } = await import("../src/process-termination.js");

class FakeChild extends EventEmitter {
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killedSignals: string[] = [];
  unref = vi.fn();

  kill(signal?: NodeJS.Signals) {
    this.killedSignals.push(String(signal));
    return true;
  }
}

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T> | T): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    if (descriptor) {
      Object.defineProperty(process, "platform", descriptor);
    }
  }
}

describe("managed job termination on Windows", () => {
  it.each(["gone", "escalate", "error"])("requires evidence from taskkill for a %s leader", async scenario => {
    // Intent: the root PID may disappear while descendants survive. Require a successful /T invocation.
    await withPlatform("win32", async () => {
      const { terminateGroup } = await import("../src/jobs/termination.js");
      vi.useFakeTimers();
      let running = scenario === "escalate";
      const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        expect([pid, signal]).toEqual([4242, 0]);
        if (!running) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      });
      childProcessMock.spawn.mockImplementation((_cmd: string, args: string[]) => {
        const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
        const force = args.includes("/F");
        if (force) running = false;
        Promise.resolve().then(() => killer.emit("exit", force || scenario === "gone" ? 0 : 1));
        return killer;
      });
      try {
        const stop = terminateGroup(4242);
        const result = scenario === "error" ? expect(stop).rejects.toThrow(/taskkill failed/) : expect(stop).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(3000);
        await result;
        const args = childProcessMock.spawn.mock.calls.map(([command, flags]) => [command, ...flags]);
        expect(args).toEqual([["taskkill", "/T", "/PID", "4242"],
          ...(scenario === "escalate" ? [["taskkill", "/F", "/T", "/PID", "4242"]] : [])]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        probe.mockRestore();
        childProcessMock.spawn.mockReset();
        vi.useRealTimers();
      }
    });
  });

  it("reports tree-level failure when escalated taskkill /F /T also fails", async () => {
    // Intent: if soft and forced taskkill both fail while the tree survives, terminateGroup must reject at the deadline without claiming confirmation.
    await withPlatform("win32", async () => {
      const { terminateGroup } = await import("../src/jobs/termination.js");
      vi.useFakeTimers();
      const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        expect([pid, signal]).toEqual([4242, 0]);
        return true;
      });
      childProcessMock.spawn.mockImplementation(() => {
        const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
        Promise.resolve().then(() => killer.emit("exit", 1));
        return killer;
      });
      try {
        const stop = terminateGroup(4242);
        const rejected = expect(stop).rejects.toThrow(/taskkill failed for PID 4242 \(exit 1\)/);
        await vi.advanceTimersByTimeAsync(5_050);
        await rejected;
        const args = childProcessMock.spawn.mock.calls.map(([command, flags]) => [command, ...flags]);
        expect(args).toEqual([
          ["taskkill", "/T", "/PID", "4242"],
          ["taskkill", "/F", "/T", "/PID", "4242"],
        ]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        probe.mockRestore();
        childProcessMock.spawn.mockReset();
        vi.useRealTimers();
      }
    });
  });

  it("does not treat taskkill exit 128 or mid-cleanup leader disappearance as tree shutdown", async () => {
    // Intent: taskkill exit 128 is neither the target's exit code nor proof that descendants stopped, and vanishing mid-cleanup must not target a reused PID with /F.
    const { terminateGroup } = await withPlatform("win32", () => import("../src/jobs/termination.js"));
    await withPlatform("win32", async () => {
      vi.useFakeTimers();
      let running = true;
      const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        expect([pid, signal]).toEqual([4242, 0]);
        if (!running) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      });
      childProcessMock.spawn.mockImplementation(() => {
        const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
        Promise.resolve().then(() => {
          running = false; // leader disappears while soft taskkill fails with 128
          killer.emit("exit", 128);
        });
        return killer;
      });
      try {
        const stop = terminateGroup(4242);
        const rejected = expect(stop).rejects.toThrow(/taskkill failed for PID 4242 \(exit 128\)/);
        await vi.advanceTimersByTimeAsync(3_500);
        await rejected;
        const args = childProcessMock.spawn.mock.calls.map(([command, flags]) => [command, ...flags]);
        expect(args).toEqual([["taskkill", "/T", "/PID", "4242"]]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        probe.mockRestore();
        childProcessMock.spawn.mockReset();
        vi.useRealTimers();
      }
    });
  });

  it("covers Windows shell exit before claim, exit after claim before cleanup (128), and confirmed quit without POSIX shortcut", async () => {
    // Intent: observed natural exits win before claim; post-claim disappearance preserves the first intent with unconfirmed cleanup instead of blaming exit 128; Windows quit confirms tree shutdown rather than deferring to a nonexistent POSIX guardian.
    const cwd = await mkdtemp(join(tmpdir(), "win-shell-jobs-"));
    const send = vi.spyOn(delivery, "sendToSession");
    const originalTmp = process.env.TMPDIR;
    process.env.TMPDIR = cwd;
    try {
      await withPlatform("win32", async () => {
        // 1. Exited before claim -> natural outcome wins, taskkill is never spawned.
        const earlyChild = new FakeChild();
        earlyChild.pid = 5001;
        const { details: { job: earlyJob } } = await startBackgroundShell({
          command: "echo early", cwd, ownerSessionId: "win-owner", rootSessionId: "win-owner",
          spawnCommand: () => { queueMicrotask(() => earlyChild.emit("spawn")); return earlyChild as any; },
        });
        earlyChild.exitCode = 7;
        const [earlyEnd] = await stopSelectedJobs([earlyJob.id], "model");
        expect(earlyEnd).toMatchObject({ id: earlyJob.id, outcome: "failed", won: false, cleanup: "not_required" });
        expect(childProcessMock.spawn).not.toHaveBeenCalled();

        // 2. Claimed first, then leader disappears before taskkill -> taskkill 128 yields unconfirmed, not exit_code=128.
        const postClaimChild = new FakeChild();
        postClaimChild.pid = 5002;
        const probe = vi.spyOn(process, "kill").mockImplementation(() => {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        });
        childProcessMock.spawn.mockImplementation(() => {
          const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
          queueMicrotask(() => killer.emit("exit", 128));
          return killer;
        });
        try {
          const { details: { job: postClaimJob } } = await startBackgroundShell({
            command: "echo race", cwd, ownerSessionId: "win-owner", rootSessionId: "win-owner",
            spawnCommand: () => { queueMicrotask(() => postClaimChild.emit("spawn")); return postClaimChild as any; },
          });
          const [postClaimEnd] = await stopSelectedJobs([postClaimJob.id], "user", "jobs_panel");
          expect(postClaimEnd).toMatchObject({ id: postClaimJob.id, intent: { kind: "cancel", by: "user", cause: "jobs_panel" }, outcome: "unknown", cleanup: "unconfirmed" });
          const receipt = send.mock.calls.at(-1)?.[1];
          expect(receipt?.text).toContain('state="unknown"');
          expect(receipt?.text).not.toContain('state="failed"');
          expect(receipt?.text).toContain("taskkill failed for PID 5002 (exit 128)");
          expect(receipt?.text).not.toContain('exit_code="128"');
        } finally {
          probe.mockRestore();
          childProcessMock.spawn.mockReset();
        }

        // 3. Windows quit must await tree confirmation (no POSIX guardian shortcut) and write explicit cleanup=confirmed.
        const quitChild = new FakeChild();
        quitChild.pid = 5003;
        const quitProbe = vi.spyOn(process, "kill").mockImplementation(() => {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        });
        childProcessMock.spawn.mockImplementation(() => {
          const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
          queueMicrotask(() => killer.emit("exit", 0));
          return killer;
        });
        try {
          const { details: { job: quitJob } } = await startBackgroundShell({
            command: "echo quit", cwd, ownerSessionId: "win-owner", rootSessionId: "win-owner",
            spawnCommand: () => { queueMicrotask(() => quitChild.emit("spawn")); return quitChild as any; },
          });
          const [quitEnd] = await stopSelectedJobs([quitJob.id], "session_closed", "quit");
          expect(quitEnd).toMatchObject({ id: quitJob.id, outcome: "cancelled", cleanup: "confirmed" });
          const receipt = send.mock.calls.at(-1)?.[1];
          expect(receipt?.jobs).toMatchObject([{ id: quitJob.id, outcome: "cancelled", cleanup: "confirmed" }]);
          expect(receipt?.text).toContain("Process group shutdown confirmed.");
        } finally {
          quitProbe.mockRestore();
          childProcessMock.spawn.mockReset();
        }
      });
    } finally {
      send.mockRestore();
      if (originalTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmp;
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("createGracefulTerminator on Windows", () => {
  it("keeps Windows process-tree escalation armed across cleanup while the leader is still alive", async () => {
    // Intent: taskkill captures the live tree on terminate, and the unref'd delayed /F fallback survives caller cleanup while the leader is still alive.
    vi.useFakeTimers();
    try {
      const softKiller = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
      const forceKiller = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
      softKiller.unref = vi.fn();
      forceKiller.unref = vi.fn();
      childProcessMock.spawn.mockReturnValueOnce(softKiller).mockReturnValueOnce(forceKiller);

      await withPlatform("win32", async () => {
        const child = new FakeChild();
        const terminator = createGracefulTerminator(child as any, { killTree: true, forceKillAfterMs: 25 });

        terminator.terminate();
        expect(child.killedSignals).toEqual([]);
        expect(childProcessMock.spawn).toHaveBeenNthCalledWith(1, "taskkill", ["/T", "/PID", "4242"], {
          stdio: "ignore",
          detached: true,
        });
        terminator.cleanup();
        await vi.advanceTimersByTimeAsync(25);

        expect(childProcessMock.spawn).toHaveBeenNthCalledWith(2, "taskkill", ["/F", "/T", "/PID", "4242"], {
          stdio: "ignore",
          detached: true,
        });
        expect(softKiller.unref).toHaveBeenCalled();
        expect(forceKiller.unref).toHaveBeenCalled();
        expect(softKiller.listenerCount("error")).toBe(1);
        expect(forceKiller.listenerCount("error")).toBe(1);
        expect(() => softKiller.emit("error", new Error("taskkill missing"))).not.toThrow();
        expect(() => forceKiller.emit("error", new Error("taskkill missing"))).not.toThrow();
        expect(child.listenerCount("exit")).toBe(0);
        expect(child.listenerCount("close")).toBe(0);
      });
    } finally {
      childProcessMock.spawn.mockReset();
      vi.useRealTimers();
    }
  });

  it("cancels Windows /F escalation once the leader exits before or after cleanup to prevent PID reuse", async () => {
    // Intent: once the Windows root process exits, PID reuse can occur before the escalation timer fires, so /F taskkill must not target a dead PID.
    vi.useFakeTimers();
    try {
      await withPlatform("win32", async () => {
        for (const exitAfterCleanup of [false, true]) {
          const softKiller = Object.assign(new EventEmitter(), { unref: vi.fn() });
          childProcessMock.spawn.mockReturnValueOnce(softKiller);
          const child = new FakeChild();
          const terminator = createGracefulTerminator(child as any, { killTree: true, forceKillAfterMs: 25 });

          terminator.terminate();
          if (exitAfterCleanup) {
            terminator.cleanup();
            child.emit("exit", 0);
          } else {
            child.emit("exit", 0);
            terminator.cleanup();
          }
          await vi.advanceTimersByTimeAsync(50);

          expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
          expect(vi.getTimerCount()).toBe(0);
          expect(child.listenerCount("exit")).toBe(0);
          expect(child.listenerCount("close")).toBe(0);

          // Late forceTerminate after leader exit must also refuse to target the dead PID.
          terminator.forceTerminate();
          expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
          childProcessMock.spawn.mockReset();
        }

        // An already-exited child (exitCode already set) must never trigger taskkill.
        const alreadyExited = new FakeChild();
        alreadyExited.exitCode = 0;
        const terminator = createGracefulTerminator(alreadyExited as any, { killTree: true, forceKillAfterMs: 25 });
        terminator.terminate();
        terminator.forceTerminate();
        expect(childProcessMock.spawn).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });
    } finally {
      childProcessMock.spawn.mockReset();
      vi.useRealTimers();
    }
  });

  it("falls back to SIGKILL for single-process force termination", async () => {
    // Intent: Windows single-process cleanup should avoid taskkill and use the
    // same direct child kill semantics as other platforms.
    vi.useFakeTimers();
    try {
      await withPlatform("win32", async () => {
        const child = new FakeChild();
        const terminator = createGracefulTerminator(child as any, { forceKillAfterMs: 10 });

        terminator.terminate();
        await vi.advanceTimersByTimeAsync(10);

        expect(child.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
        expect(childProcessMock.spawn).not.toHaveBeenCalled();
      });
    } finally {
      childProcessMock.spawn.mockReset();
      vi.useRealTimers();
    }
  });
});
