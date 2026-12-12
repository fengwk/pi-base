import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const childProcessMock = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawn: childProcessMock.spawn,
}));

const { createGracefulTerminator } = await import("../src/process-termination.js");

class FakeChild extends EventEmitter {
  pid = 4242;
  killedSignals: string[] = [];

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
    const { terminateGroup } = await withPlatform("win32", () => import("../src/jobs/termination.js"));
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

describe("createGracefulTerminator on Windows", () => {
  it("keeps Windows process-tree escalation armed after the leader exits", async () => {
    // Intent: taskkill must capture the tree before the leader exits, and the
    // delayed /F fallback must survive leader exit and caller cleanup.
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
        child.emit("exit", 0);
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
