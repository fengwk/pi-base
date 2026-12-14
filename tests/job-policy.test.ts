import { it, expect } from "vitest";
import { getCurrentSystemMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { initTheme, type ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import piBase from "../index.js";
import { setup, cleanups } from "./support/offline-session.js";
import { newJobId } from "../src/jobs/ids.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { startJob, stopJobs } from "../src/jobs/control.js";
import { detachSession } from "../src/jobs/delivery.js";

initTheme("dark", false);

const JOB_TOOLS = ["job_list", "job_cancel", "job_wait"] as const;
type JobTool = (typeof JOB_TOOLS)[number];

const declaredNames = (request: TranscriptContext) =>
  getCurrentTools(request.messages).map((tool) => tool.name);
const requestRules = (request: TranscriptContext) =>
  getCurrentSystemMessage(request.messages)?.sections?.rules ?? "";
const declaredJobTools = (request: TranscriptContext) =>
  declaredNames(request).filter((name) => (JOB_TOOLS as readonly string[]).includes(name));
const toolDefinition = (request: TranscriptContext, name: string) =>
  getCurrentTools(request.messages).find((tool) => tool.name === name);

function toolArgs(tool: JobTool, id: string): { ids?: string[] } {
  if (tool === "job_list") return {};
  return { ids: tool === "job_cancel" ? [id] : ["jb_absent"] };
}

for (const hook of ["pre", "post"] as const) {
  it.each(JOB_TOOLS)(`repeated ${hook}-hook %s removal stays excluded on every Run`, async (tool) => {
    // Intent: a hook removing the same job tool on every Run must never let pi-base re-derive it
    // on a later Run; provider declarations, prompt rules, live tools, and the real guard agree,
    // and a controlled job is never stopped by the model's attempted call.
    const id = newJobId();
    let stopped = 0;
    let guardDirect: ToolCallEventResult | undefined;
    let nestedGuard: { isError: boolean; text: string } | undefined;
    const hookInputs: string[][] = [];
    const h = await setup(
      [
        { text: "ok" },
        { toolCall: "guard_probe" },
        { toolCall: tool, args: toolArgs(tool, id) },
        { text: "after call" },
        { text: "last" },
      ],
      (api) => {
        api.registerTool({
          name: "guard_probe",
          label: "guard_probe",
          description: "Probe direct and nested execution guards during the Run",
          parameters: Type.Object({}),
          async execute(_id, _params, _signal, _update, ctx) {
            guardDirect = await h.session.extensionRunner.emitToolCall({
              type: "tool_call",
              toolName: tool,
              toolCallId: "guard-direct",
              input: toolArgs(tool, id),
            });
            try {
              const result = await ctx.executeTool(tool, toolArgs(tool, id));
              nestedGuard = {
                isError: result.isError === true,
                text: JSON.stringify(result.result.content),
              };
            } catch (error) {
              nestedGuard = { isError: true, text: error instanceof Error ? error.message : String(error) };
            }
            return { content: [{ type: "text", text: "probed" }], details: {} };
          },
        });
        const install = () => api.on("before_agent_start", (event) => {
          hookInputs.push([...event.systemPromptOptions.selectedTools]);
          event.systemPromptOptions.selectedTools =
            event.systemPromptOptions.selectedTools.filter((name) => name !== tool);
        });
        if (hook === "pre") install();
        piBase(api);
        if (hook === "post") install();
      },
      "tui",
    );
    const owner = h.session.sessionManager.getSessionId();
    cleanups.unshift(async () => {
      detachSession(owner);
      await stopJobs([id], "model");
      jobRegistry.removeForRoot(owner);
    });

    await h.session.prompt("first");
    const job = { id, kind: "shell" as const, summary: "controlled" };
    startJob({
      ...job, ownerSessionId: owner, rootSessionId: owner, state: "running",
      command: "controlled", workdir: ".", startedAt: 1, deadlineAt: 0,
      outputPath: "controlled", pid: 11,
    }, { stop: async () => { stopped++; return "stopped"; } });
    h.session.sessionManager.appendMessage({
      role: "toolResult", toolName: "shell", toolCallId: "controlled",
      timestamp: Date.now(), content: [{ type: "text", text: id }],
      isError: false, details: { job },
    });
    h.session.refreshContext();

    await h.session.prompt("second");
    await h.session.prompt("third");

    expect(h.requests.length).toBeGreaterThanOrEqual(3);
    // The hook runs once per user Run and always sees the stale pre-hook snapshot containing the tool.
    expect(hookInputs).toHaveLength(3);
    for (const input of hookInputs) expect(input).toContain(tool);
    for (const request of h.requests) {
      expect(declaredNames(request)).not.toContain(tool);
      expect(declaredJobTools(request).sort()).toEqual(JOB_TOOLS.filter((name) => name !== tool).sort());
      expect(declaredNames(request)).toContain("shell");
      const rules = requestRules(request);
      expect(rules).not.toContain(tool);
      if (tool === "job_wait") {
        expect(rules).toContain("When nothing else can progress until outstanding jobs report, end your turn.");
        expect(rules).not.toContain("use job_wait as your only tool call");
      }
      const shell = toolDefinition(request, "shell");
      if (tool === "job_cancel") {
        expect(shell?.description).toContain("Job cancellation is unavailable in this session.");
        expect(shell?.description).not.toContain("`job_cancel`");
      } else {
        expect(shell?.description).toContain("`job_cancel`");
      }
    }
    expect(h.session.getActiveToolNames()).not.toContain(tool);

    const attempted = h.session.messages.find((message) =>
      message.role === "toolResult" && message.toolName === tool);
    expect(attempted?.role).toBe("toolResult");
    if (attempted?.role === "toolResult") expect(attempted.isError).toBe(true);

    // The actual execution guard ran inside the Run: direct emit was blocked and nested
    // ctx.executeTool failed, so the model's direct call and any nested call cannot stop the job.
    expect(guardDirect).toMatchObject({ block: true });
    expect(guardDirect?.reason).toContain("not allowed to call tool");
    expect(nestedGuard?.isError).toBe(true);
    expect(nestedGuard?.text).toMatch(/not allowed|not found|blocked/i);
    // Sibling job tools remain callable after the Run; model-only job_wait stays restricted to direct calls.
    for (const sibling of JOB_TOOLS.filter((name) => name !== tool)) {
      const nested = await h.session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: sibling,
        toolCallId: `sibling-${sibling}`,
        input: toolArgs(sibling, id),
        parentToolCallId: "parent-call",
      });
      if (sibling === "job_wait") expect(nested).toMatchObject({ block: true });
      else expect(nested).toBeUndefined();
    }

    expect(stopped).toBe(0);
    expect(jobRegistry.get(id)?.state).toBe("running");
  });

  it.each(JOB_TOOLS)("silent runs keep %s narrowed and explicit restore re-enables it", async (tool) => {
    // Intent: silence preserves the explicit per-Run removal, while an explicit setActiveTools
    // restore is honored on the next Run.
    let mode: "filter" | "silent" | "restore" = "filter";
    let restored: string[] = [];
    const h = await setup(
      [{ text: "run one" }, { text: "run two" }, { text: "run three" }],
      (api) => {
        const install = () => api.on("before_agent_start", (event) => {
          if (mode === "filter") {
            event.systemPromptOptions.selectedTools =
              event.systemPromptOptions.selectedTools.filter((name) => name !== tool);
          } else if (mode === "restore") {
            api.setActiveTools(restored);
          }
        });
        if (hook === "pre") install();
        piBase(api);
        if (hook === "post") install();
      },
      "tui",
    );
    restored = [...h.session.getActiveToolNames()];
    expect(restored).toContain(tool);

    await h.session.prompt("first");
    expect(declaredNames(h.requests[0]!)).not.toContain(tool);
    expect(h.session.getActiveToolNames()).not.toContain(tool);

    mode = "silent";
    await h.session.prompt("second");
    expect(declaredNames(h.requests[1]!)).not.toContain(tool);
    expect(h.session.getActiveToolNames()).not.toContain(tool);

    mode = "restore";
    await h.session.prompt("third");
    expect(declaredNames(h.requests[2]!)).toContain(tool);
    expect(h.session.getActiveToolNames()).toContain(tool);
    if (tool === "job_wait") expect(requestRules(h.requests[2]!)).toContain("use job_wait as your only tool call");

    const restoredGuard = await h.session.extensionRunner.emitToolCall({
      type: "tool_call",
      toolName: tool,
      toolCallId: "restored-direct",
      input: toolArgs(tool, h.session.sessionManager.getSessionId()),
    });
    expect(restoredGuard).toBeUndefined();
  });

  it.each(JOB_TOOLS)("an unrelated hook edit does not widen %s after a live narrowing", async (tool) => {
    // Intent: a later Run whose hook only edits another tool must not carry stale snapshot job
    // tools back over the live narrowing; explicit restore remains available.
    let mode: "filter" | "unrelated" | "restore" = "filter";
    let restored: string[] = [];
    const h = await setup(
      [{ text: "run one" }, { text: "run two" }, { text: "run three" }],
      (api) => {
        const install = () => api.on("before_agent_start", (event) => {
          if (mode === "filter") {
            event.systemPromptOptions.selectedTools =
              event.systemPromptOptions.selectedTools.filter((name) => name !== tool);
          } else if (mode === "unrelated") {
            event.systemPromptOptions.selectedTools =
              event.systemPromptOptions.selectedTools.filter((name) => name !== "grep");
          } else {
            api.setActiveTools(restored);
          }
        });
        if (hook === "pre") install();
        piBase(api);
        if (hook === "post") install();
      },
      "tui",
    );
    restored = [...h.session.getActiveToolNames()];

    await h.session.prompt("first");
    expect(declaredNames(h.requests[0]!)).not.toContain(tool);

    mode = "unrelated";
    await h.session.prompt("second");
    expect(declaredNames(h.requests[1]!)).not.toContain("grep");
    expect(declaredNames(h.requests[1]!)).not.toContain(tool);
    expect(h.session.getActiveToolNames()).not.toContain(tool);

    mode = "restore";
    await h.session.prompt("third");
    expect(declaredNames(h.requests[2]!)).toContain(tool);
    expect(h.session.getActiveToolNames()).toContain(tool);
  });
}

it("keeps deriving the job family for an explicitly shell-only pre-hook selection", async () => {
  // Intent: the narrowed selection is still a shell/task-only policy, so pi-base continues to
  // derive the whole job family instead of treating omitted job tools as removals.
  const h = await setup(
    [{ text: "run one" }, { text: "run two" }],
    (api) => {
      api.on("before_agent_start", (event) => {
        event.systemPromptOptions.selectedTools = ["shell"];
      });
      piBase(api);
    },
    "tui",
  );

  for (let index = 0; index < 2; index++) {
    await h.session.prompt(index === 0 ? "first" : "second");
    expect(declaredNames(h.requests[index]!).sort()).toEqual(["job_cancel", "job_list", "job_wait", "shell"]);
    expect(declaredNames(h.requests[index]!)).toEqual(expect.arrayContaining(["job_list", "job_cancel", "job_wait"]));
    expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(["job_list", "job_cancel", "job_wait"]));
  }
});
