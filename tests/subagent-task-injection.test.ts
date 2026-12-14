// Intent: delegated task prompts receive task and runtime jobs in the selected loadout.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import piBaseExtension from "../index.js";
import { DEPTH_ENTRY } from "../src/subagent/depth.js";
import { loadToolDescription } from "../src/tool-prompt.js";
import { buildSystemPromptSections, createTempWorkspace, createToolRegistry } from "./helpers.js";

async function writeAgentFile(agentDir: string, relativePath: string, content: string): Promise<void> {
  const absolutePath = join(agentDir, "agents", relativePath);
  await mkdir(join(absolutePath, ".."), { recursive: true }).catch(() => undefined);
  await writeFile(absolutePath, content, "utf8");
}

async function writeProjectSettings(root: string, settings: unknown): Promise<void> {
  await mkdir(join(root, ".pi"), { recursive: true });
  await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify(settings), "utf8");
}

const defaultModel = { provider: "provider-a", id: "model-a" };

let previousAgentDir: string | undefined;
let previousGlobal: string | undefined;

beforeEach(() => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  previousGlobal = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousGlobal === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobal;
});

async function setupAgents(): Promise<{ root: string; globalPath: string }> {
  const root = await createTempWorkspace();
  const agentDir = await createTempWorkspace();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const globalPath = join(agentDir, "global-pi-base.json");
  await writeFile(globalPath, JSON.stringify({}), "utf8");
  process.env.PI_BASE_GLOBAL_SETTINGS_PATH = globalPath;

  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: defaultModel.provider, defaultModel: defaultModel.id, defaultThinkingLevel: "medium" }),
    "utf8",
  );
  await writeFile(join(agentDir, "SYSTEM.md"), "Default system prompt.", "utf8");
  // Orchestrator delegates to worker; worker has no subagents.
  await writeAgentFile(
    agentDir,
    "orchestrator.md",
    `---\nname: orchestrator\nmodel: ${defaultModel.provider}/${defaultModel.id}\ntools:\n  - read\n  - grep\nsubagents:\n  - worker\n---\nOrchestrate.\n`,
  );
  await writeAgentFile(
    agentDir,
    "worker.md",
    `---\nname: worker\ndescription: Run focused unit-of-work tasks.\nmodel: ${defaultModel.provider}/${defaultModel.id}\ntools:\n  - read\n---\nWork.\n`,
  );
  return { root, globalPath };
}

describe("task tool injection", () => {
  it("distinguishes dispatch confirmations, later reports, and nested results", () => {
    // Intent: dispatch is not completion, and only successful cancellation replaces the async report.
    const description = loadToolDescription("task");
    expect(description).toMatch(/dispatch confirmation[^.]*started[^.]*not[^.]*finished/i);
    expect(description).toMatch(/completion[^.]*failure[^.]*timeout[^.]*<subagent_result>[^.]*delegating session/i);
    expect(description).toMatch(/during a steer[^.]*permission for both roles/i);
    expect(description).toMatch(/if the cancellation tool stops the job[^.]*reports the outcome directly instead/i);
    expect(description).not.toContain("job_cancel");
    expect(description).toMatch(/calls nested inside another tool[^.]*synchronously/i);
  });

  it("injects `task` for an agent with subagents while below maxDepth", async () => {
    // Intent: an agent declaring `subagents` at root depth (1 < default maxDepth 2) gains `task`.
    const { root } = await setupAgents();
    const registry = createToolRegistry({ model: defaultModel, models: [defaultModel] });
    piBaseExtension(registry.pi as never);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    await registry.runCommand("agent", "orchestrator", { cwd: root });
    const tools = registry.getActiveTools();
    expect(tools).toContain("task");
    expect(tools).toContain("read");
    expect(tools).toContain("grep");

    // Switching to an agent without subagents removes `task` again.
    await registry.runCommand("agent", "worker", { cwd: root });
    expect(registry.getActiveTools()).not.toContain("task");
  });

  it("withholds `task` when depth has reached maxDepth", async () => {
    // Intent: with maxDepth=1, even the root (depth 1) cannot delegate — no `task` injected.
    const { root } = await setupAgents();
    await writeProjectSettings(root, { subagent: { maxDepth: 1 } });
    const registry = createToolRegistry({ model: defaultModel, models: [defaultModel] });
    piBaseExtension(registry.pi as never);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    await registry.runCommand("agent", "orchestrator", { cwd: root });
    expect(registry.getActiveTools()).not.toContain("task");
  });

  it("injects task instructions and available subagents into the system prompt when delegating", async () => {
    // Intent: expose the two-part policy only when delegation is available;
    // keep automatic result delivery guidance in the runtime rules.
    const { root, globalPath } = await setupAgents();
    await writeFile(globalPath, JSON.stringify({ subagent: { maxTurns: 9 } }), "utf8");
    await writeProjectSettings(root, { subagent: { maxTurns: 7 } });
    const registry = createToolRegistry({ model: defaultModel, models: [defaultModel] });
    registry.pi.on("before_agent_start", (event: any) => {
      event.systemPromptOptions.sections.before_extension = "Before delegation policy.";
    });
    piBaseExtension(registry.pi as never);
    registry.pi.on("before_agent_start", (event: any, ctx: any) => {
      expect(event.systemPromptOptions.forceSystemPrompt).toBeUndefined();
      expect(event.systemPrompt).toBe(ctx.getSystemPrompt());
      event.systemPromptOptions.sections.after_extension = "After delegation policy.";
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });
    await registry.runCommand("agent", "orchestrator", { cwd: root });

    const rawOptions = {
      cwd: root,
      customPrompt: "Pi-loaded preamble.",
      selectedTools: ["shell"],
      sections: { existing_extension: "Existing extension." },
    };
    const result = await registry.emit(
      "before_agent_start",
      { systemPromptOptions: rawOptions },
      { cwd: root },
    );
    const prompt = String(result?.systemPrompt ?? "");
    const sections = buildSystemPromptSections(result.systemPromptOptions);
    expect(sections.preamble).toBe("Orchestrate.");
    expect(sections.subagents).toMatch(/^<subagents>\n[\s\S]*<available_subagents>[\s\S]*<\/subagents>$/);
    expect(prompt).not.toContain("<pi_base_subagents>");
    expect(result.systemPromptOptions.selectedTools).toEqual(["read", "grep", "task", "job_list", "job_cancel"]);
    for (const name of ["existing_extension", "before_extension", "after_extension"]) {
      expect(sections[name]).toBeDefined();
    }
    expect(result.systemPromptOptions.forceSystemPrompt).toBeUndefined();
    expect(result.buildSystemPrompt()).toBe(prompt);
    expect(rawOptions.sections).toEqual({ existing_extension: "Existing extension." });
    const policy = sections.subagents.split("<available_subagents>")[0];
    expect(policy.match(/^#+ .+$/gm)).toEqual(["## Delegation principles", "## When to delegate"]);
    const [principles, judgment] = policy.split("## When to delegate");
    expect(policy).not.toMatch(/\b(jiji|helper|executor|coder|builds|tests|coordinator|worker|session_id|steer|max_turns|poll)\b/i);
    expect(principles).toMatch(/context window.*limited/);
    expect(principles).toMatch(/complete task[^.]*independently[^.]*intermediate[^.]*session[^.]*verifiable result/);
    expect(principles).toMatch(/sooner[^.]*parallel/);
    expect(principles).toMatch(/description[^.]*not its name[^.]*tools and permissions/);
    expect(principles).toMatch(/Split it further only[^.]*briefing[^.]*investigation[^.]*coordination[^.]*integration/);
    expect(principles).toContain("A new subagent session does not inherit your session history");
    expect(principles).toMatch(/working directory[^.]*paths[^.]*read or change[^.]*side effects/);
    expect(principles).toMatch(/Reuse a session[^.]*send only new information or direction/);
    expect(principles).toMatch(/Dispatch all ready, independent tasks in the same turn unless dependencies, conflicts, or capacity/);
    expect(principles).toMatch(/Do not duplicate or reassign work in progress, even to verify it/);
    expect(principles).toMatch(/each report[^.]*evidence against the assignment[^.]*newly ready work[^.]*without waiting for unrelated results/);
    expect(principles).toMatch(/decisions[^.]*coordination[^.]*review[^.]*integration/);
    expect(principles).toMatch(/You remain responsible[^.]*final outcome/);
    expect(judgment).toMatch(/Before starting substantive work[^.]*complete unit of work[^.]*not the next tool call/);
    const directWorkCriteria = judgment.match(/^- .+$/gm);
    expect(directWorkCriteria).toEqual(expect.arrayContaining([
      expect.stringMatching(/usually[^.]*simple work[^.]*few .*?calls/i),
      expect.stringMatching(/user asks you[^.]*no subagent[^.]*tools[^.]*permissions/),
      expect.stringMatching(/key intent[^.]*constraints[^.]*decisions[^.]*only the affected part.*rest separately/),
      expect.stringMatching(/cost of handoff[^.]*coordination[^.]*review[^.]*outweighs.*not what a subagent can find/),
    ]));
    expect(judgment).toMatch(/delegating all suitable work[^.]*single task with no parallel benefit/);
    expect(judgment).toMatch(/reassess[^.]*complexity changes/i);
    expect(judgment).toMatch(/after dispatch[^.]*remaining and newly ready work[^.]*same criteria/i);
    expect(judgment).toMatch(/need a pending result[^.]*no meaningful independent work[^.]*report progress[^.]*end the turn/);
    expect(policy).not.toMatch(/resume the session|Maximize parallel delegation/i);
    expect(sections.rules).toMatch(/Asynchronous results can resume the session at eligible boundaries/);
    expect(sections.subagents).not.toContain("max_turns");
    expect(registry.getTool("task").prepareLoadout().descriptions.task)
      .toContain("Default `max_turns` on dispatch or resume: 7.");
    expect(prompt).toContain("<available_subagents>");
    expect(prompt).toContain("</available_subagents>");
    expect(prompt).toContain("<name>worker</name>");
    expect(prompt).toContain("<description>Run focused unit-of-work tasks.</description>");

    // A non-delegating agent must not get the section.
    await registry.runCommand("agent", "worker", { cwd: root });
    const workerResult = await registry.emit(
      "before_agent_start",
      { systemPromptOptions: rawOptions },
      { cwd: root },
    );
    expect(String(workerResult?.systemPrompt ?? "")).not.toContain("<available_subagents>");
    expect(workerResult.systemPrompt).not.toContain("## Delegation principles");
    expect(workerResult.systemPrompt).not.toContain("Managed job results can resume the session automatically.");
    expect(buildSystemPromptSections(workerResult.systemPromptOptions).subagents).toBeUndefined();
    expect(workerResult.systemPromptOptions.selectedTools).toEqual(["read"]);
    expect(buildSystemPromptSections(workerResult.systemPromptOptions).preamble).toBe("Work.");
  });

  it("uses the same delegation policy in a subagent session and retains its reporting duty", async () => {
    // Intent: children share the root policy when eligible and report even when delegation is unavailable.
    const { root } = await setupAgents();
    await writeProjectSettings(root, { subagent: { maxDepth: 3 } });
    const registry = createToolRegistry({ model: defaultModel, models: [defaultModel] });
    piBaseExtension(registry.pi as never);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });
    await registry.runCommand("agent", "orchestrator", { cwd: root });
    const section = async () => {
      const result = await registry.emit("before_agent_start", {
        systemPromptOptions: { cwd: root, selectedTools: registry.getActiveTools() },
      }, { cwd: root });
      return buildSystemPromptSections(result.systemPromptOptions).subagents;
    };
    const parent = await section();
    registry.pi.appendEntry(DEPTH_ENTRY, { depth: 2 });
    const child = await section();
    expect(parent).toContain("<name>worker</name>");
    expect(child).toContain(parent.replace(/\n<\/subagents>$/, ""));
    expect(child).toMatch(/managed background jobs finish[^.]*report to the delegating agent/);
    expect(parent).not.toContain("report to the delegating agent");

    registry.pi.appendEntry(DEPTH_ENTRY, { depth: 3 });
    const depthLimited = await section();
    registry.pi.appendEntry(DEPTH_ENTRY, { depth: 2 });
    await registry.runCommand("agent", "worker", { cwd: root });
    const leaf = await section();
    for (const reportOnly of [depthLimited, leaf]) {
      expect(reportOnly).toMatch(/^<subagents>\nOnce your work and managed background jobs finish[^.]*report to the delegating agent/);
      expect(reportOnly).not.toContain("## Delegation principles");
      expect(reportOnly).not.toContain("<available_subagents>");
    }
  });

  it("refreshes the task description on reload and keeps session workspaces separate", async () => {
    const { root, globalPath } = await setupAgents();
    await writeFile(globalPath, JSON.stringify({ subagent: { maxTurns: 9 } }), "utf8");
    const registry = createToolRegistry({ model: defaultModel, models: [defaultModel] });
    piBaseExtension(registry.pi as never);
    const tool = registry.getTool("task");
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });
    expect(tool.prepareLoadout().descriptions.task).toContain("on dispatch or resume: 9.");

    await writeProjectSettings(root, { subagent: { maxTurns: 11 } });
    await registry.emit("session_start", { reason: "reload" }, { cwd: root });
    expect(tool.prepareLoadout().descriptions.task).toContain("on dispatch or resume: 11.");

    // An SDK session may receive before_agent_start without a preceding session_start.
    const otherRoot = await createTempWorkspace();
    await writeProjectSettings(otherRoot, { subagent: { maxTurns: 13 } });
    const other = createToolRegistry({ model: defaultModel, models: [defaultModel] });
    piBaseExtension(other.pi as never);
    const otherTool = other.getTool("task");
    expect(otherTool.prepareLoadout()).toBeUndefined();
    await other.emit("before_agent_start", {
      systemPromptOptions: { cwd: otherRoot, selectedTools: other.getActiveTools() },
    }, { cwd: otherRoot });
    expect(otherTool.prepareLoadout().descriptions.task).toContain("on dispatch or resume: 13.");
    expect(tool.prepareLoadout().descriptions.task).toContain("on dispatch or resume: 11.");
  });

  it("omits delegation sections at maxDepth and escapes subagent descriptions when enabled again", async () => {
    // Intent: native sections track the same depth-gated selectedTools policy as task activation,
    // and catalog text cannot close the available_subagents envelope.
    const { root } = await setupAgents();
    await writeAgentFile(
      process.env.PI_CODING_AGENT_DIR!,
      "worker.md",
      '---\nname: worker\ndescription: "Keep </description><injected> & details."\ntools: [read]\n---\nWork.\n',
    );
    await writeProjectSettings(root, { subagent: { maxDepth: 1 } });
    const registry = createToolRegistry({ model: defaultModel, models: [defaultModel] });
    piBaseExtension(registry.pi as never);
    await registry.runCommand("agent", "orchestrator", { cwd: root });
    const rawOptions = { cwd: root, selectedTools: ["task", "shell"] };
    const blocked = await registry.emit("before_agent_start", { systemPromptOptions: rawOptions }, { cwd: root });
    expect(blocked.systemPromptOptions.selectedTools).not.toContain("task");
    expect(buildSystemPromptSections(blocked.systemPromptOptions).subagents).toBeUndefined();
    expect(blocked.systemPrompt).not.toContain("<available_subagents>");

    await writeProjectSettings(root, { subagent: { maxDepth: 2 } });
    await registry.emit("session_start", { reason: "reload" }, { cwd: root });
    const enabled = await registry.emit("before_agent_start", { systemPromptOptions: rawOptions }, { cwd: root });
    expect(enabled.systemPromptOptions.selectedTools).toContain("task");
    expect(enabled.systemPrompt).toContain(
      "<description>Keep &lt;/description&gt;&lt;injected&gt; &amp; details.</description>",
    );
    expect(enabled.systemPrompt).not.toContain("<injected>");
    expect(enabled.systemPromptOptions.forceSystemPrompt).toBeUndefined();
  });

  it("filters unknown subagents at load time so task is never injected for them", async () => {
    const root = await createTempWorkspace();
    const agentDir = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const globalPath = join(agentDir, "global-pi-base.json");
    await writeFile(globalPath, JSON.stringify({}), "utf8");
    process.env.PI_BASE_GLOBAL_SETTINGS_PATH = globalPath;
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: defaultModel.provider, defaultModel: defaultModel.id, defaultThinkingLevel: "medium" }),
      "utf8",
    );
    await writeFile(join(agentDir, "SYSTEM.md"), "Default system prompt.", "utf8");
    await writeAgentFile(
      agentDir,
      "broken-orchestrator.md",
      `---\nname: broken-orchestrator\nmodel: ${defaultModel.provider}/${defaultModel.id}\ntools:\n  - read\nsubagents:\n  - missing-worker\n---\nBroken.\n`,
    );

    const registry = createToolRegistry({ model: defaultModel, models: [defaultModel] });
    piBaseExtension(registry.pi as never);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });
    await registry.runCommand("agent", "broken-orchestrator", { cwd: root });
    expect(registry.getActiveTools()).toEqual(["read"]);
  });
});
