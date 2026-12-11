// Intent: legacy render keys take the established runtime-warning path without breaking unrelated settings.
import { loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import piBaseExtension from "../index.js";
import { registerGlobalAgentsFile } from "../src/global-agents.js";
import type { ContextFilePolicy } from "../src/pi-session.js";
import { loadRuntimePiBaseSettings, reloadRuntimePiBaseSettings } from "../src/runtime-settings.js";
import { createTempWorkspace, createToolRegistry } from "./helpers.js";

let root: string;
let agentDir: string;
let configPath: string;
let cwd: string;
let defaultPath: string;
let projectPath: string;

async function writeFixture(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, "utf8");
}

beforeEach(async () => {
  root = await createTempWorkspace();
  const home = join(root, "home");
  cwd = join(home, "workspace", "project");
  agentDir = join(home, ".pi", "agent");
  configPath = join(agentDir, "pi-base.json");
  defaultPath = join(home, ".agents", "AGENTS.md");
  projectPath = join(cwd, "AGENTS.md");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_BASE_GLOBAL_SETTINGS_PATH", configPath);
  await writeFixture(join(agentDir, "AGENTS.override.md"), "Legacy global rule.");
  await writeFixture(projectPath, "Project rule.");
});

afterEach(async () => {
  reloadRuntimePiBaseSettings(cwd);
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function start(contextFiles = loadProjectContextFiles({ cwd, agentDir })) {
  const registry = createToolRegistry({ cwd });
  piBaseExtension(registry.pi as never, { contextFilePolicy: { agentDir } });
  return {
    registry,
    prompt: () => registry.emit("before_agent_start", { systemPromptOptions: { cwd, contextFiles } }),
  };
}

describe("global agent instructions", () => {
  it("uses the configured file once, replacing the default and keeping project rules", async () => {
    // Intent: a configured file that Pi also discovers as an ancestor should not be duplicated.
    const chosenPath = join(dirname(cwd), "AGENTS.md");
    await writeFixture(defaultPath, "Default global rule.");
    await writeFixture(chosenPath, "Chosen global rule.");
    // A conflicting session profile must not override the explicit settings path.
    const overridePath = join(root, "override.json");
    vi.stubEnv("PI_BASE_GLOBAL_SETTINGS_PATH", overridePath);
    await writeFixture(configPath, JSON.stringify({ globalAgentsFile: null }));
    await writeFixture(overridePath, JSON.stringify({ globalAgentsFile: "~/workspace/AGENTS.md" }));

    const result = await start().prompt();
    expect(result.systemPromptOptions.contextFiles).toEqual([
      { path: chosenPath, content: "Chosen global rule." },
      { path: projectPath, content: "Project rule." },
    ]);
  });

  it("replaces the old global file even when the agent directory is a project ancestor", async () => {
    // Pi can discover the same directory under both the profile path and a project ancestor alias.
    const alias = join(root, "linked-profile");
    await symlink(agentDir, alias, "junction");
    cwd = join(alias, "workspace", "project");
    projectPath = join(cwd, "AGENTS.md");
    const ancestorPath = join(dirname(cwd), "AGENTS.md");
    const legacyPath = join(agentDir, "AGENTS.override.md");
    await writeFixture(ancestorPath, "Ancestor rule.");
    await writeFixture(projectPath, "Project rule.");
    await writeFixture(defaultPath, "Default global rule.");
    const { prompt } = start();
    const expectedProject = [
      { path: ancestorPath, content: "Ancestor rule." },
      { path: projectPath, content: "Project rule." },
    ];
    expect((await prompt()).systemPromptOptions.contextFiles).toEqual([
      { path: defaultPath, content: "Default global rule." }, ...expectedProject,
    ]);
    await writeFixture(configPath, JSON.stringify({ globalAgentsFile: null }));
    expect((await prompt()).systemPromptOptions.contextFiles).toEqual(expectedProject);
    await writeFixture(configPath, JSON.stringify({ globalAgentsFile: legacyPath }));
    expect((await prompt()).systemPromptOptions.contextFiles).toEqual([
      { path: legacyPath, content: "Legacy global rule." }, ...expectedProject,
    ]);
  });

  it("clears only contextFiles for an explicit opt-out and leaves unclassified context alone", async () => {
    // Simulate a custom loader or earlier hook supplying context even when policy disables it.
    const supplied = [{ path: projectPath, content: "Host rule." }];
    const appendSystemPrompt = "Host append prompt.";
    // Isolate the context hook from other runtime settings consumers; a read here would warn.
    await writeFixture(configPath, "not JSON");
    const emitWithPolicy = async (policy?: ContextFilePolicy) => {
      const registry = createToolRegistry({ cwd });
      registerGlobalAgentsFile(registry.pi as never, () => policy);
      const result = await registry.emit("before_agent_start", {
        systemPromptOptions: { cwd, contextFiles: supplied, appendSystemPrompt },
      });
      expect(registry.getNotifications()).toEqual([]);
      return result.systemPromptOptions;
    };
    expect(await emitWithPolicy()).toMatchObject({ contextFiles: supplied, appendSystemPrompt });
    expect(await emitWithPolicy({ agentDir, noContextFiles: true })).toMatchObject({
      contextFiles: [], appendSystemPrompt,
    });
  });

  it("omits the old global file if the new default does not exist", async () => {
    // Intent: the previous global path must not reappear as a silent fallback.
    const { registry, prompt } = start();
    const result = await prompt();
    expect(result.systemPromptOptions.contextFiles).toEqual([{ path: projectPath, content: "Project rule." }]);
    expect(registry.getNotifications()).toEqual([]);
  });

  it("honors a null setting even if the default global file exists", async () => {
    // Intent: disabling the global file must not affect native project instructions.
    await writeFixture(defaultPath, "Default global rule.");
    await writeFixture(configPath, JSON.stringify({ globalAgentsFile: null }));
    const result = await start().prompt();
    expect(result.systemPromptOptions.contextFiles).toEqual([{ path: projectPath, content: "Project rule." }]);
  });

  it("deduplicates a global rule linked from a project but keeps the configured path", async () => {
    // Intent: a different path to the same file must not send identical instructions twice.
    await writeFixture(defaultPath, "Shared rule.");
    await rm(projectPath);
    await symlink(defaultPath, projectPath, "file");
    const result = await start().prompt();
    expect(result.systemPromptOptions.contextFiles).toEqual([{ path: defaultPath, content: "Shared rule." }]);
  });

  it("starts from a project with invalid render settings without losing global instructions or deny rules", async () => {
    // Match CLI registration with process.cwd() at the broken project, then exercise session hooks.
    const settingsPath = join(cwd, ".pi", "pi-base.json");
    await writeFixture(defaultPath, "Global rule.");
    await writeFixture(configPath, JSON.stringify({ render: { collapsedToolResultLines: 8 } }));
    await writeFixture(settingsPath, JSON.stringify({
      render: { collapsedToolResultLines: -1, collapsedToolResultMaxChars: 100 },
      permission: "deny",
      subagent: { maxTurns: 7 },
    }));
    const processCwd = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    let session: ReturnType<typeof start>;
    try {
      session = start();
    } finally {
      processCwd.mockRestore();
    }
    const { registry, prompt } = session;
    await registry.emit("session_start", { reason: "startup" });
    expect(loadRuntimePiBaseSettings(cwd).settings).toMatchObject({
      render: { collapsedToolResultLines: 8 },
      subagent: { maxTurns: 7 },
    });
    expect(loadRuntimePiBaseSettings(cwd).settings.render?.collapsedToolResultMaxChars).toBeUndefined();
    const result = await prompt();
    expect(result.systemPromptOptions.contextFiles).toEqual([
      { path: defaultPath, content: "Global rule." },
      { path: projectPath, content: "Project rule." },
    ]);
    expect(await registry.emit("tool_call", { toolName: "write", input: { path: "out.txt" } })).toMatchObject({ block: true });
    await registry.emit("session_start", { reason: "startup" });
    expect(registry.getNotifications().filter(({ message }) => message.includes("render.collapsedToolResultLines"))).toEqual([
      { message: expect.stringContaining(settingsPath), variant: "warning" },
    ]);
  });

  it("keeps the configured global instructions when global render options are invalid", async () => {
    // The global-only load must apply the same render fallback without warning a second time.
    const chosenPath = join(dirname(cwd), "chosen.md");
    await writeFixture(chosenPath, "Chosen global rule.");
    await writeFixture(configPath, JSON.stringify({
      globalAgentsFile: chosenPath,
      render: { collapsedToolResultMaxChars: { read: -1 } },
    }));
    const { registry, prompt } = start();
    await registry.emit("session_start", { reason: "startup" });
    expect((await prompt()).systemPromptOptions.contextFiles).toEqual([
      { path: chosenPath, content: "Chosen global rule." },
      { path: projectPath, content: "Project rule." },
    ]);
    expect(registry.getNotifications()).toEqual([
      { message: expect.stringContaining("render.collapsedToolResultMaxChars.read"), variant: "warning" },
    ]);
  });

  it.each(["collapsedToolResultLines", "collapsedToolResultMaxChars"])("warns through runtime settings for legacy render.%s.bash", async (key) => {
    // Intent: the renamed render key is diagnosed through the existing warning channel rather than silently accepted.
    await writeFixture(configPath, JSON.stringify({ render: { [key]: { bash: 5 } } }));
    const { registry } = start();
    await registry.emit("session_start", { reason: "startup" }, { cwd });
    expect(registry.getNotifications()).toEqual([
      { message: expect.stringContaining(`render.${key}.bash`), variant: "warning" },
    ]);
  });

  it("does not permit tool calls when both render and permissions are invalid", async () => {
    // Pi blocks tool execution when the tool_call hook rejects; render fallback must not return empty settings.
    await writeFixture(join(cwd, ".pi", "pi-base.json"), JSON.stringify({
      render: { collapsedToolResultLines: -1 },
      permission: { write: { "*": "invalid" } },
    }));
    const { registry } = start();
    await expect(registry.emit("tool_call", { toolName: "write", input: { path: "out.txt" } })).rejects.toThrow("permission.write.*");
  });
});
