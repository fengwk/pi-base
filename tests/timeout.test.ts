import { describe, expect, it, vi } from "vitest";
import { createTimeoutSignal, MAX_TIMEOUT_SECONDS, parseTimeoutSeconds } from "../src/timeout.js";

describe("createTimeoutSignal", () => {
  it("rejects timeout values that overflow Node's timer range", () => {
    // Intent: Node clamps oversized timers to 1ms, so accepting such a value would turn a very
    // large timeout into an immediate timeout.
    expect(parseTimeoutSeconds(MAX_TIMEOUT_SECONDS, "timeout_seconds", 1)).toBe(MAX_TIMEOUT_SECONDS);
    expect(() => parseTimeoutSeconds(MAX_TIMEOUT_SECONDS + 1, "timeout_seconds", 1))
      .toThrow(`timeout_seconds must be <= ${MAX_TIMEOUT_SECONDS}`);
    expect(() => createTimeoutSignal(undefined, MAX_TIMEOUT_SECONDS + 1))
      .toThrow(`timeoutSeconds must be <= ${MAX_TIMEOUT_SECONDS}`);
  });

  it("does not create a timer when the parent signal is already aborted", () => {
    // Intent: callers can pass an already-aborted parent during cancellation;
    // this must not leave a timeout handle behind.
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      parent.abort(new Error("cancelled"));
      const timeout = createTimeoutSignal(parent.signal, 10);

      expect(timeout.signal.aborted).toBe(true);
      expect(timeout.didTimeout()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(() => timeout.cleanup()).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts on timeout and cleanup removes the timer", async () => {
    // Intent: the normal timeout path must still mark didTimeout, while
    // cleanup must release the scheduled handle when the caller finishes early.
    vi.useFakeTimers();
    try {
      const timeout = createTimeoutSignal(undefined, 2);
      expect(timeout.signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(2_000);

      expect(timeout.signal.aborted).toBe(true);
      expect(timeout.didTimeout()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      const early = createTimeoutSignal(undefined, 10);
      expect(vi.getTimerCount()).toBe(1);
      early.cleanup();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the parent abort as the sole cause even if cleanup crosses the deadline", async () => {
    // Intent: once the parent signal aborts first, the timeout timer must be cleared immediately so didTimeout never flips to true later.
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      const reason = new Error("user cancelled");
      const timeout = createTimeoutSignal(parent.signal, 1);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(400);
      parent.abort(reason);

      expect(timeout.signal.aborted).toBe(true);
      expect(timeout.signal.reason).toBe(reason);
      expect(timeout.didTimeout()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(timeout.didTimeout()).toBe(false);
      expect(timeout.signal.reason).toBe(reason);
      timeout.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps timeout as the sole cause and detaches the parent abort listener", async () => {
    // Intent: once the deadline fires first, a later parent abort cannot overwrite timeout state or invoke a stale listener.
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      const removeSpy = vi.spyOn(parent.signal, "removeEventListener");
      const timeout = createTimeoutSignal(parent.signal, 1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(timeout.signal.aborted).toBe(true);
      expect(timeout.didTimeout()).toBe(true);
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

      parent.abort(new Error("late cancel"));
      expect(timeout.didTimeout()).toBe(true);
      expect(timeout.signal.reason).toBeInstanceOf(Error);
      expect((timeout.signal.reason as Error).message).toBe("Timed out after 1s");
      timeout.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });
});
