import { it, expect, vi } from "vitest";
import { getCurrentSystemMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { initTheme, type AgentSession, type ExtensionAPI, type ToolCallEventResult } from "@earendil-works/pi-coding-agent";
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
const isJobTool = (name: string): name is JobTool => (JOB_TOOLS as readonly string[]).includes(name);

const declaredNames = (request: TranscriptContext) =>
  getCurrentTools(request.messages).map((tool) => tool.name);
const requestRules = (request: TranscriptContext) =>
  getCurrentSystemMessage(request.messages)?.sections?.rules ?? "";
const shellDefinition = (request: TranscriptContext) =>
  getCurrentTools(request.messages).find((tool) => tool.name === "shell");

function toolArgs(tool: JobTool, id: string): { ids?: string[] } {
  if (tool === "job_list") return {};
  return { ids: tool === "job_cancel" ? [id] : ["jb_absent"] };
}

let sessionRef: AgentSession | undefined;
function registerGuardProbe(
  api: ExtensionAPI,
  tool: JobTool,
  id: string,
  onResult: (direct: ToolCallEventResult | undefined, nested: { isError: boolean; text: string }) => void,
): void {
  api.registerTool({
    name: "guard_probe",
    label: "guard_probe",
    description: "Probe direct and nested execution guards during the Run",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      const direct = await sessionRef!.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: tool,
        toolCallId: "guard-direct",
        input: toolArgs(tool, id),
      });
      let nested: { isError: boolean; text: string };
      try {
        const result = await ctx.executeTool(tool, toolArgs(tool, id));
        nested = { isError: result.isError === true, text: JSON.stringify(result.result.content) };
      } catch (error) {
        nested = { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
      onResult(direct, nested);
      return { content: [{ type: "text", text: "probed" }], details: {} };
    },
  });
}

function startControlledJob(owner: string, id: string, onStop: () => void): void {
  const job = { id, kind: "shell" as const, summary: "controlled" };
  startJob({
    ...job, ownerSessionId: owner, rootSessionId: owner, state: "running",
    command: "controlled", workdir: ".", startedAt: 1, deadlineAt: 0,
    outputPath: "controlled", pid: 11,
  }, { stop: async () => { onStop(); return "stopped"; } });
  sessionRef!.sessionManager.appendMessage({
    role: "toolResult", toolName: "shell", toolCallId: "controlled",
    timestamp: Date.now(), content: [{ type: "text", text: id }],
    isError: false, details: { job },
  });
  sessionRef!.refreshContext();
}

for (const hook of ["pre", "post"] as const) {
  it.each(JOB_TOOLS)(`repeated ${hook}-hook %s removal stays excluded on every Run`, async (tool) => {
    // Intent: repeated removal of one job tool never re-derives it, even when live no longer has it.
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
        sessionRef = undefined;
        registerGuardProbe(api, tool, id, (direct, nested) => { guardDirect = direct; nestedGuard = nested; });
        const onSubmit = (event: { systemPromptOptions: { selectedTools: string[] } }) => {
          hookInputs.push([...event.systemPromptOptions.selectedTools]);
          event.systemPromptOptions.selectedTools =
            event.systemPromptOptions.selectedTools.filter((name) => name !== tool);
        };
        if (hook === "pre") api.on("before_agent_start", onSubmit);
        piBase(api);
        if (hook === "post") api.on("before_agent_start", onSubmit);
      },
      "tui",
    );
    sessionRef = h.session;
    const owner = h.session.sessionManager.getSessionId();
    cleanups.unshift(async () => {
      detachSession(owner);
      await stopJobs([id], "model");
      jobRegistry.removeForRoot(owner);
    });

    await h.session.prompt("first");
    startControlledJob(owner, id, () => { stopped++; });
    await h.session.prompt("second");
    await h.session.prompt("third");

    expect(h.requests.length).toBeGreaterThanOrEqual(3);
    expect(hookInputs).toHaveLength(3);
    for (const input of hookInputs) expect(input).toContain(tool);
    for (const request of h.requests) {
      expect(declaredNames(request)).not.toContain(tool);
      expect(declaredNames(request).filter(isJobTool).sort())
        .toEqual(JOB_TOOLS.filter((name) => name !== tool).sort());
      const rules = requestRules(request);
      expect(rules).not.toContain(tool);
      if (tool === "job_wait") {
        expect(rules).toContain("When nothing else can progress until outstanding jobs report, end your turn.");
        expect(rules).not.toContain("use job_wait as your only tool call");
      }
      const shell = shellDefinition(request);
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
    expect(guardDirect).toMatchObject({ block: true });
    expect(guardDirect?.reason).toContain("not allowed to call tool");
    expect(nestedGuard?.isError).toBe(true);
    expect(nestedGuard?.text).toMatch(/not allowed|not found|blocked/i);
    expect(stopped).toBe(0);
    expect(jobRegistry.get(id)?.state).toBe("running");
  });

  it.each(JOB_TOOLS)(`${hook}-hook %s removal survives silence and unrelated edits, then restores`, async (tool) => {
    // Intent: silence and an unrelated selectedTools edit preserve a live narrowing; only an explicit
    // setActiveTools restore brings the job tool back.
    let mode: "filter" | "silent" | "unrelated" | "restore" = "filter";
    let restored: string[] = [];
    const h = await setup(
      [{ text: "run one" }, { text: "run two" }, { text: "run three" }, { text: "run four" }],
      (api) => {
        const onSubmit = (event: { systemPromptOptions: { selectedTools: string[] } }) => {
          if (mode === "filter") {
            event.systemPromptOptions.selectedTools =
              event.systemPromptOptions.selectedTools.filter((name) => name !== tool);
          } else if (mode === "unrelated") {
            event.systemPromptOptions.selectedTools =
              event.systemPromptOptions.selectedTools.filter((name) => name !== "grep");
          } else if (mode === "restore") {
            api.setActiveTools(restored);
          }
        };
        if (hook === "pre") api.on("before_agent_start", onSubmit);
        piBase(api);
        if (hook === "post") api.on("before_agent_start", onSubmit);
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

    mode = "unrelated";
    await h.session.prompt("third");
    expect(declaredNames(h.requests[2]!)).not.toContain("grep");
    expect(declaredNames(h.requests[2]!)).not.toContain(tool);
    expect(h.session.getActiveToolNames()).not.toContain(tool);

    mode = "restore";
    await h.session.prompt("fourth");
    expect(declaredNames(h.requests[3]!)).toContain(tool);
    expect(h.session.getActiveToolNames()).toContain(tool);
    if (tool === "job_wait") expect(requestRules(h.requests[3]!)).toContain("use job_wait as your only tool call");
  });
}

const HOST_EXCLUSIONS = [
  [],
  ["job_list", "job_cancel"],
  ["job_list", "job_wait"],
  ["job_cancel", "job_wait"],
] as const;

for (const hook of ["pre", "post"] as const) {
  for (const hostExcluded of HOST_EXCLUSIONS) {
    it(`${hook}-hook respects removing every available job tool (host excluded: ${hostExcluded.join(", ") || "none"})`, async () => {
      // Intent: removing all management tools is a narrowing even when live contains only one of them,
      // and even when the selection that remains is only a starter. No job tool may be declared,
      // mentioned in the rules, or execute (including job_cancel's stop callback).
      const id = newJobId();
      const remaining = JOB_TOOLS.find((name) => !(hostExcluded as readonly string[]).includes(name))!;
      let stopped = 0;
      let guardDirect: ToolCallEventResult | undefined;
      let nestedGuard: { isError: boolean; text: string } | undefined;
      const h = await setup(
        [
          { text: "ok" },
          { toolCall: "guard_probe" },
          { toolCall: "job_cancel", args: { ids: [id] } },
          { text: "after call" },
          { text: "last" },
        ],
        (api) => {
          registerGuardProbe(api, remaining, id, (direct, nested) => { guardDirect = direct; nestedGuard = nested; });
          const onSubmit = (event: { systemPromptOptions: { selectedTools: string[] } }) => {
            event.systemPromptOptions.selectedTools =
              event.systemPromptOptions.selectedTools.filter((name) => !isJobTool(name));
          };
          if (hook === "pre") api.on("before_agent_start", onSubmit);
          const register = api.registerTool.bind(api);
          const spy = vi.spyOn(api, "registerTool").mockImplementation((definition) => {
            if (!(hostExcluded as readonly string[]).includes(definition.name)) register(definition);
          });
          piBase(api);
          spy.mockRestore();
          if (hook === "post") api.on("before_agent_start", onSubmit);
        },
        "tui",
      );
      sessionRef = h.session;
      const owner = h.session.sessionManager.getSessionId();
      cleanups.unshift(async () => {
        detachSession(owner);
        await stopJobs([id], "model");
        jobRegistry.removeForRoot(owner);
      });

      await h.session.prompt("first");
      startControlledJob(owner, id, () => { stopped++; });
      await h.session.prompt("second");
      await h.session.prompt("third");

      for (const request of h.requests) {
        expect(declaredNames(request).filter(isJobTool)).toEqual([]);
        expect(declaredNames(request)).toContain("shell");
        const rules = requestRules(request);
        expect(rules).not.toContain("job_wait");
        expect(rules).toContain("When nothing else can progress until outstanding jobs report, end your turn.");
        expect(shellDefinition(request)?.description).toContain("Job cancellation is unavailable in this session.");
        expect(shellDefinition(request)?.description).not.toContain("`job_cancel`");
      }
      expect(h.session.getActiveToolNames().filter(isJobTool)).toEqual([]);

      const attempted = h.session.messages.find((message) =>
        message.role === "toolResult" && message.toolName === "job_cancel");
      expect(attempted?.role).toBe("toolResult");
      if (attempted?.role === "toolResult") expect(attempted.isError).toBe(true);
      expect(guardDirect).toMatchObject({ block: true });
      expect(guardDirect?.reason).toContain("not allowed to call tool");
      expect(nestedGuard?.isError).toBe(true);
      expect(nestedGuard?.text).toMatch(/not allowed|not found|blocked/i);
      expect(stopped).toBe(0);
      expect(jobRegistry.get(id)?.state).toBe("running");
    });
  }
}

it("derives the job family when a pre-hook genuinely grants a starter from a narrowed baseline", async () => {
  // Intent: selecting shell from a snapshot/live baseline that never had shell is a new grant, not
  // a narrowing of management tools, so pi-base derives the family. Agent frontmatter shell/task
  // roles use the same apply-mode derivation and remain covered by the existing agent tests.
  const h = await setup(
    [{ text: "granted" }],
    (api) => {
      api.on("before_agent_start", (event) => {
        event.systemPromptOptions.selectedTools = ["shell"];
      });
      piBase(api);
    },
    "tui",
  );
  h.session.setActiveToolsByName(["read"]);
  await h.session.prompt("grant shell");
  expect(declaredNames(h.requests[0]!).sort()).toEqual(["job_cancel", "job_list", "job_wait", "shell"]);
  expect(requestRules(h.requests[0]!)).toContain("use job_wait as your only tool call");
});
