// Intent: validate the shell rename through public settings loading and retain actionable legacy-key failures.
import { describe, expect, it } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { loadPiBaseSettings, loadPiBaseSettingsWithRenderFallback } from "../src/config.js";
import { LspDiscoveryResolver } from "../src/lsp/discovery.js";
import { createTempWorkspace } from "./helpers.js";

async function withTempGlobalSettings<T>(run: (globalPath: string) => Promise<T> | T): Promise<T> {
  const previous = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  const root = await createTempWorkspace();
  const globalPath = join(root, "global-settings.json");
  process.env.PI_BASE_GLOBAL_SETTINGS_PATH = globalPath;
  try {
    return await run(globalPath);
  } finally {
    if (previous === undefined) {
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    } else {
      process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previous;
    }
  }
}

function testExecutableName(name: string): string {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

function testExecutableContent(): string {
  return process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n";
}

describe("pi-base config", () => {
  it("loads the checked-in example config", async () => {
    // Intent: the direct-copy example must remain schema-valid without environment-specific integrations.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    const example = await readFile(new URL("../examples/pi-base.json", import.meta.url), "utf8");
    await writeFile(join(projectDir, "pi-base.json"), example, "utf8");

    await withTempGlobalSettings(() => {
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.defaultAgent).toBe("jiji");
      expect(loaded.settings.lsp).toBeUndefined();
      expect(loaded.settings.notify).toBeUndefined();
      expect(loaded.settings).not.toHaveProperty("mcp");
      expect(loaded.settings.compactionModel).toBeUndefined();
      expect(loaded.settings.compactionThinkingLevel).toBeUndefined();
      expect(loaded.settings.contextCompression).toBeUndefined();
      expect(loaded.settings.yolo).toBeUndefined();
      expect(loaded.settings.permission?.write).toEqual([{ pattern: "*", action: "ask" }]);
      expect(loaded.settings.subagent?.maxTotalConcurrency).toBe(8);
    });
  });

  it("accepts a home-relative globalAgentsFile and an explicit opt-out", async () => {
    // Intent: the path is relative to the user's home, never to the current project.
    const cwd = await createTempWorkspace();
    await withTempGlobalSettings(async (globalPath) => {
      await writeFile(globalPath, JSON.stringify({ globalAgentsFile: "~/dotfiles/instructions.md" }));
      expect(loadPiBaseSettings(cwd).settings.globalAgentsFile).toBe(join(homedir(), "dotfiles", "instructions.md"));
      await writeFile(globalPath, JSON.stringify({ globalAgentsFile: null }));
      expect(loadPiBaseSettings(cwd).settings.globalAgentsFile).toBeNull();
      await writeFile(globalPath, JSON.stringify({ globalAgentsFile: "docs/instructions.md" }));
      expect(() => loadPiBaseSettings(cwd)).toThrow(/globalAgentsFile must be an absolute path/);
    });
  });

  it("rejects globalAgentsFile in project settings", async () => {
    // Intent: a project cannot select a local file to inject as the user's global instructions.
    const cwd = await createTempWorkspace();
    await mkdir(join(cwd, ".pi"));
    await writeFile(join(cwd, ".pi", "pi-base.json"), JSON.stringify({ globalAgentsFile: "/other/instructions.md" }));
    await withTempGlobalSettings(() => {
      expect(() => loadPiBaseSettings(cwd)).toThrow(/globalAgentsFile may only be set in global settings/);
    });
  });

  it("loads project settings and overrides global lsp server entries", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    const projectPath = join(projectDir, "pi-base.json");
    const globalServers = { jdtls: { command: ["global-jdtls"], extensions: [".java"] } };
    const projectServers = { jdtls: { command: ["project-jdtls"], extensions: [".java"] }, gopls: { command: ["gopls"], extensions: [".go"] } };
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(globalPath, JSON.stringify({ lsp: { servers: globalServers } }), "utf8");
      await writeFile(projectPath, JSON.stringify({ lsp: { servers: projectServers } }), "utf8");
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.lsp?.servers?.jdtls?.command).toEqual(["project-jdtls"]);
      expect(loaded.settings.lsp?.servers?.gopls?.command).toEqual(["gopls"]);
    });
  });

  it.each(["global", "project"])("rejects legacy MCP config in the %s settings with a migration hint", async (scope) => {
    // Intent: old MCP settings must never be silently ignored or start a custom transport.
    // Cover both settings layers, including empty/disabled and malformed legacy values.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      const filePath = scope === "global" ? globalPath : join(projectDir, "pi-base.json");
      for (const mcp of [{ servers: { mm: { type: "local", command: ["mock-mcp"] } } }, {}, null, false, []]) {
        await writeFile(filePath, JSON.stringify({ mcp }), "utf8");
        expect(() => loadPiBaseSettings(root)).toThrow(`Invalid pi-base settings at ${filePath}: settings.mcp is no longer supported.`);
        expect(() => loadPiBaseSettings(root)).toThrow(/native mcp\.json.*\.pi\/mcp\.json.*"mcpServers".*exposure: "direct"/);
        expect(() => loadPiBaseSettings(root)).toThrow(/Remove "mcp" from pi-base\.json/);
      }
    });
  });

  it("leaves native MCP configuration to the host", async () => {
    // Intent: host mcp.json is a separate contract, not parsed/merged by pi-base.
    const root = await createTempWorkspace();
    await mkdir(join(root, ".pi"), { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(join(root, ".pi", "mcp.json"), JSON.stringify({
        mcpServers: { demo: { command: "demo", args: ["--stdio"], exposure: "direct" } },
      }), "utf8");
      await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ yolo: false }), "utf8");
      expect(loadPiBaseSettings(root).settings.yolo).toBe(false);
      expect(loadPiBaseSettings(root).settings).not.toHaveProperty("mcp");
    });
  });

  it("loads project settings from the nearest ancestor settings file", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    const childDir = join(root, "packages", "app", "src");
    await mkdir(projectDir, { recursive: true });
    await mkdir(childDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ lsp: { servers: { ts: { command: ["ts-lsp"], extensions: [".ts"] } } } }), "utf8");
      const loaded = loadPiBaseSettings(childDir);
      expect(loaded.projectPath).toBe(join(projectDir, "pi-base.json"));
      expect(loaded.settings.lsp?.servers?.ts?.command).toEqual(["ts-lsp"]);
    });
  });

  it("loads per-tool render settings from unified pi-base config and merges project overrides", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(globalPath, JSON.stringify({
        render: {
          collapsedToolResultLines: 12,
          collapsedToolResultMaxChars: 1000,
        },
      }), "utf8");
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        render: {
          collapsedToolResultLines: { read: 0, grep: 15 },
          collapsedToolResultMaxChars: { read: 200, echo: 20 },
        },
      }), "utf8");
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.render).toEqual({
        collapsedToolResultLines: { "*": 12, read: 0, grep: 15 },
        collapsedToolResultMaxChars: { "*": 1000, read: 200, echo: 20 },
      });
    });
  });


  it("rejects relative lsp command paths", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(
        join(projectDir, "pi-base.json"),
        JSON.stringify({ lsp: { servers: { ts: { command: ["./servers/mock-ts-lsp", "--stdio"], extensions: [".ts"] } } } }),
        "utf8",
      );
      expect(() => loadPiBaseSettings(root)).toThrowError(/command\[0\] must be a command on PATH or an absolute executable path/);
    });
  });

  it("expands ~/ and $HOME in lsp command paths", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(
        join(projectDir, "pi-base.json"),
        JSON.stringify({
          lsp: {
            servers: {
              ts: { command: ["$HOME/bin/mock-ts-lsp", "--stdio"], extensions: [".ts"] },
              js: { command: ["${HOME}/bin/mock-js-lsp", "--stdio"], extensions: [".js"] },
              py: { command: ["~/bin/mock-py-lsp", "--stdio"], extensions: [".py"] },
            },
          },
        }),
        "utf8",
      );
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.lsp?.servers?.ts?.command).toEqual([join(homedir(), "bin", "mock-ts-lsp"), "--stdio"]);
      expect(loaded.settings.lsp?.servers?.js?.command).toEqual([join(homedir(), "bin", "mock-js-lsp"), "--stdio"]);
      expect(loaded.settings.lsp?.servers?.py?.command).toEqual([join(homedir(), "bin", "mock-py-lsp"), "--stdio"]);
    });
  });

  it("expands HOME shortcuts in PI_BASE_GLOBAL_SETTINGS_PATH", async () => {
    // Intent: launcher-provided literal env overrides should resolve the same
    // HOME shortcuts as the rest of the config surface.
    const root = await createTempWorkspace();
    const previous = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    const globalDir = join(homedir(), `.pi-base-global-${process.pid}-${Date.now()}`);
    const globalPath = join(globalDir, "pi-base.json");
    const relativeToHome = globalPath.slice(homedir().length + 1).replace(/\\/g, "/");
    try {
      await mkdir(globalDir, { recursive: true });
      await writeFile(globalPath, JSON.stringify({ notify: { agentEnd: true } }), "utf8");
      process.env.PI_BASE_GLOBAL_SETTINGS_PATH = `~/${relativeToHome}`;
      const loaded = loadPiBaseSettings(root);
      expect(loaded.globalPath).toBe(globalPath);
      expect(loaded.settings.notify?.agentEnd).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previous;
      await rm(globalDir, { recursive: true, force: true });
    }
  });

  it("rejects non-HOME environment placeholders in lsp command paths", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(
        join(projectDir, "pi-base.json"),
        JSON.stringify({ lsp: { servers: { java: { command: ["$JAVA_HOME/bin/jdtls", "--stdio"], extensions: [".java"] } } } }),
        "utf8",
      );
      expect(() => loadPiBaseSettings(root)).toThrowError(/command\[0\] must be a command on PATH or an absolute executable path/);
    });
  });

  it("normalizes jdtls workspaceData baseDir and validates mode", async () => {
    // Intent: workspaceData is passed to jdtls command enhancement, so config
    // loading must normalize HOME shortcuts before the resolver sees it.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(
        join(projectDir, "pi-base.json"),
        JSON.stringify({
          lsp: {
            servers: {
              java: {
                command: ["jdtls"],
                extensions: [".java"],
                workspaceData: { mode: "process", baseDir: "$HOME/.cache/pi-base-jdtls" },
              },
            },
          },
        }),
        "utf8",
      );
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.lsp?.servers?.java?.workspaceData).toEqual({
        mode: "process",
        baseDir: join(homedir(), ".cache", "pi-base-jdtls"),
      });
    });
  });

  it("rejects invalid jdtls workspaceData values", async () => {
    // Intent: invalid modes would silently pick an unsafe workspace strategy;
    // rejecting at config load keeps the LSP lifecycle deterministic.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(
        join(projectDir, "pi-base.json"),
        JSON.stringify({ lsp: { servers: { java: { command: ["jdtls"], extensions: [".java"], workspaceData: { mode: "session" } } } } }),
        "utf8",
      );
      expect(() => loadPiBaseSettings(root)).toThrowError(/workspaceData\.mode/);
    });
  });

  it.each([
    ["non-object root", null, /settings must be a JSON object/],
    ["invalid lsp shape", { lsp: [] }, /lsp must be an object/],
    ["invalid lsp servers shape", { lsp: { servers: [] } }, /lsp\.servers must be an object keyed by server id/],
    ["invalid lsp entry", { lsp: { servers: { ts: [] } } }, /lsp\.servers\.ts must be an object/],
    ["invalid lsp command", { lsp: { servers: { ts: { command: "ts", extensions: [".ts"] } } } }, /command must be an array of strings/],
    ["empty lsp command", { lsp: { servers: { ts: { command: [], extensions: [".ts"] } } } }, /command must contain at least one entry/],
    ["empty lsp extensions", { lsp: { servers: { ts: { command: ["ts"], extensions: [] } } } }, /extensions must contain at least one entry/],
    ["invalid lsp timeout", { lsp: { servers: { ts: { command: ["ts"], extensions: [".ts"], requestTimeoutMs: 0 } } } }, /requestTimeoutMs/],
    ["invalid workspaceData object", { lsp: { servers: { ts: { command: ["ts"], extensions: [".ts"], workspaceData: [] } } } }, /workspaceData must be an object/],
    ["invalid workspaceData baseDir", { lsp: { servers: { ts: { command: ["ts"], extensions: [".ts"], workspaceData: { baseDir: "" } } } } }, /workspaceData\.baseDir/],
    ["invalid permission shape", { permission: [] }, /permission must be/],
    ["invalid permission rule", { permission: { shell: { "*": "maybe" } } }, /permission\.shell\.\*/],
    ["invalid toolModels shape", { toolModels: [] }, /toolModels must be an object/],
    ["toolModels wildcard tool name", { toolModels: { "web_*": ["xai/*"] } }, /must be an exact, non-empty tool name/],
    ["toolModels non-array rule", { toolModels: { web_search: "xai/*" } }, /toolModels\.web_search must be an array of strings/],
    ["toolModels unqualified model", { toolModels: { web_search: ["grok-4.7"] } }, /toolModels\.web_search\[0\] must use "provider\/model" format/],
    ["invalid render shape", { render: [] }, /render must be an object/],
    ["invalid render lines", { render: { collapsedToolResultLines: -1 } }, /collapsedToolResultLines/],
    ["invalid render line map", { render: { collapsedToolResultLines: { read: 1.5 } } }, /collapsedToolResultLines\.read/],
    ["invalid render chars", { render: { collapsedToolResultMaxChars: { read: -1 } } }, /collapsedToolResultMaxChars\.read/],
    ["invalid notify boolean", { notify: { permissionAsked: "yes" } }, /notify\.permissionAsked/],
    ["invalid notify suppression", { notify: { suppressCompletedAfterRejectionMs: -1 } }, /suppressCompletedAfterRejectionMs/],
    ["non-string compaction model", { compactionModel: 1 }, /compactionModel must be a string/],
    ["empty compaction model", { compactionModel: "   " }, /compactionModel must be a non-empty string/],
    ["missing compaction model id", { compactionModel: "google/" }, /compactionModel must use "provider\/model" format/],
    ["missing compaction provider", { compactionModel: "/gemini" }, /compactionModel must use "provider\/model" format/],
    ["invalid compaction model", { compactionModel: "google" }, /compactionModel must use "provider\/model" format/],
    ["invalid compaction thinking level", { compactionThinkingLevel: "ultra" }, /compactionThinkingLevel/],
    ["invalid context compression shape", { contextCompression: [] }, /contextCompression must be an object/],
    ["invalid context compression rounds", { contextCompression: { retainedUserMessageRounds: 0 } }, /retainedUserMessageRounds/],
    ["invalid context compression tools", { contextCompression: { tools: [""] } }, /empty tool name/],
    ["invalid enabled providers", { contextCompression: { enabledProviders: "openai" } }, /enabledProviders must be an array of strings/],
    ["invalid disabled providers", { contextCompression: { disabledProviders: ["  "] } }, /disabledProviders/],
    ["invalid yolo", { yolo: "yes" }, /yolo must be a boolean/],
    ["invalid defaultAgent", { defaultAgent: "   " }, /defaultAgent must be a non-empty string/],
  ])("rejects invalid config: %s", async (_name, settings, expected) => {
    // Intent: invalid pi-base.json files should fail at load time with
    // actionable paths, because users otherwise only see extension startup
    // failures after /reload.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify(settings), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(expected);
    });
  });

  it.each([
    [
      "top-level permission typo",
      { permissions: { shell: "allow" } },
      /settings\.permissions is not recognized\. Did you mean "permission"\?/,
    ],
    [
      "nested notify typo",
      { notify: { permissionAskd: true } },
      /notify\.permissionAskd is not recognized/,
    ],
    [
      "deep LSP server typo",
      { lsp: { servers: { ts: { command: ["ts"], extensions: [".ts"], requestTimoutMs: 100 } } } },
      /lsp\.servers\.ts\.requestTimoutMs is not recognized/,
    ],
  ])("rejects unknown fixed config keys: %s", async (_name, settings, expected) => {
    // Intent: misspelled fixed fields must fail at load time with their complete path instead of
    // being silently discarded; the common permissions typo also receives an actionable hint.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify(settings), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(expected);
    });
  });

  it("keeps dynamic configuration maps open while validating their fixed containers", async () => {
    // Intent: strict object validation must not reinterpret tool patterns, LSP server ids, or
    // render tool names as schema fields because those maps are deliberately user-extensible.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        permission: { "mcp__custom__tool": { "repo/*": "allow" } },
        render: { collapsedToolResultLines: { "mcp__custom__tool": 4 } },
        lsp: { servers: { "custom-language": { command: ["custom-lsp"], extensions: [".custom"] } } },
      }), "utf8");

      const settings = loadPiBaseSettings(root).settings;
      expect(settings.permission?.["mcp__custom__tool"]).toEqual([{ pattern: "repo/*", action: "allow" }]);
      expect(settings.render?.collapsedToolResultLines).toEqual({ "mcp__custom__tool": 4 });
      expect(settings.lsp?.servers?.["custom-language"]).toBeDefined();
    });
  });

  it("rejects legacy jobs keys and independent job_* toolModels across permission, toolModels, render, and contextCompression", async () => {
    // Intent: never silently weaken permission.jobs to default allow or accept independent toolModels for job tools.
    const root = await createTempWorkspace();
    await mkdir(join(root, ".pi"));
    await withTempGlobalSettings(async (globalPath) => {
      await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ toolModels: { jobs: [] } }));
      expect(() => loadPiBaseSettings(root)).toThrow(/toolModels\.jobs.*toolModels\.shell.*toolModels\.task.*permission\.job_list/);

      for (const name of ["job_list", "job_cancel", "job_wait"]) {
        await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ toolModels: { [name]: ["openai/*"] } }));
        expect(() => loadPiBaseSettings(root)).toThrow(new RegExp(`toolModels\\.${name}.*toolModels\\.shell.*toolModels\\.task.*permission\\.${name}`));
      }

      // Project-level permission.jobs (including mixed old + new keys) must fail closed.
      await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ permission: { jobs: "deny" } }));
      expect(() => loadPiBaseSettings(root)).toThrow(/permission\.jobs.*job_list.*job_cancel.*job_wait/);
      await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ permission: { jobs: "ask", job_list: "allow" } }));
      expect(() => loadPiBaseSettings(root)).toThrow(/permission\.jobs.*job_list.*job_cancel.*job_wait/);

      // Global-level permission.jobs (including global old + project new) must also fail closed.
      await writeFile(globalPath, JSON.stringify({ permission: { jobs: { "*": "deny" } } }));
      await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ permission: { job_list: "allow" } }));
      expect(() => loadPiBaseSettings(root)).toThrow(/permission\.jobs.*job_list.*job_cancel.*job_wait/);
      await writeFile(globalPath, JSON.stringify({}));

      // contextCompression.tools and render collapsedToolResult* reject legacy "jobs".
      await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ contextCompression: { tools: ["jobs"] } }));
      expect(() => loadPiBaseSettings(root)).toThrow(/contextCompression\.tools.*job_list.*job_cancel.*job_wait/);

      await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify({ render: { collapsedToolResultLines: { jobs: 5 } } }));
      expect(() => loadPiBaseSettings(root)).toThrow(/collapsedToolResultLines\.jobs.*job_list.*job_cancel.*job_wait/);
      const renderWarnings: string[] = [];
      const fallback = loadPiBaseSettingsWithRenderFallback(root, (msg) => renderWarnings.push(msg));
      expect(fallback.settings.render).toBeUndefined();
      expect(renderWarnings).toEqual([expect.stringContaining("collapsedToolResultLines.jobs")]);
    });
  });

  it("merges toolModels by tool name and allows a project to disable a tool", async () => {
    // Intent: the project replaces one allowlist, not the whole map or just part of a list.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      await writeFile(globalPath, JSON.stringify({
        toolModels: { web_search: ["xai/grok-4.7"], url_context: ["google/*"] },
      }), "utf8");
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        toolModels: { web_search: [], another_tool: [" openai/gpt-* ", "openai/gpt-*"] },
      }), "utf8");
      expect(loadPiBaseSettings(root).settings.toolModels).toEqual({
        web_search: [],
        url_context: ["google/*"],
        another_tool: ["openai/gpt-*"],
      });
    });
  });

  it("loads permission rules from unified pi-base config and merges global/project entries", async () => {
    // Intent: global and project shell permission rules merge under the renamed public tool key.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(
        globalPath,
        JSON.stringify({
          permission: {
            "*": "allow",
            shell: { "*": "ask", "git *": "allow" },
            write: "deny",
          },
        }),
        "utf8",
      );
      await writeFile(
        join(projectDir, "pi-base.json"),
        JSON.stringify({
          permission: {
            shell: { "npm *": "allow" },
            write: "ask",
          },
        }),
        "utf8",
      );
      const loaded = loadPiBaseSettings(root);
      expect(loaded.projectPath).toBe(join(projectDir, "pi-base.json"));
      expect(loaded.settings.permission).toEqual({
        "*": [{ pattern: "*", action: "allow" }],
        shell: [
          { pattern: "*", action: "ask" },
          { pattern: "git *", action: "allow" },
          { pattern: "npm *", action: "allow" },
        ],
        write: [
          { pattern: "*", action: "deny" },
          { pattern: "*", action: "ask" },
        ],
      });
    });
  });

  it("loads notify settings and lets project settings override individual flags", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(globalPath, JSON.stringify({
        notify: {
          permissionAsked: true,
          agentEnd: false,
        },
      }), "utf8");
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        notify: {
          agentEnd: true,
        },
      }), "utf8");
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.notify).toEqual({
        permissionAsked: true,
        agentEnd: true,
      });
    });
  });
  it("omits suppressCompletedAfterRejectionMs from the loaded notify config when not set", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        notify: { permissionAsked: true },
      }), "utf8");
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.notify?.permissionAsked).toBe(true);
      expect(loaded.settings.notify?.suppressCompletedAfterRejectionMs).toBeUndefined();
    });
  });
  it("accepts notify.suppressCompletedAfterRejectionMs as a non-negative integer", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        notify: { suppressCompletedAfterRejectionMs: 0 },
      }), "utf8");
      expect(loadPiBaseSettings(root).settings.notify?.suppressCompletedAfterRejectionMs).toBe(0);

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        notify: { suppressCompletedAfterRejectionMs: 750 },
      }), "utf8");
      expect(loadPiBaseSettings(root).settings.notify?.suppressCompletedAfterRejectionMs).toBe(750);
    });
  });
  it("rejects negative or non-integer notify.suppressCompletedAfterRejectionMs values", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async () => {
      for (const bad of [-1, 1.5, "500"]) {
        await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
          notify: { suppressCompletedAfterRejectionMs: bad },
        }), "utf8");
        expect(() => loadPiBaseSettings(root)).toThrow(/suppressCompletedAfterRejectionMs/);
      }
    });
  });
  it("loads default yolo flag from unified pi-base config and lets project settings override it", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(globalPath, JSON.stringify({ yolo: true }), "utf8");
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ yolo: false }), "utf8");
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.yolo).toBe(false);
    });
  });

  it("loads defaultAgent from unified pi-base config and lets project settings override it", async () => {
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(globalPath, JSON.stringify({ defaultAgent: "reviewer" }), "utf8");
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ defaultAgent: "planner" }), "utf8");
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.defaultAgent).toBe("planner");
    });
  });

  it("merges compaction model and thinking settings independently", async () => {
    // Independent merging lets a project change one setting while inheriting the other globally.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(globalPath, JSON.stringify({
        compactionModel: "google/gemini-2.5-flash",
        compactionThinkingLevel: "high",
      }), "utf8");
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        compactionModel: "openai/gpt-5-mini",
      }), "utf8");

      expect(loadPiBaseSettings(root).settings.compactionModel).toEqual({
        provider: "openai",
        modelId: "gpt-5-mini",
      });
      expect(loadPiBaseSettings(root).settings.compactionThinkingLevel).toBe("high");

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        compactionThinkingLevel: "off",
      }), "utf8");
      expect(loadPiBaseSettings(root).settings.compactionModel).toEqual({
        provider: "google",
        modelId: "gemini-2.5-flash",
      });
      expect(loadPiBaseSettings(root).settings.compactionThinkingLevel).toBe("off");
    });
  });

  it("trims compaction model components and preserves slashes in the model id", async () => {
    // Splitting only the first slash supports provider model ids that contain path segments.
    const root = await createTempWorkspace();
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(globalPath, JSON.stringify({
        compactionModel: " custom-provider / family/model ",
      }), "utf8");

      expect(loadPiBaseSettings(root).settings.compactionModel).toEqual({
        provider: "custom-provider",
        modelId: "family/model",
      });
    });
  });

  it("loads context compression settings and lets project settings override shared retention values and tool list", async () => {
    // Intent: project overrides retain the current shell tool name in the merged settings.
    const root = await createTempWorkspace();
    const projectDir = join(root, ".pi");
    await mkdir(projectDir, { recursive: true });
    await withTempGlobalSettings(async (globalPath) => {
      await mkdir(dirname(globalPath), { recursive: true });
      await writeFile(globalPath, JSON.stringify({
        contextCompression: {
          anchorHygiene: true,
          retainedUserMessageRounds: 4,
          retainedAssistantTurns: 8,
          tools: ["shell", "custom_tool"],
          enabledProviders: ["openai", "google"],
          disabledProviders: ["xai"],
        },
      }), "utf8");
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({
        contextCompression: {
          anchorHygiene: false,
          retainedAssistantTurns: 6,
          tools: ["shell", "read"],
          enabledProviders: ["openai"],
        },
      }), "utf8");
      const loaded = loadPiBaseSettings(root);
      expect(loaded.settings.contextCompression).toEqual({
        anchorHygiene: false,
        retainedUserMessageRounds: 4,
        retainedAssistantTurns: 6,
        tools: ["shell", "read"],
        enabledProviders: ["openai"],
        disabledProviders: ["xai"],
      });
    });
  });

  it("resolves explicit executable paths", async () => {
    const root = await createTempWorkspace();
    const binDir = join(root, "bin");
    await mkdir(binDir, { recursive: true });
    const fake = join(binDir, testExecutableName("fake-lsp"));
    await writeFile(fake, testExecutableContent(), { encoding: "utf8", mode: 0o755 });
    const resolver = new LspDiscoveryResolver({});
    expect(resolver.findCommandPath(fake)).toBe(fake);
  });

  it("caches LSP availability per resolver instance", async () => {
    const root = await createTempWorkspace();
    const binDir = join(root, "bin");
    await mkdir(binDir, { recursive: true });
    const fake = join(binDir, testExecutableName("fake-ts-lsp"));
    await writeFile(fake, testExecutableContent(), { encoding: "utf8", mode: 0o755 });

    const entry = { typescript: { command: [fake, "--stdio"], extensions: [".ts"] } };
    const installed = new LspDiscoveryResolver({ servers: entry });
    expect(installed.supportsLsp(join(root, "src", "example.ts"))).toEqual({ supported: true, language: "typescript", available: true });

    await rm(fake);
    // Same resolver still reports the binary as installed (its own cache survives).
    expect(installed.supportsLsp(join(root, "src", "example.ts"))).toEqual({ supported: true, language: "typescript", available: true });

    // A freshly built resolver sees the missing binary.
    const afterRemoval = new LspDiscoveryResolver({ servers: entry });
    expect(afterRemoval.supportsLsp(join(root, "src", "example.ts"))).toEqual({ supported: true, language: "typescript", available: false, reason: "not-installed" });
  });

  it("does not treat non-executable files as installed LSP binaries", async () => {
    const root = await createTempWorkspace();
    const binDir = join(root, "bin");
    await mkdir(binDir, { recursive: true });
    const fake = join(binDir, process.platform === "win32" ? "fake-ts-lsp.txt" : "fake-ts-lsp");
    await writeFile(fake, "#!/bin/sh\n", { encoding: "utf8", mode: 0o644 });
    const resolver = new LspDiscoveryResolver({
      servers: { typescript: { command: [fake, "--stdio"], extensions: [".ts"] } },
    });
    expect(resolver.supportsLsp(join(root, "src", "example.ts"))).toEqual({ supported: true, language: "typescript", available: false, reason: "not-installed" });
  });

  it("reports the unavailable LSP command and executable constraints without settings advice", () => {
    const resolver = new LspDiscoveryResolver({ servers: { typescript: { command: ["missing-ts-lsp", "--stdio"], extensions: [".ts"] } } });
    expect(() => resolver.findServerForFile("/tmp/demo.ts")).toThrowError(new Error(
      "LSP server 'typescript' is unavailable for /tmp/demo.ts. Command 'missing-ts-lsp' must be available on PATH "
      + "or be an absolute executable path (~/..., $HOME/..., and ${HOME}/... are supported).",
    ));
  });

  it("surfaces malformed project settings", async () => {
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "pi-base.json"), "{", "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/Invalid pi-base settings at .*pi-base\.json/);
    });
  });

  it("surfaces invalid lsp server entries", async () => {
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ lsp: { servers: { ts: { command: "ts-lsp", extensions: [".ts"] } } } }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/lsp\.servers\.ts\.command must be an array of strings/);
    });
  });

  it("surfaces invalid permission rules from unified pi-base config", async () => {
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(
        join(projectDir, "pi-base.json"),
        JSON.stringify({ permission: { write: { "*": "maybe" } } }),
        "utf8",
      );
      expect(() => loadPiBaseSettings(root)).toThrowError(/Invalid pi-base settings at .*pi-base\.json: permission\.write\.\* must be \"allow\", \"ask\", or \"deny\"/);
    });
  });

  it("surfaces invalid yolo blocks", async () => {
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ yolo: "maybe" }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/Invalid pi-base settings at .*pi-base\.json: yolo must be a boolean/);
    });
  });

  it("surfaces invalid lsp blocks", async () => {
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ lsp: [] }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/lsp must be an object/);
    });
  });

  it("surfaces invalid render blocks", async () => {
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ render: { collapsedToolResultLines: -1 } }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/Invalid pi-base settings at .*pi-base\.json: render\.collapsedToolResultLines must be a non-negative integer/);
    });
  });



  it("surfaces invalid context compression blocks", async () => {
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ contextCompression: { retainedUserMessageRounds: 0 } }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/Invalid pi-base settings at .*pi-base\.json: contextCompression\.retainedUserMessageRounds must be a positive integer/);
    });
  });

  it("rejects legacy per-tool context compression objects", async () => {
    // Intent: the context compression tool list remains an array after the settings rename.
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ contextCompression: { tools: { shell: {} } } }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/Invalid pi-base settings at .*pi-base\.json: contextCompression\.tools must be an array of strings/);
    });
  });

  it.each([
    ["permission.bash", { permission: { bash: "allow" } }, /permission\.bash.*renamed to shell.*permission\.shell/],
    ["toolModels.bash", { toolModels: { bash: ["openai/*"] } }, /toolModels\.bash.*renamed to shell.*toolModels\.shell/],
    ["contextCompression.tools bash", { contextCompression: { tools: ["bash"] } }, /contextCompression\.tools.*bash.*renamed to shell/],
  ] as const)("rejects legacy setting %s with an actionable rename message", async (_name, settings, expected) => {
    // Intent: old model-visible tool settings must fail through normal settings loading, not be silently ignored.
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify(settings), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(expected);
    });
  });

  it("merges and validates systemPrompt settings across global and project scopes", async () => {
    // Intent: project systemPrompt settings shallow-override global settings, while invalid shapes and keys fail loudly.
    await withTempGlobalSettings(async (globalPath) => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });

      await writeFile(globalPath, JSON.stringify({ systemPrompt: {} }), "utf8");
      expect(loadPiBaseSettings(root).settings.systemPrompt).toBeUndefined();

      await writeFile(globalPath, JSON.stringify({ systemPrompt: { includeModel: false } }), "utf8");
      expect(loadPiBaseSettings(root).settings.systemPrompt).toEqual({ includeModel: false });
      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ systemPrompt: {} }), "utf8");
      expect(loadPiBaseSettings(root).settings.systemPrompt).toEqual({ includeModel: false });

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ systemPrompt: { includeModel: true } }), "utf8");
      expect(loadPiBaseSettings(root).settings.systemPrompt).toEqual({ includeModel: true });

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ systemPrompt: { includeModel: "no" } }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/systemPrompt\.includeModel must be a boolean/);

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ systemPrompt: { unknown: true } }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/systemPrompt\.unknown is not recognized/);

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ systemPrompt: false }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/systemPrompt must be an object/);
    });
  });

  it("rejects empty lsp command[0] and extensions while allowing empty command arguments", async () => {
    // Intent: executable names and extension matchers must be non-empty, while legitimate empty CLI
    // arguments after command[0] (e.g. ["--prefix", ""]) must remain allowed.
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });

      await writeFile(
        join(projectDir, "pi-base.json"),
        JSON.stringify({ lsp: { servers: { ts: { command: ["tsserver", "--prefix", ""], extensions: [".ts"] } } } }),
        "utf8",
      );
      expect(loadPiBaseSettings(root).settings.lsp?.servers?.ts?.command).toEqual(["tsserver", "--prefix", ""]);

      for (const badCommand of [[""], ["   ", "--stdio"]]) {
        await writeFile(
          join(projectDir, "pi-base.json"),
          JSON.stringify({ lsp: { servers: { ts: { command: badCommand, extensions: [".ts"] } } } }),
          "utf8",
        );
        expect(() => loadPiBaseSettings(root)).toThrowError(/lsp\.servers\.ts\.command\[0\] must be a non-empty string/);
      }

      for (const badExtensions of [[""], [".ts", "   "]]) {
        await writeFile(
          join(projectDir, "pi-base.json"),
          JSON.stringify({ lsp: { servers: { ts: { command: ["tsserver"], extensions: badExtensions } } } }),
          "utf8",
        );
        expect(() => loadPiBaseSettings(root)).toThrowError(/lsp\.servers\.ts\.extensions\[\d+\] must be a non-empty string/);
      }
    });
  });

  it("validates subagent.idleTimeoutMs <= 2147483647 at settings load time while keeping 0 disabled", async () => {
    // Intent: overflow values must fail at loadPiBaseSettings() time before reaching runtime timers,
    // while 0 remains valid to disable idle timeouts.
    await withTempGlobalSettings(async () => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ subagent: { idleTimeoutMs: 0 } }), "utf8");
      expect(loadPiBaseSettings(root).settings.subagent?.idleTimeoutMs).toBe(0);

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ subagent: { idleTimeoutMs: 2_147_483_647 } }), "utf8");
      expect(loadPiBaseSettings(root).settings.subagent?.idleTimeoutMs).toBe(2_147_483_647);

      await writeFile(join(projectDir, "pi-base.json"), JSON.stringify({ subagent: { idleTimeoutMs: 2_147_483_648 } }), "utf8");
      expect(() => loadPiBaseSettings(root)).toThrowError(/subagent\.idleTimeoutMs must be <= 2147483647/);
    });
  });

  it("loads global settings from an explicit agentDir unless PI_BASE_GLOBAL_SETTINGS_PATH overrides it", async () => {
    // Intent: SDK hosts with custom agentDir must read <agentDir>/pi-base.json, while an explicit
    // PI_BASE_GLOBAL_SETTINGS_PATH environment variable retains priority.
    const previousGlobal = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    const root = await createTempWorkspace();
    const agentA = join(root, "agent-a");
    const agentB = join(root, "agent-b");
    const overridePath = join(root, "override-global.json");
    const cwd = join(root, "project");
    await Promise.all([mkdir(agentA, { recursive: true }), mkdir(agentB, { recursive: true }), mkdir(cwd, { recursive: true })]);
    await writeFile(join(agentA, "pi-base.json"), JSON.stringify({ defaultAgent: "alpha" }), "utf8");
    await writeFile(join(agentB, "pi-base.json"), JSON.stringify({ defaultAgent: "beta" }), "utf8");
    await writeFile(overridePath, JSON.stringify({ defaultAgent: "env-override" }), "utf8");

    try {
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      const loadedA = loadPiBaseSettings(cwd, agentA);
      const loadedB = loadPiBaseSettings(cwd, agentB);
      expect(loadedA.globalPath).toBe(join(agentA, "pi-base.json"));
      expect(loadedA.settings.defaultAgent).toBe("alpha");
      expect(loadedB.globalPath).toBe(join(agentB, "pi-base.json"));
      expect(loadedB.settings.defaultAgent).toBe("beta");

      process.env.PI_BASE_GLOBAL_SETTINGS_PATH = overridePath;
      const overridden = loadPiBaseSettings(cwd, agentA);
      expect(overridden.globalPath).toBe(overridePath);
      expect(overridden.settings.defaultAgent).toBe("env-override");
    } finally {
      if (previousGlobal === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobal;
    }
  });

  it("preserves defaults, empty objects, zero values, and override order for numeric/map settings", async () => {
    // Intent: consolidating repeated numeric and tool-map parsing helpers in src/config.ts must keep
    // exact semantics for omitted sections, empty objects, explicit zeros, and scalar/map override order.
    await withTempGlobalSettings(async (globalPath) => {
      const root = await createTempWorkspace();
      const projectDir = join(root, ".pi");
      await mkdir(projectDir, { recursive: true });
      const projectPath = join(projectDir, "pi-base.json");

      // Empty objects collapse to undefined for container sections while preserving explicit empty tool maps.
      await writeFile(globalPath, JSON.stringify({
        render: {},
        notify: {},
        subagent: {},
        contextCompression: {},
        toolModels: {},
      }), "utf8");
      await writeFile(projectPath, JSON.stringify({}), "utf8");
      const emptyLoaded = loadPiBaseSettings(root).settings;
      expect(emptyLoaded.render).toBeUndefined();
      expect(emptyLoaded.notify).toBeUndefined();
      expect(emptyLoaded.subagent).toBeUndefined();
      expect(emptyLoaded.contextCompression).toBeUndefined();
      expect(emptyLoaded.toolModels).toBeUndefined();

      // Scalar global + empty project map produces wildcard map; project scalar 0 overrides global map;
      // project 0 overrides global positive integers in subagent and notify.
      await writeFile(globalPath, JSON.stringify({
        render: {
          collapsedToolResultLines: 12,
          collapsedToolResultMaxChars: { "*": 500, read: 200 },
        },
        notify: { suppressCompletedAfterRejectionMs: 5000 },
        subagent: { idleTimeoutMs: 60000, modelMaxRetries: 3 },
      }), "utf8");
      await writeFile(projectPath, JSON.stringify({
        render: {
          collapsedToolResultLines: {},
          collapsedToolResultMaxChars: 0,
        },
        notify: { suppressCompletedAfterRejectionMs: 0 },
        subagent: { idleTimeoutMs: 0, modelMaxRetries: 0 },
      }), "utf8");
      const merged = loadPiBaseSettings(root).settings;
      expect(merged.render).toEqual({
        collapsedToolResultLines: { "*": 12 },
        collapsedToolResultMaxChars: 0,
      });
      expect(merged.notify).toEqual({ suppressCompletedAfterRejectionMs: 0 });
      expect(merged.subagent).toEqual({ idleTimeoutMs: 0, modelMaxRetries: 0 });

      // Map + map merges with project winning on conflicting keys including explicit 0.
      await writeFile(globalPath, JSON.stringify({
        render: {
          collapsedToolResultLines: { "*": 8, read: 4 },
          collapsedToolResultMaxChars: { "*": 400, grep: 300 },
        },
      }), "utf8");
      await writeFile(projectPath, JSON.stringify({
        render: {
          collapsedToolResultLines: { read: 0, grep: 2 },
          collapsedToolResultMaxChars: { grep: 0, read: 100 },
        },
      }), "utf8");
      expect(loadPiBaseSettings(root).settings.render).toEqual({
        collapsedToolResultLines: { "*": 8, read: 0, grep: 2 },
        collapsedToolResultMaxChars: { "*": 400, grep: 0, read: 100 },
      });

      // Legacy bash key is rejected with the exact path for both render maps.
      for (const field of ["collapsedToolResultLines", "collapsedToolResultMaxChars"] as const) {
        await writeFile(projectPath, JSON.stringify({ render: { [field]: { bash: 5 } } }), "utf8");
        expect(() => loadPiBaseSettings(root)).toThrowError(
          new RegExp(`render\\.${field}\\.bash: the bash tool was renamed to shell; use render\\.${field}\\.shell\\.`),
        );
      }
    });
  });
});
