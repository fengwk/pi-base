import { expect, it, vi } from "vitest";
import { getCurrentSystemMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { initTheme, type ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import piBase from "../index.js";
import { startJob, stopJobs } from "../src/jobs/control.js";
import { detachSession } from "../src/jobs/delivery.js";
import { newJobId } from "../src/jobs/ids.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { JOB_TOOL_NAMES, type JobToolName } from "../src/schemas/jobs.js";
import { makeShellJob } from "./support/managed-jobs.js";
import { cleanups, setup } from "./support/offline-session.js";

initTheme("dark", false);

const declared = (request: TranscriptContext) => getCurrentTools(request.messages).map(tool => tool.name);
const rules = (request: TranscriptContext) => getCurrentSystemMessage(request.messages)?.sections?.rules ?? "";
const jobNames = (names: readonly string[]) => JOB_TOOL_NAMES.filter(name => names.includes(name));
const args = (tool: JobToolName, id: string): Record<string, string[]> => tool === "job_list" ? {} : { ids: [id] };

// Cover single removals, removal of the whole family and removal of the last host-available tool.
const selections = [
  ...JOB_TOOL_NAMES.map(tool => ({ tool, remove: [tool], available: JOB_TOOL_NAMES })),
  { tool: "job_cancel" as const, remove: JOB_TOOL_NAMES, available: JOB_TOOL_NAMES },
  ...JOB_TOOL_NAMES.map(tool => ({ tool, remove: JOB_TOOL_NAMES, available: [tool] })),
];

for (const hook of ["pre", "post"] as const) {
  for (const { tool, remove, available } of selections) {
    it(`respects repeated ${hook}-hook removal of ${remove} from ${available}`, async () => {
      // Intent: a stale settings snapshot must not restore a previously removed job tool,
      // either in declarations or in the execution path (including nested cancellation).
      const id = newJobId();
      const stopped = vi.fn(async () => "stopped");
      const expected = available.filter(name => !remove.includes(name));
      let direct: ToolCallEventResult | undefined;
      let nested: { isError: boolean; text: string } | undefined;
      let hookCalls = 0;
      const h = await setup([
        { text: "one" }, { toolCall: "guard_probe" }, { toolCall: tool, args: args(tool, id) },
        { text: "two" }, { text: "three" },
      ], api => {
        api.registerTool({
          name: "guard_probe", label: "Probe", description: "Check active tool guards", parameters: Type.Object({}),
          async execute(_id, _params, _signal, _update, ctx) {
            const input = args(tool, id);
            direct = await h.session.extensionRunner.emitToolCall({
              type: "tool_call", toolName: tool, toolCallId: "direct", input,
            });
            try {
              const result = await ctx.executeTool(tool, input);
              nested = { isError: result.isError === true, text: JSON.stringify(result.result.content) };
            } catch (error) {
              nested = { isError: true, text: String(error) };
            }
            return { content: [{ type: "text", text: "probed" }], details: {} };
          },
        });
        const install = () => api.on("before_agent_start", ({ systemPromptOptions: options }) => {
          hookCalls++;
          options.selectedTools = options.selectedTools.filter(name => !remove.some(removed => name === removed));
        });
        if (hook === "pre") install();
        const register = api.registerTool.bind(api);
        const excluded = JOB_TOOL_NAMES.filter(name => !available.includes(name));
        const spy = vi.spyOn(api, "registerTool").mockImplementation(definition => {
          if (!excluded.some(name => name === definition.name)) register(definition);
        });
        try { piBase(api); } finally { spy.mockRestore(); }
        if (hook === "post") install();
      }, "tui");
      const { session } = h;
      const owner = session.sessionManager.getSessionId();
      cleanups.unshift(async () => {
        detachSession(owner);
        await stopJobs([id], "model");
        jobRegistry.removeForRoot(owner);
      });
      await session.prompt("first");
      const job = makeShellJob(owner, owner, id, "controlled");
      startJob(job, { stop: stopped });
      session.sessionManager.appendMessage({
        role: "toolResult", toolName: "shell", toolCallId: "controlled", timestamp: Date.now(), isError: false,
        content: [{ type: "text", text: id }], details: { job: { id, kind: job.kind, summary: job.summary } },
      });
      session.refreshContext();
      await session.prompt("second");
      await session.prompt("third");

      expect(hookCalls).toBe(3);
      expect(h.requests).toHaveLength(5);
      for (const request of h.requests) {
        expect(jobNames(declared(request))).toEqual(expected);
        expect(declared(request)).toContain("shell");
        if (expected.includes("job_wait")) expect(rules(request)).toContain("use job_wait as your only tool call");
        else {
          expect(rules(request)).not.toContain("job_wait");
          expect(rules(request)).toContain("until outstanding jobs report, end your turn.");
        }
        const shell = getCurrentTools(request.messages).find(t => t.name === "shell")!;
        expect(shell.description.includes("`job_cancel`")).toBe(expected.includes("job_cancel"));
        if (!expected.includes("job_cancel")) expect(shell.description).toContain("Job cancellation is unavailable");
      }
      expect(jobNames(session.getActiveToolNames())).toEqual(expected);
      expect(session.messages.find(m => m.role === "toolResult" && m.toolName === tool)).toMatchObject({ isError: true });
      expect(direct).toMatchObject({ block: true, reason: expect.stringContaining("not allowed to call tool") });
      expect(nested).toMatchObject({ isError: true, text: expect.stringMatching(/not allowed|not found|blocked/i) });
      expect(stopped).not.toHaveBeenCalled();
      expect(jobRegistry.get(id)?.state).toBe("running");
    });
  }

  it.each(JOB_TOOL_NAMES)(`${hook}-hook %s removal survives silence and unrelated edits until explicit restoration`, async tool => {
    // Intent: only an explicit setActiveTools restore revives this job tool on an existing starter.
    let action = "remove";
    const h = await setup(Array.from({ length: 4 }, () => ({ text: "ok" })), api => {
      const install = () => api.on("before_agent_start", ({ systemPromptOptions: options }) => {
        if (action === "restore") api.setActiveTools(original);
        else if (action !== "silent") {
          options.selectedTools = options.selectedTools.filter(name => name !== (action === "remove" ? tool : "grep"));
        }
      });
      if (hook === "pre") install();
      piBase(api);
      if (hook === "post") install();
    }, "tui");
    const original = [...h.session.getActiveToolNames()];
    expect(original).toContain(tool);
    for (action of ["remove", "silent", "unrelated", "restore"]) {
      await h.session.prompt(action);
      const request = h.requests.at(-1)!;
      expect(declared(request).includes(tool)).toBe(action === "restore");
      expect(h.session.getActiveToolNames().includes(tool)).toBe(action === "restore");
      if (action === "unrelated") expect(declared(request)).not.toContain("grep");
      if (tool === "job_wait") expect(rules(request).includes("use job_wait as your only tool call")).toBe(action === "restore");
    }
  });
}

it("keeps a later hook's veto when the first starter grant derives job tools", async () => {
  // Intent: initial derivation may fill an empty baseline, but never reverse a later, explicit removal.
  const h = await setup([{ text: "grant" }, { text: "again" }], api => {
    api.on("before_agent_start", ({ systemPromptOptions }) => {
      if (!api.getActiveTools().includes("shell")) systemPromptOptions.selectedTools = ["shell"];
    });
    piBase(api);
    api.on("before_agent_start", ({ systemPromptOptions }) => {
      systemPromptOptions.selectedTools = systemPromptOptions.selectedTools.filter(name => name !== "job_cancel");
    });
  }, "tui");
  h.session.setActiveToolsByName(["read"]);
  await h.session.prompt("first");
  await h.session.prompt("again");
  expect(h.requests.map(request => jobNames(declared(request)))).toEqual([["job_list", "job_wait"], ["job_list", "job_wait"]]);
});

it.each([{ selection: ["shell"] }, { selection: ["shell", "job_list"] }])("derives jobs on a first starter grant: $selection", async ({ selection }) => {
  // Intent: from a host baseline without a starter, a new shell grants default jobs unless explicitly narrowed.
  const h = await setup([{ text: "granted" }], api => {
    api.on("before_agent_start", event => { event.systemPromptOptions.selectedTools = [...selection]; });
    piBase(api);
  }, "tui");
  h.session.setActiveToolsByName(["read"]);
  await h.session.prompt("grant shell");
  expect(declared(h.requests[0]).sort()).toEqual(selection.length === 1
    ? ["job_cancel", "job_list", "job_wait", "shell"] : ["job_list", "shell"]);
  expect(rules(h.requests[0]).includes("use job_wait as your only tool call")).toBe(selection.length === 1);
});
