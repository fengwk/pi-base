import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_AGENT_NAME, loadAgentCatalog } from "../src/agent-catalog.js";
import {
  evaluateAgentToolPolicy,
  filterVisibleSkills,
  findUnknownAllowlistEntries,
  getAvailableTools,
  getDeclarableToolNames,
  inspectBranchToolHistory,
  isToolAllowedForModel,
  matchesNamePattern,
  sameOrderedTools,
  sameTools,
  skillsRenderableInPrompt,
  type RegisteredToolInfo,
} from "../src/agent-tool-policy.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-base-agent-catalog-"));
  tempDirs.push(dir);
  return dir;
}

function makeTool(name: string, exposure?: RegisteredToolInfo["exposure"]): RegisteredToolInfo {
  return { name, description: name, parameters: {}, ...(exposure ? { exposure } : {}) } as RegisteredToolInfo;
}

function makeModel(provider: string, id: string): Model<Api> {
  return { provider, id } as Model<Api>;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("agent-catalog", () => {
  it("parses valid agents, filters unknown subagents, detects duplicates/reserved/legacy bash, and survives symlink cycles", () => {
    // Intent: catalog loading is pure filesystem parsing with deterministic sorting and diagnostic reporting.
    const agentDir = makeTempDir();
    const agentsDir = join(agentDir, "agents");
    const nestedDir = join(agentsDir, "nested");
    mkdirSync(nestedDir, { recursive: true });

    writeFileSync(join(agentsDir, "worker.md"), `---
name: worker
description: Worker role
model: openai/gpt-5
thinkingLevel: medium
tools: [read, shell, bash, jobs, read]
skills: [alpha, alpha]
subagents: [reviewer, missing-role]
---

Work carefully.
`, "utf8");
    writeFileSync(join(nestedDir, "reviewer.md"), `---
name: reviewer
description: Reviewer role
tools: [read]
---

Review changes.
`, "utf8");
    writeFileSync(join(nestedDir, "duplicate.md"), `---
name: reviewer
---
`, "utf8");
    writeFileSync(join(agentsDir, "reserved.md"), `---
name: default
---
`, "utf8");
    writeFileSync(join(agentsDir, "invalid.md"), `---
name: broken
thinkingLevel: bogus
---
`, "utf8");
    symlinkSync(agentsDir, join(nestedDir, "loop"));

    const catalog = loadAgentCatalog(agentDir);
    expect(catalog.agents.map((a) => a.name)).toEqual([DEFAULT_AGENT_NAME, "reviewer", "worker"]);

    const worker = catalog.byName.get("worker");
    expect(worker).toMatchObject({
      name: "worker",
      description: "Worker role",
      model: { provider: "openai", modelId: "gpt-5" },
      thinkingLevel: "medium",
      tools: ["read", "shell", "bash", "jobs"],
      skills: ["alpha"],
      subagents: ["reviewer"],
      prompt: "Work carefully.",
    });
    expect(catalog.diagnostics).toEqual(expect.arrayContaining([
      expect.stringContaining('tool "bash" was renamed to "shell"'),
      expect.stringContaining('tool "jobs" was split into "job_list", "job_cancel", and "job_wait"'),
      expect.stringContaining('duplicate agent name "reviewer"'),
      expect.stringContaining('reserved name "default"'),
      expect.stringContaining('invalid thinkingLevel "bogus"'),
      expect.stringContaining('unknown subagents [missing-role]'),
    ]));
  });
});

describe("agent-tool-policy", () => {
  it("computes explicit vs implicit declarations, derived jobs order, delegation, deferred exposure, and model-only nested rules", () => {
    // Intent: pure tool policy calculation reproduces allowlist, model rules, runtimeOwned jobs, and exposure contracts.
    const allTools = [
      makeTool("read"),
      makeTool("shell"),
      makeTool("job_list"),
      makeTool("job_cancel"),
      makeTool("job_wait", "model-only"),
      makeTool("task"),
      makeTool("search_only", "deferred"),
      makeTool("root_only", "model-only"),
      makeTool("secret", "hidden"),
    ];
    const available = getAvailableTools(allTools);
    expect(available.map((t) => t.name)).not.toContain("secret");
    expect(getDeclarableToolNames(available)).toEqual(["read", "shell", "job_list", "job_cancel", "job_wait", "task", "root_only"]);

    const defaultToolNames = ["read", "job_list", "job_cancel", "job_wait", "shell"];
    const runtimeOwned = new Set(["job_list", "job_cancel", "job_wait", "task"]);
    const model = makeModel("anthropic", "claude-sonnet-4");

    // Implicit agent with defaultToolNames preserves job tools position and derives task when delegating.
    const implicitPolicy = evaluateAgentToolPolicy({
      agent: { subagents: ["worker"] },
      availableTools: available,
      model,
      origin: defaultToolNames,
      rules: { root_only: ["anthropic/*"] },
      runtimeOwned,
      taskToolName: "task",
      canDelegateNow: true,
      defaultToolNames,
    });
    expect(implicitPolicy.declared).toEqual(["read", "job_list", "job_cancel", "job_wait", "shell", "root_only", "task"]);
    expect(implicitPolicy.missingJobTools).toEqual([]);
    expect(implicitPolicy.callable("search_only")).toBe(true);
    expect(implicitPolicy.callable("root_only", false)).toBe(true);
    expect(implicitPolicy.callable("root_only", true)).toBe(false);
    expect(implicitPolicy.callable("job_wait", false)).toBe(true);
    expect(implicitPolicy.callable("job_wait", true)).toBe(false);
    expect(implicitPolicy.callable("job_list", true)).toBe(true);
    expect(implicitPolicy.callable("job_cancel", true)).toBe(true);

    // Explicit allowlist appends job tools when shell is present and blocks unlisted tools.
    const explicitPolicy = evaluateAgentToolPolicy({
      agent: { tools: ["read", "shell"] },
      availableTools: available,
      model,
      origin: ["read"],
      rules: undefined,
      runtimeOwned,
      taskToolName: "task",
      canDelegateNow: false,
    });
    expect(explicitPolicy.declared).toEqual(["read", "shell", "job_list", "job_cancel", "job_wait"]);
    expect(explicitPolicy.callable("read")).toBe(true);
    expect(explicitPolicy.callable("job_list")).toBe(true);
    expect(explicitPolicy.callable("job_cancel")).toBe(true);
    expect(explicitPolicy.callable("job_wait")).toBe(true);
    expect(explicitPolicy.callable("search_only")).toBe(false);

    // Reports missingJobTools individually when one job tool is excluded without dropping the others.
    const noWaitPolicy = evaluateAgentToolPolicy({
      agent: { tools: ["shell"] },
      availableTools: available.filter((t) => t.name !== "job_wait"),
      model,
      origin: [],
      rules: undefined,
      runtimeOwned,
      canDelegateNow: false,
    });
    expect(noWaitPolicy.declared).toEqual(["shell", "job_list", "job_cancel"]);
    expect(noWaitPolicy.missingJobTools).toEqual(["job_wait"]);

    // "constrain" mode treats an explicit allowlist as an authorization ceiling over origin:
    // narrows to origin, strips unlisted tools, admits explicitly sourced ceiling tools, and reports modelBlocked.
    const ceilingPolicy = evaluateAgentToolPolicy({
      agent: { tools: ["read", "shell", "search_only"], subagents: ["worker"] },
      availableTools: [...available, makeTool("late_mcp"), makeTool("unlisted"), makeTool("task")],
      model,
      origin: ["read", "unlisted"],
      rules: { root_only: ["anthropic/*"], late_mcp: ["anthropic/*"], task: ["openai/*"] },
      runtimeOwned,
      taskToolName: "task",
      canDelegateNow: true,
      policyOptions: {
        mode: "constrain",
        admit: new Set(["late_mcp", "task", "unlisted"]),
        deriveJobs: "never",
      },
    });
    expect(ceilingPolicy.declared).toEqual(["read", "late_mcp"]);
    expect(ceilingPolicy.modelBlocked).toEqual(["task"]);
    expect(ceilingPolicy.callable("shell")).toBe(true);
    expect(ceilingPolicy.callable("unlisted")).toBe(false);

    // "constrain" mode defaults to deriveJobs: "on-admit": restores jobs when a starter (task) is
    // genuinely newly admitted, but does NOT reopen omitted jobs when shell was already in origin
    // and the admitted task candidate stayed blocked by toolModels.
    const restoredTaskPolicy = evaluateAgentToolPolicy({
      agent: { tools: ["read"], subagents: ["worker"] },
      availableTools: [...available, makeTool("task")],
      model: makeModel("openai", "gpt-5"),
      origin: ["read"],
      rules: { task: ["openai/*"] },
      runtimeOwned,
      taskToolName: "task",
      canDelegateNow: true,
      policyOptions: {
        mode: "constrain",
        admit: new Set(["task"]),
      },
    });
    expect(restoredTaskPolicy.declared).toEqual(["read", "task", "job_list", "job_cancel", "job_wait"]);
    expect(restoredTaskPolicy.modelBlocked).toEqual([]);

    const blockedStarterPolicy = evaluateAgentToolPolicy({
      agent: { tools: ["read", "shell"], subagents: ["worker"] },
      availableTools: [...available, makeTool("task")],
      model: makeModel("openai", "gpt-5"),
      origin: ["read", "shell"],
      rules: { task: [] },
      runtimeOwned,
      taskToolName: "task",
      canDelegateNow: true,
      policyOptions: {
        mode: "constrain",
        admit: new Set(["task"]),
      },
    });
    expect(blockedStarterPolicy.declared).toEqual(["read", "shell"]);
    expect(blockedStarterPolicy.modelBlocked).toEqual(["task"]);
    expect(blockedStarterPolicy.missingJobTools).toEqual([]);

    const turnPolicy = evaluateAgentToolPolicy({
      agent: { tools: ["read", "shell", "search_only", "late_mcp"], subagents: ["worker"] },
      availableTools: [...available, makeTool("late_mcp")],
      model,
      origin: ["read", "search_only", "shell"],
      rules: { root_only: ["anthropic/*"] },
      runtimeOwned,
      taskToolName: "task",
      canDelegateNow: true,
      policyOptions: {
        mode: "constrain",
        admit: new Set(["late_mcp"]),
        deriveJobs: "never",
      },
    });
    expect(turnPolicy.declared).toEqual(["read", "search_only", "shell", "late_mcp"]);
    expect(turnPolicy.missingJobTools).toEqual([]);
  });

  it("evaluates model patterns, skill filters, allowlist diffs, tool comparisons, and branch tool history", () => {
    // Intent: pure helper contracts for model patterns, skills, and transcript history remain independent of runtime wiring.
    expect(matchesNamePattern("anthropic/*", "anthropic/claude-4")).toBe(true);
    expect(matchesNamePattern("openai/gpt-5", "anthropic/claude-4")).toBe(false);
    expect(isToolAllowedForModel({ special: ["openai/*"] }, "special", undefined)).toBe(false);
    expect(isToolAllowedForModel({ special: ["openai/*"] }, "special", makeModel("openai", "gpt-5"))).toBe(true);

    const skills = [
      { name: "git-diff", disableModelInvocation: false } as Skill,
      { name: "git-cli", disableModelInvocation: true } as Skill,
      { name: "other", disableModelInvocation: false } as Skill,
    ];
    expect(filterVisibleSkills(skills, ["git-*"]).map((s) => s.name)).toEqual(["git-diff", "git-cli"]);
    expect(skillsRenderableInPrompt(skills).map((s) => s.name)).toEqual(["git-diff", "other"]);
    expect(findUnknownAllowlistEntries(["git-*", "missing"], "skills", ["git-diff"])).toEqual(["missing"]);
    expect(findUnknownAllowlistEntries(["read", "missing"], "tools", ["read"])).toEqual(["missing"]);

    expect(sameTools(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameOrderedTools(["a", "b"], ["b", "a"])).toBe(false);

    const catalog = {
      byName: new Map([
        [DEFAULT_AGENT_NAME, { name: DEFAULT_AGENT_NAME, filePath: "SYSTEM.md" }],
        ["restricted", { name: "restricted", filePath: "restricted.md", tools: ["read"] }],
      ]),
    };
    const history = inspectBranchToolHistory([
      {
        type: "message",
        message: { role: "system", toolsAdded: [{ name: "read", description: "", parameters: {} }] } as never,
      },
      { type: "custom", customType: "pi-base-agent-state", data: { name: "restricted" } },
      {
        type: "message",
        message: { role: "system", toolsAdded: [] } as never,
      },
    ], catalog, "pi-base-agent-state");
    expect(history).toEqual({
      hasSystemMessage: true,
      lastSystemVerifiedImplicit: false,
      verifiedImplicitTools: ["read"],
    });
  });
});
