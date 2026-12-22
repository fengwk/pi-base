import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { jobRegistry, type SubagentJob } from "../src/jobs/registry.js";
import { registerJobsStatus } from "../src/jobs/rpc-status.js";

it.each([false, true])("cleans up an RPC session (child: %s)", async child => {
  vi.useFakeTimers();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const pi = { on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
    handlers.set(name, [...handlers.get(name) ?? [], handler]) } as unknown as ExtensionAPI;
  registerJobsStatus(pi);
  const publish = vi.fn();
  const ctx = { mode: "rpc", ui: { setStatus: publish }, sessionManager: {
    getSessionId: () => "rpc-lifecycle", getEntries: () => child ? [{ type: "custom", customType: "pi-base-subagent-depth", data: { depth: 2 } }] : [],
  } } as unknown as ExtensionContext;
  const emit = async (name: string) => {
    for (const handler of handlers.get(name) ?? []) await handler({}, ctx);
  };
  const job: SubagentJob = { id: "lifecycle-job", kind: "subagent", sessionId: "worker", ownerSessionId: "rpc-lifecycle",
    rootSessionId: "rpc-lifecycle", state: "running", startedAt: 1, summary: "test", agentType: "helper", turns: 0, toolCount: 0 };
  try {
    await emit("session_start");
    jobRegistry.add(job);
    jobRegistry.updateSubagent(job.id, { turns: 1 });
    if (!child) expect(vi.getTimerCount()).toBe(1);
    await emit("session_shutdown");
    if (child) expect(publish).not.toHaveBeenCalled();
    else expect(publish).toHaveBeenLastCalledWith("pi-base:jobs", undefined);
    expect(vi.getTimerCount()).toBe(0);
    const count = publish.mock.calls.length;
    jobRegistry.changed();
    vi.advanceTimersByTime(2000);
    expect(publish).toHaveBeenCalledTimes(count);
  } finally {
    jobRegistry.markEnded(job.id, "completed");
    vi.useRealTimers();
  }
});
