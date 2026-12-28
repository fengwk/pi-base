import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { jobRegistry, type SubagentJob } from "../src/jobs/registry.js";
import { getLiveSubagentView } from "../src/subagent/runner.js";
vi.mock("../src/subagent/runner.js", () => ({ getLiveSubagentView: vi.fn() }));
import { jobsStatus, mountJobsStatus, registerJobsStatus } from "../src/jobs/rpc-status.js";

const job = (id = "rpc-test", startedAt = 1): SubagentJob => ({ id, startedAt, kind: "subagent", state: "running",
  ownerSessionId: "rpc-root", rootSessionId: "rpc-root", sessionId: id, summary: "test", agentType: "helper", turns: 3, toolCount: 7 });
afterEach(() => {
  for (const item of jobRegistry.forRoot("rpc-root")) jobRegistry.markEnded(item.id, "completed");
  vi.useRealTimers();
  vi.mocked(getLiveSubagentView).mockReset();
});
it("publishes managed running jobs with counters, throttles, deduplicates and immediately clears", () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const dispose = mountJobsStatus("rpc-root", publish);
  jobRegistry.add(job());
  expect(JSON.parse(publish.mock.calls[0]![0])).toEqual({ v: 1, jobs: [{ id: "rpc-test", kind: "subagent", status: "running", turns: 3, toolCalls: 7 }] });
  jobRegistry.changed();
  vi.advanceTimersByTime(1000);
  expect(publish).toHaveBeenCalledTimes(1);
  jobRegistry.updateSubagent("rpc-test", { turns: 4 });
  jobRegistry.updateSubagent("rpc-test", { turns: 5 });
  expect(publish).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(999);
  expect(publish).toHaveBeenCalledTimes(2);
  jobRegistry.markEnded("rpc-test", "completed");
  expect(publish).toHaveBeenLastCalledWith(undefined);
  dispose();
  expect(vi.getTimerCount()).toBe(0);
  const count = publish.mock.calls.length;
  jobRegistry.add(job());
  vi.advanceTimersByTime(2000);
  expect(publish).toHaveBeenCalledTimes(count);
});
it("publishes only jobs whose results reach the root session", () => {
  const publish = vi.fn();
  const dispose = mountJobsStatus("rpc-root", publish);
  jobRegistry.add(job("direct"));
  jobRegistry.add({ ...job("nested", 2), ownerSessionId: "direct" });
  expect(publish).toHaveBeenCalledTimes(1);
  expect(JSON.parse(publish.mock.calls[0]![0]).jobs.map((item: { id: string }) => item.id)).toEqual(["direct"]);
  jobRegistry.markEnded("direct", "completed");
  expect(publish).toHaveBeenLastCalledWith(undefined);
  dispose();
});
it("publishes live model and bounded tool activity, dropping activity before jobs on overflow", () => {
  vi.mocked(getLiveSubagentView).mockReturnValue({
    getModel: () => ({ provider: "local", modelId: "fixture" }),
    getActiveTools: () => [{ toolName: "read".repeat(100), executionStarted: true }],
  } as unknown as NonNullable<ReturnType<typeof getLiveSubagentView>>);
  const row = JSON.parse(jobsStatus([job()])!).jobs[0];
  expect(row.model).toBe("local/fixture");
  expect(row.activity).toHaveLength(200);
  const rows = Array.from({ length: 30 }, (_, i) => job(String(i), i));
  const text = jobsStatus(rows)!;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
  expect(JSON.parse(text).jobs).toHaveLength(30);
  expect(JSON.parse(text).jobs.every((item: { activity?: string }) => item.activity === undefined)).toBe(true);
});
it("keeps earliest jobs within the UTF-8 limit and excludes stopping jobs", () => {
  const rows = Array.from({ length: 200 }, (_, i) => job(`${i}-` + "中".repeat(50), i));
  const text = jobsStatus(rows.reverse())!;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
  const parsed = JSON.parse(text);
  expect(parsed.jobs[0].id).toBe(rows.at(-1)!.id);
  expect(parsed.jobs.length).toBeLessThan(200);
  expect(jobsStatus([{ ...job(), state: "stopping" }])).toBeUndefined();
});
it.each(["tui", "print", "json"])("does not publish in %s mode", async mode => {
  const handlers = new Map<string, Function[]>();
  const pi = { on: (name: string, handler: Function) => handlers.set(name, [...handlers.get(name) ?? [], handler]) } as unknown as ExtensionAPI;
  registerJobsStatus(pi);
  const setStatus = vi.fn();
  const ctx = { mode, ui: { setStatus }, sessionManager: { getEntries: () => [], getSessionId: () => "rpc-root" } } as unknown as ExtensionContext;
  for (const handler of handlers.get("session_start")!) await handler({}, ctx);
  jobRegistry.add(job());
  for (const handler of handlers.get("session_shutdown")!) await handler({}, ctx);
  expect(setStatus).not.toHaveBeenCalled();
});
