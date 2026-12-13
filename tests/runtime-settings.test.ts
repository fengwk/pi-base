import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadRuntimePiBaseSettings,
  reloadRuntimePiBaseSettings,
  reportRuntimeSettingsWarnings,
  toggleRuntimeYolo,
} from "../src/runtime-settings.js";
import { createTempWorkspace } from "./helpers.js";

async function withIsolatedGlobalSettings<T>(run: () => Promise<T> | T): Promise<T> {
  const previous = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  const root = await createTempWorkspace();
  process.env.PI_BASE_GLOBAL_SETTINGS_PATH = join(root, "global-pi-base.json");
  await writeFile(process.env.PI_BASE_GLOBAL_SETTINGS_PATH, JSON.stringify({}), "utf8");
  try {
    return await run();
  } finally {
    reloadRuntimePiBaseSettings();
    if (previous === undefined) {
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    } else {
      process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previous;
    }
  }
}

async function writeProjectSettings(root: string, settings: unknown): Promise<void> {
  await mkdir(join(root, ".pi"), { recursive: true });
  await writeFile(join(root, ".pi", "pi-base.json"), JSON.stringify(settings), "utf8");
}

describe("runtime settings", () => {
  it.each([
    ["malformed JSON", "{", /Invalid pi-base settings/],
    ["invalid render shape", '{"render":[]}', /render must be an object/],
    ["unknown setting", '{"render":{"collapsedToolResultLines":-1},"extra":true}', /settings\.extra/],
    ["unknown render option", '{"render":{"collapsedToolResultLines":-1,"extra":true}}', /render\.extra/],
  ])("does not recover from %s", async (_name, contents, message) => {
    // Only invalid values of recognized display options can use the fallback.
    const root = await createTempWorkspace();
    try {
      await mkdir(join(root, ".pi"));
      await writeFile(join(root, ".pi", "pi-base.json"), contents, "utf8");
      expect(() => loadRuntimePiBaseSettings(root)).toThrow(message);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps /yolo runtime-only until a scoped reload rereads project settings", async () => {
    // Intent: /yolo mutates the in-memory runtime snapshot; /reload for the
    // project must discard that override and return to file-backed settings.
    await withIsolatedGlobalSettings(async () => {
      const root = await createTempWorkspace();
      await writeProjectSettings(root, { yolo: false });

      expect(loadRuntimePiBaseSettings(root).settings.yolo).toBe(false);
      expect(toggleRuntimeYolo(root)).toBe(true);
      expect(loadRuntimePiBaseSettings(root).settings.yolo).toBe(true);

      reloadRuntimePiBaseSettings(root);

      expect(loadRuntimePiBaseSettings(root).settings.yolo).toBe(false);
    });
  });

  it("clears every cached scope on global reload", async () => {
    // Intent: extension reload calls the global form, so all project snapshots
    // must be refreshed rather than only the current cwd.
    await withIsolatedGlobalSettings(async () => {
      const first = await createTempWorkspace();
      const second = await createTempWorkspace();
      await writeProjectSettings(first, { yolo: false });
      await writeProjectSettings(second, { yolo: false });

      expect(toggleRuntimeYolo(first)).toBe(true);
      expect(toggleRuntimeYolo(second)).toBe(true);

      reloadRuntimePiBaseSettings();

      expect(loadRuntimePiBaseSettings(first).settings.yolo).toBe(false);
      expect(loadRuntimePiBaseSettings(second).settings.yolo).toBe(false);
    });
  });

  it("shares YOLO within the same (agentDir, cwd) scope while isolating across cwd and scoped reload", async () => {
    // Intent: YOLO remains process-local per (agentDir, cwd); different spellings of one cwd share
    // the snapshot, whereas another cwd keeps its own snapshot and survives scoped reload of the first.
    await withIsolatedGlobalSettings(async () => {
      const cwdA = await createTempWorkspace();
      const cwdB = await createTempWorkspace();
      await writeProjectSettings(cwdA, { yolo: false });
      await writeProjectSettings(cwdB, { yolo: false });

      expect(toggleRuntimeYolo(cwdA)).toBe(true);
      expect(loadRuntimePiBaseSettings(join(cwdA, ".")).settings.yolo).toBe(true);
      expect(loadRuntimePiBaseSettings(cwdB).settings.yolo).toBe(false);

      expect(toggleRuntimeYolo(cwdB)).toBe(true);
      reloadRuntimePiBaseSettings(cwdA);
      expect(loadRuntimePiBaseSettings(cwdA).settings.yolo).toBe(false);
      expect(loadRuntimePiBaseSettings(cwdB).settings.yolo).toBe(true);
    });
  });

  it("keys cache, env override, and warning deduplication by (agentDir, cwd)", async () => {
    // Intent: SDK custom agentDirs and PI_BASE_GLOBAL_SETTINGS_PATH overrides must never cross-contaminate
    // cached settings or suppress warnings in a distinct (agentDir, cwd) scope.
    const previousGlobal = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    const root = await createTempWorkspace();
    const agentA = join(root, "agent-a");
    const agentB = join(root, "agent-b");
    const overrideGlobal = join(root, "override-global.json");
    const cwd = join(root, "project");
    await Promise.all([mkdir(agentA, { recursive: true }), mkdir(agentB, { recursive: true }), mkdir(cwd, { recursive: true })]);
    await writeFile(join(agentA, "pi-base.json"), JSON.stringify({ defaultAgent: "alpha", render: { collapsedToolResultLines: -1 } }), "utf8");
    await writeFile(join(agentB, "pi-base.json"), JSON.stringify({ defaultAgent: "beta", render: { collapsedToolResultLines: -1 } }), "utf8");
    await writeFile(overrideGlobal, JSON.stringify({ defaultAgent: "from-env" }), "utf8");
    await writeProjectSettings(cwd, { yolo: false, render: { collapsedToolResultMaxChars: -2 } });

    try {
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      reloadRuntimePiBaseSettings();

      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.defaultAgent).toBe("alpha");
      expect(loadRuntimePiBaseSettings(cwd, agentB).settings.defaultAgent).toBe("beta");

      // YOLO is scoped per (agentDir, cwd).
      expect(toggleRuntimeYolo(cwd, agentA)).toBe(true);
      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.yolo).toBe(true);
      expect(loadRuntimePiBaseSettings(cwd, agentB).settings.yolo).toBe(false);

      // Warning deduplication follows the same (agentDir, cwd) scope.
      const warningsA: string[] = [];
      const warningsB: string[] = [];
      reportRuntimeSettingsWarnings(cwd, (msg) => warningsA.push(msg), agentA);
      reportRuntimeSettingsWarnings(cwd, (msg) => warningsA.push(msg), agentA);
      expect(warningsA.filter((w) => w.includes("collapsedToolResultMaxChars"))).toHaveLength(1);

      reportRuntimeSettingsWarnings(cwd, (msg) => warningsB.push(msg), agentB);
      expect(warningsB.filter((w) => w.includes("collapsedToolResultMaxChars"))).toHaveLength(1);

      // Scoped reload resets cache and warning dedup only for (agentA, cwd).
      reloadRuntimePiBaseSettings(cwd, agentA);
      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.yolo).toBe(false);
      reportRuntimeSettingsWarnings(cwd, (msg) => warningsA.push(msg), agentA);
      expect(warningsA.filter((w) => w.includes("collapsedToolResultMaxChars"))).toHaveLength(2);
      reportRuntimeSettingsWarnings(cwd, (msg) => warningsB.push(msg), agentB);
      expect(warningsB.filter((w) => w.includes("collapsedToolResultMaxChars"))).toHaveLength(1);

      // Explicit env override takes precedence without leaking stale cache.
      process.env.PI_BASE_GLOBAL_SETTINGS_PATH = overrideGlobal;
      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.defaultAgent).toBe("from-env");
      delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      expect(loadRuntimePiBaseSettings(cwd, agentA).settings.defaultAgent).toBe("alpha");
    } finally {
      reloadRuntimePiBaseSettings();
      if (previousGlobal === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
      else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobal;
    }
  });
});
