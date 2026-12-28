// Intent: permission rules and command authorization attach to the shell tool, not the host executable.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import piBaseExtension from "../index.js";
import { registerBashRendererTool } from "../src/bash-renderer.js";
import { registerPermissionGuard } from "../src/permission.js";
import { createTempWorkspace, createToolRegistry, getText } from "./helpers.js";

async function writeProjectSettings(root: string, settings: unknown): Promise<void> {
  const settingsDir = join(root, ".pi");
  await mkdir(settingsDir, { recursive: true });
  await writeFile(join(settingsDir, "pi-base.json"), JSON.stringify(settings), "utf8");
}

let previousGlobalSettingsPath: string | undefined;

beforeEach(async () => {
  previousGlobalSettingsPath = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  const root = await createTempWorkspace();
  const globalPath = join(root, "global-pi-base.json");
  await writeFile(globalPath, JSON.stringify({}), "utf8");
  process.env.PI_BASE_GLOBAL_SETTINGS_PATH = globalPath;
});

afterEach(() => {
  if (previousGlobalSettingsPath === undefined) {
    delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  } else {
    process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previousGlobalSettingsPath;
  }
});

describe("permission guard", () => {
  it("shows a single-line write summary and only offers Yes/No", async () => {
    // The host must receive the permission status kind without changing the existing prompt.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: "ask" } });

    const prompts: Array<{ title: string; items: string[]; blockedKind?: string }> = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title, items, options) => {
        prompts.push({ title, items, blockedKind: options?.blockedKind });
        return "Yes";
      },
    });

    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const result = await registry.getTool("write").execute(
      "1",
      { path: "src/allowed.ts", content: "export const allowed = true;\n" },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.title).toBe("Permission request: write src/allowed.ts");
    expect(prompts[0]!.title).not.toContain("\n");
    expect(prompts[0]!.title).not.toContain("allowed = true");
    expect(prompts[0]!.items).toEqual(["Yes", "No"]);
    expect(prompts[0]!.blockedKind).toBe("permission");
    expect(registry.getStatuses().get("01-pi-base-permission")).toBeUndefined();
    expect(await readFile(join(root, "src/allowed.ts"), "utf8")).toBe("export const allowed = true;\n");
  });

  it("passes the tool AbortSignal to a pending root selector", async () => {
    // Intent: aborting a tool call must dismiss the real pending permission selector instead of
    // leaving the tool execution blocked on a human choice that can no longer be used.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: "ask" } });
    const controller = new AbortController();
    let markSelectStarted!: () => void;
    const selectStarted = new Promise<void>((resolve) => {
      markSelectStarted = resolve;
    });
    let receivedSignal: AbortSignal | undefined;
    const registry = createToolRegistry({
      hasUI: true,
      ui: {
        select: async (_title, _items, options) => {
          receivedSignal = options?.signal;
          markSelectStarted();
          return new Promise<string>((_resolve, reject) => {
            const signal = options?.signal;
            const abort = () => reject(new Error("selector aborted"));
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
          });
        },
      },
    });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const execution = registry.getTool("write").execute(
      "abort-root-selector",
      { path: "src/never-written.ts", content: "export const unreachable = true;\n" },
      controller.signal,
      undefined,
      { cwd: root, signal: controller.signal },
    );
    await selectStarted;
    expect(receivedSignal).toBe(controller.signal);
    controller.abort();

    await expect(execution).rejects.toMatchObject({ message: "Operation aborted" });
    await expect(readFile(join(root, "src/never-written.ts"), "utf8")).rejects.toThrow();
  });

  it("preserves a root selector error when the tool signal is not aborted", async () => {
    // Intent: only cancellation is normalized; genuine UI failures must retain their original
    // identity so callers can distinguish them from an aborted permission request.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: "ask" } });
    const controller = new AbortController();
    const uiError = new Error("permission selector failed");
    const registry = createToolRegistry({
      hasUI: true,
      ui: {
        select: async () => {
          throw uiError;
        },
      },
    });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const execution = registry.getTool("write").execute(
      "root-selector-error",
      { path: "src/never-written.ts", content: "export const unreachable = true;\n" },
      controller.signal,
      undefined,
      { cwd: root, signal: controller.signal },
    );

    expect(controller.signal.aborted).toBe(false);
    await expect(execution).rejects.toBe(uiError);
    await expect(readFile(join(root, "src/never-written.ts"), "utf8")).rejects.toThrow();
  });

  it("matches only path targets case-insensitively on Windows", async () => {
    // Intent: Windows filesystem aliases should match regardless of case, while command rules stay
    // case-sensitive even when the injected platform is win32.
    const root = await createTempWorkspace();
    const loaded = {
      settings: {
        permission: {
          write: [
            { pattern: "*", action: "deny" },
            { pattern: "SRC/*.TS", action: "allow" },
          ],
        },
      },
      projectPath: join(root, ".pi", "pi-base.json"),
      globalPath: join(root, "global-pi-base.json"),
    } as any;
    const evaluateTarget = async (
      platform: NodeJS.Platform,
      toolName: string,
      input: Record<string, unknown>,
    ) => {
      const registry = createToolRegistry({ hasUI: false });
      registerPermissionGuard(registry.pi as any, {
        loadSettings: () => loaded,
        isYoloEnabled: () => false,
        platform,
      });
      return registry.emit("tool_call", {
        type: "tool_call",
        toolName,
        toolCallId: `${platform}-${toolName}`,
        input,
      }, { cwd: root, hasUI: false });
    };

    await expect(evaluateTarget("win32", "write", { path: "src/example.ts" })).resolves.toBeUndefined();
    await expect(evaluateTarget("linux", "write", { path: "src/example.ts" })).resolves.toMatchObject({ block: true });

    const bashRegistry = createToolRegistry({ hasUI: false });
    registerPermissionGuard(bashRegistry.pi as any, {
      loadSettings: () => ({
        ...loaded,
        settings: {
          permission: {
            shell: [
              { pattern: "*", action: "ask" },
              { pattern: "GIT *", action: "allow" },
            ],
          },
        },
      }),
      isYoloEnabled: () => false,
      platform: "win32",
    });
    await expect(bashRegistry.emit("tool_call", {
      type: "tool_call",
      toolName: "shell",
      toolCallId: "case-sensitive-command",
      input: { command: "git status" },
    }, { cwd: root, hasUI: false })).resolves.toMatchObject({ block: true });
  });

  it("blocks ask rules when there is no interactive UI", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: "ask" } });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);

    const result = await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/blocked.ts", content: "export const blocked = true;\n" },
      undefined,
      undefined,
      { cwd: root, hasUI: false },
    );

    expect(result.isError).toBe(true);
    expect(getText(result)).toContain("Permission approval is required for write, but no interactive UI is available.");
    expect(getText(result)).not.toMatch(/Update |\/reload/);
    expect(getText(result)).toContain(`${root}/.pi/pi-base.json`);
  });

  it("uses configured path patterns for automatic allowance and asks for unmatched files", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        write: {
          "*": "ask",
          "src/*.ts": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });

    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const allowed = await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/matched.ts", content: "export const matched = true;\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(allowed.isError).not.toBe(true);
    expect(prompts).toHaveLength(0);

    const asked = await registry.getTool("write").execute(
      "2",
      { workdir: ".", path: "notes.txt", content: "hello\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(asked.isError).not.toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toBe("Permission request: write notes.txt in .");
  });

  it.each([" report.txt", "report.txt ", "line\nbreak.txt"])("matches the exact path against write permissions: %j", async (path) => {
    // Intent: spaces name a different file, and '*' also covers embedded line breaks.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: { "*": "deny", "report.txt": "allow" } } });
    const registry = createToolRegistry({ cwd: root });
    registerPermissionGuard(registry.pi as never);
    const check = (path: string) => registry.emit("tool_call", { toolName: "write", toolCallId: "check", input: { path } });
    expect(await check(path)).toMatchObject({ block: true });
    expect(await check("report.txt")).toBeUndefined();
  });

  it("keeps ignoring outer whitespace on command rules", async () => {
    // Intent: preserving filename spaces must not change how existing shell deny rules match.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { shell: { " git status ": "deny" } } });
    const registry = createToolRegistry({ cwd: root });
    registerPermissionGuard(registry.pi as never);
    const result = await registry.emit("tool_call", { toolName: "shell", toolCallId: "check", input: { command: "git status" } });
    expect(result).toMatchObject({ block: true });
  });

  it("checks LSP file URLs against the same project-relative rule as local paths", async () => {
    // Intent: percent-encoded file names and workdir must resolve just as in the LSP client.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { lsp_goto_definition: { "src/private file.ts": "deny" } } });
    const registry = createToolRegistry({ cwd: root });
    registerPermissionGuard(registry.pi as never);
    const check = (path: string) => registry.emit("tool_call", {
      toolName: "lsp_goto_definition", toolCallId: "check", input: { workdir: "src", path, line: 1 },
    });
    expect(await check("private file.ts")).toMatchObject({ block: true });
    expect(await check(pathToFileURL(join(root, "src", "private file.ts")).href)).toMatchObject({ block: true });
  });

  it("uses the same separator semantics for permission and shared file tools", async () => {
    // Intent: a slash-based allow rule must authorize the exact target used by
    // read/edit/write even when the model emits Windows-style separators on POSIX.
    const root = await createTempWorkspace();
    await mkdir(join(root, "nested"), { recursive: true });
    await writeFile(join(root, "nested", "read.txt"), "readable\n", "utf8");
    await writeFile(join(root, "nested", "edit.txt"), "old\n", "utf8");
    await writeProjectSettings(root, {
      permission: {
        read: { "*": "deny", "nested/*.txt": "allow" },
        edit: { "*": "deny", "nested/*.txt": "allow" },
        write: { "*": "deny", "nested/sub/*.txt": "allow" },
      },
    });
    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);

    const readResult = await registry.getTool("read").execute(
      "read",
      { workdir: ".", path: "nested\\read.txt" },
      undefined,
      undefined,
      { cwd: root, hasUI: false },
    );
    const editResult = await registry.getTool("edit").execute(
      "edit",
      { workdir: ".", path: "nested\\edit.txt", edits: [{ old_string: "old", new_string: "new" }] },
      undefined,
      undefined,
      { cwd: root, hasUI: false },
    );
    const writeResult = await registry.getTool("write").execute(
      "write",
      { workdir: "nested\\sub", path: "write.txt", content: "written\n" },
      undefined,
      undefined,
      { cwd: root, hasUI: false },
    );

    expect(readResult.isError).not.toBe(true);
    expect(getText(readResult)).toContain("readable");
    expect(editResult.isError).not.toBe(true);
    expect(writeResult.isError).not.toBe(true);
    expect(await readFile(join(root, "nested", "edit.txt"), "utf8")).toBe("new\n");
    expect(await readFile(join(root, "nested", "sub", "write.txt"), "utf8")).toBe("written\n");
    expect(await readdir(root)).not.toContain("nested\\read.txt");
    expect(await readdir(root)).not.toContain("nested\\edit.txt");
    expect(await readdir(root)).not.toContain("nested\\sub");
  });

  // Intent: edit permission must resolve targets from the path parameter, for both
  // one-entry and two-entry `edits` arrays.
  it.each([1, 2])("asks for edit when path does not match allow rules (edits=%i)", async (entryCount) => {
    const root = await createTempWorkspace();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "secret.ts"), "old\nkeep\n", "utf8");
    await writeProjectSettings(root, {
      permission: {
        edit: {
          "*": "ask",
          "src/public.ts": "allow",
        },
      },
    });
    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "No";
      },
    });
    let aborted = false;
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });
    const result = await registry.getTool("edit").execute(
      "2",
      {
        workdir: ".",
        path: "src/secret.ts",
        edits: entryCount === 2
          ? [{ old_string: "old", new_string: "new" }, { old_string: "keep", new_string: "kept" }]
          : [{ old_string: "old", new_string: "new" }],
      },
      undefined,
      undefined,
      {
        cwd: root,
        abort() {
          aborted = true;
        },
      },
    );
    expect(result.isError).toBe(true);
    expect(getText(result)).toContain("Permission denied by user");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Permission request: edit");
    expect(prompts[0]).toContain("src/secret.ts");
    expect(prompts[0]).not.toContain("old");
    expect(prompts[0]).not.toContain("new");
    expect(await readFile(join(root, "src", "secret.ts"), "utf8")).toBe("old\nkeep\n");
    // Intent: rejecting one tool call should surface an error result without
    // aborting the whole agent turn.
    expect(aborted).toBe(false);
  });
  it("matches path permission rules relative to the explicit workdir", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        write: {
          "*": "ask",
          "repo/src/*.ts": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });

    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const allowed = await registry.getTool("write").execute(
      "1",
      { path: "src/matched.ts", workdir: "repo", content: "export const matched = true;\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(allowed.isError).not.toBe(true);
    expect(prompts).toHaveLength(0);
    expect(await readFile(join(root, "repo/src/matched.ts"), "utf8")).toBe("export const matched = true;\n");

    const asked = await registry.getTool("write").execute(
      "2",
      { path: "notes.txt", workdir: "repo", content: "hello\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(asked.isError).not.toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toBe("Permission request: write notes.txt in repo");
  });

  it("evaluates path rules against the session cwd when workdir is malformed", async () => {
    // Intent: argument validation belongs to the tool. The permission guard must still produce a
    // decision for a malformed workdir so the model sees the tool's own validation error rather
    // than an exception escaping the tool_call hook.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: { "blocked.ts": "deny" } } });

    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({ select: async () => "Yes" });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const decision = await registry.emit(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "1", input: { path: "blocked.ts", workdir: "   ", content: "x" } },
      { cwd: root },
    );
    expect(decision?.block).toBe(true);

    const result = await registry.getTool("write").execute(
      "2",
      { path: "allowed.ts", workdir: "   ", content: "x" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(result.isError).toBe(true);
    expect(getText(result)).toContain("workdir must be a non-empty string when provided.");
  });

  it("toggles yolo mode via /yolo and bypasses permission checks", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: "ask" }, contextCompression: { anchorHygiene: true } });
    await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: true } }), "utf8");

    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async () => "No",
    });

    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const blocked = await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/yolo.ts", content: "export const yolo = false;\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(blocked.isError).toBe(true);
    expect(getText(blocked)).toContain("Permission denied by user for write");

    await registry.runCommand("yolo", "", { cwd: root });
    expect(registry.getStatuses().get("01-pi-base-permission")).toBe("YOLO");
    const footerLines = registry.renderFooter(120);
    expect(footerLines).toHaveLength(3);
    expect(footerLines.at(-1) ?? "").toContain("agent:default");
    expect((footerLines.at(-1) ?? "").indexOf("agent:default")).toBe(0);
    expect(footerLines.at(-1) ?? "").toContain("YOLO");
    expect((registry.renderFooter(4).at(-1) ?? "").replace(/\x1B\[[0-9;]*m/g, "")).toBe("a...");
    registry.setUI({
      select: async () => {
        throw new Error("yolo mode should not prompt");
      },
    });

    const allowed = await registry.getTool("write").execute(
      "2",
      { workdir: ".", path: "src/yolo.ts", content: "export const yolo = true;\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(allowed.isError).not.toBe(true);
    expect(await readFile(join(root, "src/yolo.ts"), "utf8")).toBe("export const yolo = true;\n");

    await registry.runCommand("yolo", "", { cwd: root });
    expect(registry.getStatuses().get("01-pi-base-permission")).toBeUndefined();
    expect(registry.renderFooter(120).join("\n")).not.toContain("YOLO");
  });

  it("applies configured default yolo mode when workspace settings first load", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: "ask" }, yolo: true, contextCompression: { anchorHygiene: true } });
    await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: true } }), "utf8");

    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async () => {
        throw new Error("default yolo mode should bypass prompts");
      },
    });

    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    expect(registry.getStatuses().get("01-pi-base-permission")).toBe("YOLO");
    const footerLines = registry.renderFooter(120);
    expect(footerLines).toHaveLength(3);
    expect(footerLines.at(-1) ?? "").toContain("agent:default");
    expect((footerLines.at(-1) ?? "").indexOf("agent:default")).toBe(0);
    expect(footerLines.at(-1) ?? "").toContain("YOLO");
    const result = await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/default-yolo.ts", content: "export const enabled = true;\n" },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(await readFile(join(root, "src/default-yolo.ts"), "utf8")).toBe("export const enabled = true;\n");
  });
  it("refreshes cached settings only after session_start reload", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: "deny" } });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const deniedBeforeChange = await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/reload.ts", content: "export const value = 1;\n" },
      undefined,
      undefined,
      { cwd: root, hasUI: false },
    );
    expect(deniedBeforeChange.isError).toBe(true);
    expect(getText(deniedBeforeChange)).toContain("Permission denied for write by policy.");
    expect(getText(deniedBeforeChange)).not.toMatch(/Update |\/reload/);

    await writeProjectSettings(root, { permission: { write: "allow" } });

    const deniedBeforeReload = await registry.getTool("write").execute(
      "2",
      { workdir: ".", path: "src/reload.ts", content: "export const value = 2;\n" },
      undefined,
      undefined,
      { cwd: root, hasUI: false },
    );
    expect(deniedBeforeReload.isError).toBe(true);

    await registry.emit("session_start", { reason: "reload" }, { cwd: root });

    const allowedAfterReload = await registry.getTool("write").execute(
      "3",
      { workdir: ".", path: "src/reload.ts", content: "export const value = 3;\n" },
      undefined,
      undefined,
      { cwd: root, hasUI: false },
    );
    expect(allowedAfterReload.isError).not.toBe(true);
    expect(await readFile(join(root, "src/reload.ts"), "utf8")).toBe("export const value = 3;\n");
  });
  it("reloads yolo runtime mode from pi-base settings", async () => {
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { write: "ask" }, yolo: false });

    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({ select: async () => "No" });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    await registry.runCommand("yolo", "", { cwd: root });
    expect(registry.getStatuses().get("01-pi-base-permission")).toBe("YOLO");

    await writeProjectSettings(root, { permission: { write: "ask" }, yolo: false });
    await registry.emit("session_start", { reason: "reload" }, { cwd: root });
    expect(registry.getStatuses().get("01-pi-base-permission")).toBeUndefined();

    const blocked = await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/reload-yolo.ts", content: "export const value = true;\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(blocked.isError).toBe(true);
    expect(getText(blocked)).toContain("Permission denied by user for write");
  });

  it("respects configured shell patterns and still asks for unmatched commands", async () => {
    // Intent: configured shell rules allow matched commands and prompt for unmatched ones.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "git *": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });

    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({
        execute: async (_toolCallId: string, params: any) => ({
          content: [{ type: "text", text: `ran ${params.command}` }],
        }),
      }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const gitResult = await registry.getTool("shell").execute(
      "1",
      { command: "git status --short", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(gitResult.isError).not.toBe(true);
    expect(prompts).toHaveLength(0);

    const npmResult = await registry.getTool("shell").execute(
      "2",
      { command: "npm test", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(npmResult.isError).not.toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toBe("Permission request: shell [foreground 120s] npm test in .");
  });

  it.each([
    [{ background: true }, "background 1800s"],
    [{ background: true, timeout_seconds: "02.50" }, "background 2.5s"],
    [{ timeout_seconds: 15 }, "foreground 15s"],
    [{ detach: true }, "detach no timeout"],
  ] as const)("shows effective shell limits before the command for %j", async (mode, label) => {
    // Intent: mode and timeout survive truncation without changing command-based rules.
    const cwd = await createTempWorkspace();
    await writeProjectSettings(cwd, { permission: { shell: { "*": "ask", "git *": "allow" } } });
    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true, ui: {
      select: async (title) => { prompts.push(title); return "Yes"; },
    } });
    piBaseExtension(registry.pi as Parameters<typeof piBaseExtension>[0]);
    for (const command of ["git status", `echo ${"x".repeat(100)}`]) {
      await registry.emit("tool_call", { toolName: "shell", input: { command, ...mode } }, { cwd });
    }
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`shell [${label}] echo`);
    expect(prompts[0]).toHaveLength(80);
  });

  it("asks for composite shell commands even when early segments are allowlisted", async () => {
    // Intent: an allowed shell segment cannot authorize a composite command containing later work.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "pwd *": "allow",
          "ls *": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });

    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({
        execute: async (_toolCallId: string, params: any) => ({
          content: [{ type: "text", text: `ran ${params.command}` }],
        }),
      }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const result = await registry.getTool("shell").execute(
      "1",
      { command: "pwd && ls -ld . && touch a.py", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("\n");
    expect(prompts[0]).toContain("pwd && ls -ld . && touch a.py");
  });
  it("uses quote-aware bash segments for static surface permission matching", async () => {
    // Intent: shell permission matching understands static quoted and escaped command segments.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "echo *": "allow",
          "grep *": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });
    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const result = await registry.getTool("shell").execute(
      "1",
      { command: "echo 'a && b; c | d' && echo a\\;b | grep a", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(prompts).toHaveLength(0);
  });

  it("does not allow environment assignment prefixes to satisfy bare command allow rules while keeping deny rules effective", async () => {
    // Intent: stripping leading environment assignments (e.g. LD_PRELOAD, PATH, NODE_ENV) must not
    // grant extra `allow` under `"npm *"`, while explicit env-prefixed allow rules and restrictive
    // `deny` rules continue to match.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "npm *": "allow",
          "rm *": "deny",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });
    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const asked = await registry.getTool("shell").execute(
      "1",
      { command: "NODE_ENV=test DEBUG=pi-base npm test", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(asked.isError).not.toBe(true);
    expect(prompts).toHaveLength(1);

    const denied = await registry.getTool("shell").execute(
      "2",
      { command: "NODE_ENV=test rm -rf tmp", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(denied.isError).toBe(true);
    expect(getText(denied)).toContain("Permission denied for shell");
    expect(prompts).toHaveLength(1);
  });
  it("applies shell permission rules to commands after background separators", async () => {
    // Intent: commands after a background separator remain subject to shell permission rules.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "sleep *": "allow",
          "rm *": "deny",
        },
      },
    });

    const registry = createToolRegistry({ hasUI: true });
    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "should not run" }] }) }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const result = await registry.getTool("shell").execute(
      "1",
      { command: "sleep 1 & rm -rf tmp", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).toBe(true);
    expect(getText(result)).toContain("Permission denied for shell");
  });

  it("applies command rules through static executable quoting, escaping, and paths", async () => {
    // Intent: command authorization stays attached to shell invocations across quoting variants.
    // Intent: shell quote removal and executable paths are static; a deny rule for `rm *` must
    // still match them without requiring a full shell expansion engine.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "allow",
          "rm *": "deny",
        },
      },
    });

    const registry = createToolRegistry({ hasUI: true });
    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "should not run" }] }) }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    for (const [toolCallId, command] of [
      ["quoted-1", "r'm' -rf tmp"],
      ["quoted-2", "'r''m' -rf tmp"],
      ["escaped", "r\\m -rf tmp"],
      ["absolute", "/bin/rm -rf tmp"],
    ] as const) {
      const result = await registry.getTool("shell").execute(
        toolCallId,
        { command, workdir: "." },
        undefined,
        undefined,
        { cwd: root },
      );
      expect(result.isError).toBe(true);
      expect(getText(result)).toContain("Permission denied for shell");
    }
  });

  it("asks for dynamic shell execution even when the visible wrapper is allowlisted", async () => {
    // Intent: allowlisting the wrapper does not make dynamic shell command execution safe.
    // Intent: shell wrappers and command substitutions are unsupported lexical surfaces, so they
    // must ask unless an explicit rule denies the complete command string.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "rm *": "deny",
          "bash *": "allow",
          "echo *": "allow",
          "eval \"$NEXT_COMMAND\"": "deny",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });
    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async (_toolCallId: string, params: any) => ({ content: [{ type: "text", text: `ran ${params.command}` }] }) }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const wrapped = await registry.getTool("shell").execute(
      "1",
      { command: "bash -c \"$REAL_BASH\"", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(wrapped.isError).not.toBe(true);

    const substitution = await registry.getTool("shell").execute(
      "2",
      { command: "echo \"$(rm -rf tmp)\"", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(substitution.isError).not.toBe(true);
    expect(prompts).toHaveLength(2);

    const literal = await registry.getTool("shell").execute(
      "3",
      { command: "echo '$(rm -rf tmp)'", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(literal.isError).not.toBe(true);
    expect(prompts).toHaveLength(2);

    const denied = await registry.getTool("shell").execute(
      "4",
      { command: "eval \"$NEXT_COMMAND\"", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(denied.isError).toBe(true);
    expect(getText(denied)).toContain("Permission denied for shell");
    expect(prompts).toHaveLength(2);
  });
  it("asks for dynamic heredocs, substitutions, command heads, compounds, redirections, and launchers", async () => {
    // Intent: dynamic execution hidden inside an allowlisted outer surface must ask, while a
    // quoted heredoc delimiter keeps the same body literal and needs no confirmation.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "rm *": "deny",
          "cat *": "allow",
          "diff *": "allow",
          "env *": "allow",
          "$CMD *": "allow",
          "(rm *": "allow",
          ">/dev/null *": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });
    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async (_toolCallId: string, params: any) => ({ content: [{ type: "text", text: `ran ${params.command}` }] }) }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const literalHeredoc = await registry.getTool("shell").execute(
      "1",
      { command: "cat <<'EOF'\n$(rm -rf tmp)\nEOF", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(literalHeredoc.isError).not.toBe(true);
    expect(prompts).toHaveLength(0);

    for (const [toolCallId, command] of [
      ["2", "cat <<EOF\n$(rm -rf tmp)\nEOF"],
      ["3", "diff <(rm -rf tmp) expected.txt"],
      ["4", "env -u X bash -c \"$CMD\""],
      ["5", "$CMD -rf tmp"],
      ["6", "(rm -rf tmp)"],
      ["7", ">/dev/null rm -rf tmp"],
    ] as const) {
      const result = await registry.getTool("shell").execute(
        toolCallId,
        { command, workdir: "." },
        undefined,
        undefined,
        { cwd: root },
      );
      expect(result.isError).not.toBe(true);
    }
    expect(prompts).toHaveLength(6);
  });

  it("asks instead of guessing when bash surface syntax is malformed", async () => {
    // Intent: malformed shell syntax prompts rather than bypassing command authorization.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "echo *": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });
    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const result = await registry.getTool("shell").execute(
      "1",
      { command: "echo 'unterminated", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );

    const deniedRoot = await createTempWorkspace();
    await writeProjectSettings(deniedRoot, { permission: { shell: { "*": "deny" } } });
    const deniedRegistry = createToolRegistry({ hasUI: true });
    deniedRegistry.setUI({ select: async () => "Yes" });
    piBaseExtension(deniedRegistry.pi as any);
    registerBashRendererTool(deniedRegistry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "should not run" }] }) }),
    });
    await deniedRegistry.emit("session_start", { reason: "startup" }, { cwd: deniedRoot });
    const denied = await deniedRegistry.getTool("shell").execute(
      "2",
      { command: "echo 'unterminated", workdir: "." },
      undefined,
      undefined,
      { cwd: deniedRoot },
    );
    expect(denied.isError).toBe(true);
    expect(getText(denied)).toContain("Permission denied for shell");
    expect(result.isError).not.toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("echo 'unterminated");
  });

  it("keeps permission summaries single-line and truncates the complete title", async () => {
    // Intent: permission prompts for shell commands remain concise and bounded.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, { permission: { shell: "ask" } });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "Yes";
      },
    });

    piBaseExtension(registry.pi as any);
    registerBashRendererTool(registry.pi as any, {
      createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
    });
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const longCommand = [
      "cat > /tmp/TestDebug.java << 'EOF'",
      "public class TestDebug {",
      "  public static void main(String[] args) {",
      "    System.out.println(\"debug\");",
      "  }",
      "}",
      "EOF",
      "javac /tmp/TestDebug.java && java -cp /tmp TestDebug",
    ].join("\n");

    const result = await registry.getTool("shell").execute(
      "1",
      { command: longCommand, workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Permission request: shell");
    expect(prompts[0]).toContain("TestDebug");
    expect(prompts[0]).toContain("...");
    expect(prompts[0]).not.toContain("\n");
    expect(prompts[0]!.length).toBeLessThanOrEqual(80);
  });

  it("does not allow an outside workdir or traversal alias to satisfy a relative allow rule", async () => {
    // Intent: workdir locates the file but must not shift the trusted authorization root,
    // and raw traversal spellings like src/../secret.txt must not satisfy src/* allow rules.
    const root = await createTempWorkspace();
    const outside = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        write: {
          "*": "ask",
          "src/*.ts": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "No";
      },
    });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const outsideWorkdir = await registry.getTool("write").execute(
      "outside-workdir",
      { workdir: outside, path: "src/evil.ts", content: "nope\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(outsideWorkdir.isError).toBe(true);
    expect(getText(outsideWorkdir)).toContain("Permission denied by user");

    const nestedWorkdir = await registry.getTool("write").execute(
      "nested-workdir",
      { workdir: "sub", path: "src/nested.ts", content: "nope\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(nestedWorkdir.isError).toBe(true);
    expect(getText(nestedWorkdir)).toContain("Permission denied by user");

    const traversal = await registry.getTool("write").execute(
      "traversal",
      { path: "src/../secret.ts", content: "nope\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(traversal.isError).toBe(true);
    expect(getText(traversal)).toContain("Permission denied by user");
    expect(prompts).toHaveLength(3);
  });

  it("checks canonical realpath targets for symlinks and asks on broken symlinks or loops", async () => {
    // Intent: symlinks inside an allowlisted directory cannot redirect writes outside the trusted
    // root or bypass deny rules on the real target, and indeterminate symlinks must ask or deny.
    const root = await createTempWorkspace();
    const outside = await createTempWorkspace();
    const realOutside = await realpath(outside);
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(outside, "target.ts"), "outside\n", "utf8");
    await writeFile(join(root, "docs", "secret.md"), "secret\n", "utf8");
    await symlink(join(outside, "target.ts"), join(root, "src", "escape.ts"));
    await symlink(outside, join(root, "src", "escape-dir"));
    await symlink(join(root, "docs", "secret.md"), join(root, "src", "internal.ts"));
    await symlink(join(outside, "missing.ts"), join(root, "src", "dangling.ts"));
    await symlink(join(outside, "missing-dir"), join(root, "src", "dangling-dir"));
    await symlink(join(root, "src", "loop-b.ts"), join(root, "src", "loop-a.ts"));
    await symlink(join(root, "src", "loop-a.ts"), join(root, "src", "loop-b.ts"));

    await writeProjectSettings(root, {
      permission: {
        write: {
          "*": "ask",
          "docs/*.md": "deny",
          "src/*.ts": "allow",
          [`${realOutside}/explicit.ts`]: "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "No";
      },
    });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    // Symlink to existing outside file must ask, not inherit src/*.ts allow.
    const escapedFile = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "1", input: { path: "src/escape.ts", content: "x" },
    }, { cwd: root });
    expect(escapedFile?.block).toBe(true);

    // New file under symlinked directory pointing outside root must ask.
    const escapedNewFile = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "2", input: { path: "src/escape-dir/new.ts", content: "x" },
    }, { cwd: root });
    expect(escapedNewFile?.block).toBe(true);

    // Symlink to docs/secret.md must stay denied even though src/*.ts allow comes later.
    const internalDenied = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "3", input: { path: "src/internal.ts", content: "x" },
    }, { cwd: root });
    expect(internalDenied).toMatchObject({ block: true, reason: expect.stringContaining("denied for write by policy") });

    // Dangling leaf symlink, dangling ancestor symlink, and symlink loop must ask (never allow).
    for (const [id, path] of [
      ["4", "src/dangling.ts"],
      ["5", "src/dangling-dir/new.ts"],
      ["6", "src/loop-a.ts"],
    ] as const) {
      const decision = await registry.emit("tool_call", {
        type: "tool_call", toolName: "write", toolCallId: id, input: { path, content: "x" },
      }, { cwd: root });
      expect(decision?.block, path).toBe(true);
      expect(decision?.reason, path).toContain("Permission denied by user");
    }
    expect(prompts).toHaveLength(5);

    // Explicit absolute allow rule for outside target succeeds without prompting.
    const explicitOutside = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "7", input: { path: join(outside, "explicit.ts"), content: "ok" },
    }, { cwd: root });
    expect(explicitOutside).toBeUndefined();
    expect(prompts).toHaveLength(5);
  });

  it("keeps legacy restrictive aliases working without letting untrusted aliases grant allow or extra ask", async () => {
    // Intent: old deny/ask rules written against raw or workdir-relative aliases must not silently
    // downgrade to allow, while unmatched resolvable paths keep the existing default allow.
    const root = await createTempWorkspace();
    const outside = await createTempWorkspace();
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "docs", "readme.md"), "ok\n", "utf8");
    await symlink(join(root, "docs", "readme.md"), join(root, "src", "legacy-link.ts"));

    await writeProjectSettings(root, {
      permission: {
        write: {
          "secret.ts": "deny",
          "confirm.ts": "ask",
          "src/legacy-link.ts": "deny",
          "src/*.ts": "allow",
        },
      },
    });

    const prompts: string[] = [];
    const registry = createToolRegistry({ hasUI: true });
    registry.setUI({
      select: async (title) => {
        prompts.push(title);
        return "No";
      },
    });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    // Untrusted alias matching src/*.ts allow with no catch-all ask keeps default allow (no extra ask).
    const outsideDefaultAllow = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "1", input: { workdir: outside, path: "src/unmatched.ts", content: "x" },
    }, { cwd: root });
    expect(outsideDefaultAllow).toBeUndefined();
    expect(prompts).toHaveLength(0);

    // Legacy workdir-relative deny and ask rules still match.
    const legacyDeny = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "2", input: { workdir: "sub", path: "secret.ts", content: "x" },
    }, { cwd: root });
    expect(legacyDeny).toMatchObject({ block: true, reason: expect.stringContaining("denied for write by policy") });

    const legacyAsk = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "3", input: { workdir: "sub", path: "confirm.ts", content: "x" },
    }, { cwd: root });
    expect(legacyAsk).toMatchObject({ block: true, reason: expect.stringContaining("Permission denied by user") });
    expect(prompts).toHaveLength(1);

    // Legacy symlink path deny still blocks even though canonical path is docs/readme.md (and src/*.ts allow comes later).
    const legacyLinkDeny = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "4", input: { path: "src/legacy-link.ts", content: "x" },
    }, { cwd: root });
    expect(legacyLinkDeny).toMatchObject({ block: true, reason: expect.stringContaining("denied for write by policy") });
  });

  it("produces identical decisions across input spellings for the same real target and allows nested new files inside root", async () => {
    // Intent: spelling variants (./, .., backslashes, workdir, absolute path, file:// URL)
    // must collapse to the same canonical target and yield identical allow/deny decisions.
    const root = await createTempWorkspace();
    const realRoot = await realpath(root);
    await mkdir(join(root, "src", "sub"), { recursive: true });
    await writeFile(join(root, "src", "app.ts"), "export const ok = true;\n", "utf8");
    await writeProjectSettings(root, {
      permission: {
        read: { "*": "ask", "src/*.ts": "allow" },
        write: { "*": "ask", "src/*.ts": "allow" },
        lsp_goto_definition: { "*": "ask", "src/*.ts": "allow" },
      },
    });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    // The allow rule for src must not apply to its @src sibling.
    for (const input of [{ path: "@src/app.ts" }, { workdir: "@src", path: "app.ts" }]) {
      await expect(registry.emit("tool_call", {
        type: "tool_call", toolName: "read", toolCallId: "literal-at", input,
      }, { cwd: root, hasUI: false })).resolves.toMatchObject({ block: true });
    }

    const spellings: Array<{ toolName: string; input: Record<string, unknown> }> = [
      { toolName: "read", input: { path: "src/app.ts" } },
      { toolName: "read", input: { path: "./src/./app.ts" } },
      { toolName: "read", input: { path: "src\\app.ts" } },
      { toolName: "read", input: { path: "src/sub/../app.ts" } },
      { toolName: "read", input: { workdir: "src", path: "app.ts" } },
      { toolName: "read", input: { workdir: "/tmp", path: join(realRoot, "src", "app.ts") } },
      { toolName: "read", input: { path: join(realRoot, "src", "app.ts") } },
      { toolName: "lsp_goto_definition", input: { path: pathToFileURL(join(realRoot, "src", "app.ts")).href, line: 1 } },
      // Deeply nested new file whose intermediate directories do not exist yet.
      { toolName: "write", input: { path: "src/deep/nested/new-file.ts", content: "new\n" } },
    ];

    for (const [idx, entry] of spellings.entries()) {
      const decision = await registry.emit("tool_call", {
        type: "tool_call", toolName: entry.toolName, toolCallId: `spell-${idx}`, input: entry.input,
      }, { cwd: root, hasUI: false });
      expect(decision, JSON.stringify(entry)).toBeUndefined();
    }
  });

  it("anchors relative authorization to the loaded project root when configured, or session cwd otherwise", async () => {
    // Intent: trusted root comes from project pi-base.json when present; otherwise from session cwd.
    const root = await createTempWorkspace();
    const pkgDir = join(root, "packages", "app");
    await mkdir(join(pkgDir, "src"), { recursive: true });
    await writeFile(join(pkgDir, "src", "index.ts"), "export {};\n", "utf8");
    await writeProjectSettings(root, {
      permission: {
        write: {
          "*": "ask",
          "packages/app/src/*.ts": "allow",
        },
      },
    });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: pkgDir });

    expect(await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "1", input: { path: "src/index.ts", content: "x" },
    }, { cwd: pkgDir, hasUI: false })).toBeUndefined();

    // Escaping above project root must ask (blocked headless).
    expect(await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "2", input: { path: "../../../outside.ts", content: "x" },
    }, { cwd: pkgDir, hasUI: false })).toMatchObject({
      block: true,
      reason: expect.stringContaining("no interactive UI is available"),
    });

    // Without project config, global rules anchor to session cwd, never to caller workdir.
    const noProjectRoot = await createTempWorkspace();
    const otherRoot = await createTempWorkspace();
    await writeFile(process.env.PI_BASE_GLOBAL_SETTINGS_PATH!, JSON.stringify({
      permission: { write: { "*": "ask", "src/*.ts": "allow" } },
    }), "utf8");
    const globalRegistry = createToolRegistry({ hasUI: false });
    piBaseExtension(globalRegistry.pi as any);
    await globalRegistry.emit("session_start", { reason: "startup" }, { cwd: noProjectRoot });

    expect(await globalRegistry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "3", input: { path: "src/ok.ts", content: "x" },
    }, { cwd: noProjectRoot, hasUI: false })).toBeUndefined();
    expect(await globalRegistry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "4", input: { workdir: otherRoot, path: "src/evil.ts", content: "x" },
    }, { cwd: noProjectRoot, hasUI: false })).toMatchObject({
      block: true,
      reason: expect.stringContaining("no interactive UI is available"),
    });
  });

  it("handles inaccessible directories, non-directory parents, malformed file URLs, and unrestricted tools", async () => {
    // Intent: EACCES, ENOTDIR, unresolvable roots, and malformed LSP file:// URLs preserve explicit
    // deny and otherwise ask (blocking headless), while tools without restrictive rules skip realpath.
    const root = await createTempWorkspace();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "file.ts"), "not a dir\n", "utf8");
    const lockedDir = join(root, "src", "locked");
    await mkdir(lockedDir, { recursive: true });

    await writeProjectSettings(root, {
      permission: {
        "*": "allow",
        write: { "*": "ask", "src/*": "allow" },
        lsp_goto_definition: { "*": "ask", "src/*": "allow", "file://blocked-host/*": "deny" },
      },
    });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    // ENOTDIR: regular file used as parent directory -> indeterminate -> ask -> blocked headless.
    const notDir = await registry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "enotdir", input: { path: "src/file.ts/child.ts", content: "x" },
    }, { cwd: root, hasUI: false });
    expect(notDir).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });

    // Malformed LSP file:// URL: explicit deny wins, otherwise ask (blocked headless).
    const malformedAsk = await registry.emit("tool_call", {
      type: "tool_call", toolName: "lsp_goto_definition", toolCallId: "url-ask", input: { path: "file://other-host/src/a.ts", line: 1 },
    }, { cwd: root, hasUI: false });
    expect(malformedAsk).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });

    const malformedDeny = await registry.emit("tool_call", {
      type: "tool_call", toolName: "lsp_goto_definition", toolCallId: "url-deny", input: { path: "file://blocked-host/src/a.ts", line: 1 },
    }, { cwd: root, hasUI: false });
    expect(malformedDeny).toMatchObject({ block: true, reason: expect.stringContaining("denied for lsp_goto_definition by policy") });

    // Tool without any restrictive rules (read inherits only "*": "allow") does not prompt on broken symlink.
    await symlink(join(root, "missing-target"), join(root, "src", "broken-read.ts"));
    const unrestrictedRead = await registry.emit("tool_call", {
      type: "tool_call", toolName: "read", toolCallId: "unrestricted", input: { path: "src/broken-read.ts" },
    }, { cwd: root, hasUI: false });
    expect(unrestrictedRead).toBeUndefined();

    // Real EACCES on non-root POSIX + deterministic injected EACCES / unresolvable root.
    await chmod(lockedDir, 0o000);
    try {
      if (process.getuid?.() !== 0) {
        const lockedDecision = await registry.emit("tool_call", {
          type: "tool_call", toolName: "write", toolCallId: "eacces-real", input: { path: "src/locked/file.ts", content: "x" },
        }, { cwd: root, hasUI: false });
        expect(lockedDecision).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });
      }
    } finally {
      await chmod(lockedDir, 0o700);
    }

    const eaccesErr = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const injectedRegistry = createToolRegistry({ hasUI: false });
    registerPermissionGuard(injectedRegistry.pi as any, {
      loadSettings: () => ({
        globalPath: "",
        projectPath: join(root, ".pi", "pi-base.json"),
        settings: {
          permission: {
            write: [
              { pattern: "*", action: "deny" },
              { pattern: "src/*", action: "allow" },
            ],
          },
        },
      }),
      isYoloEnabled: () => false,
      pathFs: {
        realpath: async (p) => {
          if (p.includes("locked")) throw eaccesErr;
          return p;
        },
        lstat: async () => {
          throw eaccesErr;
        },
      },
    });
    // Under "*": "deny" + "src/*": "allow", EACCES must preserve deny rather than auto-allowing.
    const eaccesDenied = await injectedRegistry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "eacces-deny", input: { path: "src/locked/a.ts", content: "x" },
    }, { cwd: root, hasUI: false });
    expect(eaccesDenied).toMatchObject({ block: true, reason: expect.stringContaining("denied for write by policy") });
  });

  it("enforces Windows cross-drive, UNC, sibling prefix, and file URL root containment", async () => {
    // Intent: on Windows, different drives, UNC shares, and sibling prefixes must never satisfy
    // relative allow rules; explicit absolute rules remain supported.
    const virtualDirs = new Set([
      "C:\\repo",
      "C:\\repo\\src",
      "C:\\repo2",
      "D:\\repo",
      "D:\\repo\\src",
      "\\\\server\\share",
      "\\\\server\\share\\src",
    ]);
    const virtualFiles = new Set([
      "C:\\repo\\src\\app.ts",
      "D:\\repo\\src\\app.ts",
      "\\\\server\\share\\src\\app.ts",
      "C:\\repo2\\src\\app.ts",
    ]);
    const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const winRegistry = createToolRegistry({ hasUI: false });
    registerPermissionGuard(winRegistry.pi as any, {
      loadSettings: () => ({
        globalPath: "",
        projectPath: "C:\\repo\\.pi\\pi-base.json",
        settings: {
          permission: {
            write: [
              { pattern: "*", action: "ask" },
              { pattern: "src/*.ts", action: "allow" },
              { pattern: "D:/repo/explicit/*.ts", action: "allow" },
            ],
            lsp_goto_definition: [
              { pattern: "*", action: "ask" },
              { pattern: "src/*.ts", action: "allow" },
            ],
          },
        },
      }),
      isYoloEnabled: () => false,
      platform: "win32",
      pathFs: {
        realpath: async (p) => {
          if (virtualDirs.has(p) || virtualFiles.has(p)) return p;
          throw enoent();
        },
        lstat: async (p) => {
          if (virtualDirs.has(p)) return { isSymbolicLink: () => false, isDirectory: () => true };
          if (virtualFiles.has(p)) return { isSymbolicLink: () => false, isDirectory: () => false };
          throw enoent();
        },
      },
    });

    const check = (toolName: string, input: Record<string, unknown>) => winRegistry.emit("tool_call", {
      type: "tool_call", toolName, toolCallId: JSON.stringify(input), input,
    }, { cwd: "C:\\repo", hasUI: false });

    // Inside C:\repo -> allowed (case-insensitive on win32).
    expect(await check("write", { path: "SRC\\app.ts" })).toBeUndefined();
    expect(await check("lsp_goto_definition", { path: "file:///C:/repo/src/app.ts", line: 1 })).toBeUndefined();

    // Cross-drive, UNC, sibling prefix, and outside workdir -> must ask (blocked headless).
    expect(await check("write", { path: "D:\\repo\\src\\app.ts" })).toMatchObject({ block: true });
    expect(await check("write", { workdir: "D:\\repo", path: "src\\app.ts" })).toMatchObject({ block: true });
    expect(await check("write", { path: "\\\\server\\share\\src\\app.ts" })).toMatchObject({ block: true });
    expect(await check("write", { path: "C:\\repo2\\src\\app.ts" })).toMatchObject({ block: true });
    expect(await check("lsp_goto_definition", { path: "file:///D:/repo/src/app.ts", line: 1 })).toMatchObject({ block: true });
    expect(await check("lsp_goto_definition", { path: "file://server/share/src/app.ts", line: 1 })).toMatchObject({ block: true });

    // Explicit absolute cross-drive allow rule succeeds for new file under D:\repo.
    expect(await check("write", { path: "D:\\repo\\explicit\\ok.ts" })).toBeUndefined();

    // Non-existent drive root (Z:\) cannot be resolved -> indeterminate -> asks (blocked headless).
    expect(await check("write", { path: "Z:\\missing\\file.ts" })).toMatchObject({
      block: true,
      reason: expect.stringContaining("no interactive UI is available"),
    });
  });

  it("falls back to session cwd when projectPath is empty and treats unresolvable roots or non-dir ancestors conservatively", async () => {
    // Intent: empty projectPath anchors to session cwd, and realpath/lstat failures on trusted root
    // or non-directory ancestors never grant allow.
    const root = await createTempWorkspace();
    const fallbackRegistry = createToolRegistry({ hasUI: false });
    registerPermissionGuard(fallbackRegistry.pi as any, {
      loadSettings: () => ({
        globalPath: "",
        projectPath: "",
        settings: {
          permission: {
            write: [
              { pattern: "*", action: "ask" },
              { pattern: "src/*.ts", action: "allow" },
            ],
          },
        },
      }),
      isYoloEnabled: () => false,
    });
    expect(await fallbackRegistry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "empty-project-path", input: { path: "src/ok.ts", content: "x" },
    }, { cwd: root, hasUI: false })).toBeUndefined();

    // Unresolvable trusted root -> indeterminate -> asks (blocked headless).
    expect(await fallbackRegistry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "missing-root", input: { path: "src/ok.ts", content: "x" },
    }, { cwd: join(root, "does-not-exist-root"), hasUI: false })).toMatchObject({
      block: true,
      reason: expect.stringContaining("no interactive UI is available"),
    });

    // Virtual non-directory ancestor returned after ENOENT walk-up -> indeterminate -> asks.
    const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const nonDirRegistry = createToolRegistry({ hasUI: false });
    registerPermissionGuard(nonDirRegistry.pi as any, {
      loadSettings: () => ({
        globalPath: "",
        projectPath: "",
        settings: { permission: { write: [{ pattern: "*", action: "ask" }, { pattern: "src/*", action: "allow" }] } },
      }),
      isYoloEnabled: () => false,
      pathFs: {
        realpath: async (p) => {
          if (p === root || p === join(root, "src")) return p;
          throw enoent();
        },
        lstat: async (p) => {
          if (p === join(root, "src")) return { isSymbolicLink: () => false, isDirectory: () => false };
          throw enoent();
        },
      },
    });
    expect(await nonDirRegistry.emit("tool_call", {
      type: "tool_call", toolName: "write", toolCallId: "non-dir-ancestor", input: { path: "src/new.ts", content: "x" },
    }, { cwd: root, hasUI: false })).toMatchObject({
      block: true,
      reason: expect.stringContaining("no interactive UI is available"),
    });
  });

  it("does not apply path slash normalization or HOME expansion to shell permission rules", async () => {
    // Intent: shell rules match literal command text (trimmed) without rewriting backslashes or expanding HOME.
    const root = await createTempWorkspace();
    const home = homedir();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "echo a/b": "allow",
          "~/bin/tool": "allow",
          "$HOME/bin/tool": "allow",
          "echo literal\\slash": "deny",
        },
      },
    });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const check = (command: string) => registry.emit("tool_call", {
      type: "tool_call", toolName: "shell", toolCallId: command, input: { command },
    }, { cwd: root, hasUI: false });

    // Exact slash command allowed; backslash variant must NOT match slash allow rule.
    expect(await check("echo a/b")).toBeUndefined();
    expect(await check("echo a\\b")).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });

    // Backslash deny rule denies backslash command, not slash command.
    expect(await check("echo literal\\slash")).toMatchObject({ block: true, reason: expect.stringContaining("denied for shell by policy") });
    expect(await check("echo literal/slash")).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });

    // HOME shortcut in shell rule must NOT expand to homedir() to authorize an absolute executable path.
    expect(await check(`${home}/bin/tool`)).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });
  });

  it("requires exact match or explicit wildcard for shell allow while keeping stripped restrictive matches", async () => {
    // Intent: exact shell allow matches only the complete segment; stripping env prefixes, paths,
    // quoting, or trailing args must never grant extra allow, while deny/ask rules keep matching them.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "git status": "allow",
          "git diff*": "allow",
          "npm *": "allow",
          "NODE_ENV=test npm *": "allow",
          "rm": "deny",
          "curl *": "deny",
        },
      },
    });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const check = (command: string) => registry.emit("tool_call", {
      type: "tool_call", toolName: "shell", toolCallId: command, input: { command },
    }, { cwd: root, hasUI: false });

    // Exact allow matches only the exact segment; extra args require explicit wildcard.
    expect(await check("git status")).toBeUndefined();
    expect(await check("git status --short")).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });
    expect(await check("git diff")).toBeUndefined();
    expect(await check("git diff --stat")).toBeUndefined();

    // Stripping env prefix, executable path, quoting, or bare command for "npm *" must NOT grant allow.
    expect(await check("npm test")).toBeUndefined();
    expect(await check("NODE_ENV=test npm test")).toBeUndefined();
    expect(await check("npm")).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });
    expect(await check("LD_PRELOAD=/tmp/evil.so npm test")).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });
    expect(await check("/tmp/fake/npm test")).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });
    expect(await check("n'p'm test")).toMatchObject({ block: true, reason: expect.stringContaining("no interactive UI is available") });

    // Legacy restrictive deny rules (bare command, env prefix, path, quoting, line continuation) stay denied.
    for (const denied of [
      "rm -rf tmp",
      "FOO=1 rm -rf tmp",
      "/bin/rm -rf tmp",
      "r'm' -rf tmp",
      "r\\\nm -rf tmp",
      "FOO=1 /usr/bin/curl https://example.com",
    ]) {
      expect(await check(denied), denied).toMatchObject({
        block: true,
        reason: expect.stringContaining("denied for shell by policy"),
      });
    }
  });

  it("merges multi-segment shell decisions as deny > ask > allow and preserves explicit deny on unsupported syntax across all shell modes", async () => {
    // Intent: foreground, background, and detach share identical shell policy decisions, deny always
    // dominates ask/allow across segments, and unsupported syntax cannot downgrade explicit deny.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "git status": "allow",
          "echo *": "allow",
          "cat *": "allow",
          "builtin *": "allow",
          "ba *": "allow",
          "bash *": "allow",
          "rm *": "deny",
        },
      },
    });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    const modes = [{}, { background: true }, { detach: true }] as const;
    for (const mode of modes) {
      const check = (command: string) => registry.emit("tool_call", {
        type: "tool_call", toolName: "shell", toolCallId: `${JSON.stringify(mode)}:${command}`, input: { command, ...mode },
      }, { cwd: root, hasUI: false });

      expect(await check("git status")).toBeUndefined();
      expect(await check("rm -rf tmp && npm test")).toMatchObject({ block: true, reason: expect.stringContaining("denied for shell by policy") });
      expect(await check("echo ok && rm -rf tmp && echo $(date)")).toMatchObject({ block: true, reason: expect.stringContaining("denied for shell by policy") });
      expect(await check("echo { && rm -rf tmp && echo }")).toMatchObject({ block: true, reason: expect.stringContaining("denied for shell by policy") });
      expect(await check("echo [[ && rm -rf tmp && echo ]]")).toMatchObject({ block: true, reason: expect.stringContaining("denied for shell by policy") });
      expect(await check("git status # comment \\\nrm -rf tmp")).toMatchObject({ block: true, reason: expect.stringContaining("denied for shell by policy") });

      for (const askCommand of [
        "ba\\\nsh -c 'echo hi'",
        "cat 0<<'EOF'\n'\nEOF\nrm -rf tmp # '",
        "cat <<EOF",
        "builtin eval 'echo hi'",
        "echo $((1 + 2))",
        "(( x = 1 ))",
        "echo $'\\'' && echo hi #'",
      ]) {
        expect(await check(askCommand), `${JSON.stringify(mode)} ${askCommand}`).toMatchObject({
          block: true,
          reason: expect.stringContaining("no interactive UI is available"),
        });
      }
    }

    // Catch-all deny must not be downgraded to ask by a later allow rule when syntax is unsupported.
    const denyAllRoot = await createTempWorkspace();
    await writeProjectSettings(denyAllRoot, {
      permission: { shell: { "*": "deny", "bash *": "allow" } },
    });
    const denyAllRegistry = createToolRegistry({ hasUI: false });
    piBaseExtension(denyAllRegistry.pi as any);
    await denyAllRegistry.emit("session_start", { reason: "startup" }, { cwd: denyAllRoot });
    expect(await denyAllRegistry.emit("tool_call", {
      type: "tool_call", toolName: "shell", toolCallId: "deny-not-downgraded", input: { command: 'bash -c "$CMD"' },
    }, { cwd: denyAllRoot, hasUI: false })).toMatchObject({
      block: true,
      reason: expect.stringContaining("denied for shell by policy"),
    });
  });

  it("verifies the old-to-new permission tightening matrix without downgrading any legacy deny or ask rule", async () => {
    // Intent: document and lock every intentional old->new tightening (A1 path + A2 shell) and
    // verify that previously denied/asked cases never silently become allow.
    const root = await createTempWorkspace();
    const outside = await createTempWorkspace();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(outside, "target.ts"), "outside\n", "utf8");
    await symlink(join(outside, "target.ts"), join(root, "src", "sym.ts"));
    await symlink(join(outside, "missing.ts"), join(root, "src", "broken.ts"));

    await writeProjectSettings(root, {
      permission: {
        write: {
          "*": "ask",
          "src/*.ts": "allow",
          "legacy-blocked.ts": "deny",
          "legacy-confirm.ts": "ask",
        },
        shell: {
          "*": "ask",
          "git status": "allow",
          "npm *": "allow",
          "echo *": "allow",
          "printf a/b": "allow",
          "rm": "deny",
          "curl *": "ask",
        },
      },
    });

    const registry = createToolRegistry({ hasUI: false });
    piBaseExtension(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    type MatrixDecision = "allow" | "ask" | "deny";
    const evaluate = async (toolName: string, input: Record<string, unknown>): Promise<MatrixDecision> => {
      const result = await registry.emit("tool_call", {
        type: "tool_call", toolName, toolCallId: `${toolName}:${JSON.stringify(input)}`, input,
      }, { cwd: root, hasUI: false });
      if (!result?.block) return "allow";
      if (result.reason?.includes("denied for")) return "deny";
      return "ask";
    };

    const matrix: Array<{ label: string; toolName: string; input: Record<string, unknown>; expected: MatrixDecision }> = [
      // Tightened (old: allow -> new: ask)
      { label: "outside workdir spoofing relative allow", toolName: "write", input: { workdir: outside, path: "src/x.ts", content: "" }, expected: "ask" },
      { label: "nested workdir spoofing relative allow", toolName: "write", input: { workdir: "sub", path: "src/x.ts", content: "" }, expected: "ask" },
      { label: "dotdot traversal alias spoofing relative allow", toolName: "write", input: { path: "src/../out.ts", content: "" }, expected: "ask" },
      { label: "symlink escaping trusted root", toolName: "write", input: { path: "src/sym.ts", content: "" }, expected: "ask" },
      { label: "broken symlink in allowlisted dir", toolName: "write", input: { path: "src/broken.ts", content: "" }, expected: "ask" },
      { label: "exact shell allow with extra args", toolName: "shell", input: { command: "git status --short" }, expected: "ask" },
      { label: "wildcard shell allow without trailing arg", toolName: "shell", input: { command: "npm" }, expected: "ask" },
      { label: "env-prefixed shell allow", toolName: "shell", input: { command: "NODE_ENV=test npm test" }, expected: "ask" },
      { label: "absolute-path shell allow", toolName: "shell", input: { command: "/usr/bin/npm test" }, expected: "ask" },
      { label: "backslash command against slash shell allow", toolName: "shell", input: { command: "printf a\\b" }, expected: "ask" },
      { label: "arithmetic expansion in shell", toolName: "shell", input: { command: "echo $((1 + 2))" }, expected: "ask" },
      { label: "arg-position brace in shell", toolName: "shell", input: { command: "echo {a,b}" }, expected: "ask" },
      { label: "double-bracket in shell", toolName: "shell", input: { command: '[[ -n "x" ]] && echo ok' }, expected: "ask" },
      // Preserved allow (valid canonical / exact / explicit wildcard)
      { label: "canonical path inside trusted root", toolName: "write", input: { path: "src/ok.ts", content: "" }, expected: "allow" },
      { label: "exact shell match", toolName: "shell", input: { command: "git status" }, expected: "allow" },
      { label: "explicit wildcard shell match", toolName: "shell", input: { command: "npm test" }, expected: "allow" },
      // Preserved legacy deny/ask (must NEVER downgrade to allow)
      { label: "legacy workdir-relative deny", toolName: "write", input: { workdir: "sub", path: "legacy-blocked.ts", content: "" }, expected: "deny" },
      { label: "legacy workdir-relative ask", toolName: "write", input: { workdir: "sub", path: "legacy-confirm.ts", content: "" }, expected: "ask" },
      { label: "legacy bare shell deny with args", toolName: "shell", input: { command: "rm -rf tmp" }, expected: "deny" },
      { label: "legacy env-prefixed shell deny", toolName: "shell", input: { command: "FOO=1 /bin/rm -rf tmp" }, expected: "deny" },
      { label: "legacy shell ask via path", toolName: "shell", input: { command: "/usr/bin/curl https://example.com" }, expected: "ask" },
    ];

    for (const row of matrix) {
      expect(await evaluate(row.toolName, row.input), row.label).toBe(row.expected);
    }
  });

  it("restricts relative wildcard allow rules to canonical paths inside the trusted root while preserving absolute, home, global *, and restrictive rules", async () => {
    // Intent: leading-wildcard relative allow rules (*.md, */docs/*.md, docs/*.md) must match only
    // canonical paths inside the trusted root, never outside absolute paths, outside workdirs,
    // escaping symlinks, or top-level paths matched via absolute prefixes; explicit absolute rules,
    // ~/.../$HOME/${HOME} rules, global '*', and restrictive deny/ask rules keep their contracts.
    const root = await createTempWorkspace();
    const outside = await createTempWorkspace();
    const realRoot = await realpath(root);
    const realOutside = await realpath(outside);
    const outsideBase = basename(outside);

    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "packages", "app", "docs"), { recursive: true });
    await mkdir(join(outside, "docs"), { recursive: true });
    await mkdir(join(outside, "secrets"), { recursive: true });
    await writeFile(join(root, "README.md"), "root\n", "utf8");
    await writeFile(join(root, "docs", "guide.md"), "guide\n", "utf8");
    await writeFile(join(root, "packages", "app", "docs", "spec.md"), "spec\n", "utf8");
    await writeFile(join(outside, "outside.md"), "outside\n", "utf8");
    await writeFile(join(outside, "docs", "outside.md"), "outside docs\n", "utf8");
    await writeFile(join(outside, "secret.env"), "SECRET=1\n", "utf8");
    await writeFile(join(outside, "secrets", "key.txt"), "key\n", "utf8");
    await symlink(join(outside, "outside.md"), join(root, "docs", "escape.md"));
    await symlink(join(outside, "docs", "outside.md"), join(root, "packages", "app", "docs", "escape.md"));
    await symlink(outside, join(root, "docs", "escape-dir"));
    await symlink(join(outside, "missing.md"), join(root, "docs", "broken.md"));

    type MatrixDecision = "allow" | "ask" | "deny";
    const createEvaluator = (permission: Record<string, unknown>) => {
      const registry = createToolRegistry({ hasUI: false });
      registerPermissionGuard(registry.pi as any, {
        loadSettings: () => ({
          globalPath: "",
          projectPath: join(root, ".pi", "pi-base.json"),
          settings: { permission: permission as any },
        }),
        isYoloEnabled: () => false,
      });
      return async (toolName: string, input: Record<string, unknown>): Promise<MatrixDecision> => {
        const result = await registry.emit("tool_call", {
          type: "tool_call", toolName, toolCallId: `${toolName}:${JSON.stringify(input)}`, input,
        }, { cwd: root, hasUI: false });
        if (!result?.block) return "allow";
        if (result.reason?.includes("denied for")) return "deny";
        return "ask";
      };
    };

    // 1. Relative "*.md" allow rule must only match canonical paths inside trusted root.
    const evalStarMd = createEvaluator({
      write: [
        { pattern: "*", action: "ask" },
        { pattern: "*.md", action: "allow" },
      ],
    });
    const starMdMatrix: Array<{ label: string; input: Record<string, unknown>; expected: MatrixDecision }> = [
      { label: "root README.md", input: { path: "README.md" }, expected: "allow" },
      { label: "nested docs/guide.md", input: { path: "docs/guide.md" }, expected: "allow" },
      { label: "inside root via absolute path", input: { path: join(realRoot, "docs", "guide.md") }, expected: "allow" },
      { label: "inside root via workdir", input: { workdir: "docs", path: "guide.md" }, expected: "allow" },
      { label: "new nested md inside root", input: { path: "newdir/note.md" }, expected: "allow" },
      { label: "non-md inside root", input: { path: "docs/guide.txt" }, expected: "ask" },
      { label: "outside absolute md", input: { path: join(realOutside, "outside.md") }, expected: "ask" },
      { label: "outside parent traversal md", input: { path: `../${outsideBase}/outside.md` }, expected: "ask" },
      { label: "outside workdir md", input: { workdir: outside, path: "outside.md" }, expected: "ask" },
      { label: "escaping symlink md", input: { path: "docs/escape.md" }, expected: "ask" },
      { label: "new md under escaping symlink dir", input: { path: "docs/escape-dir/new.md" }, expected: "ask" },
    ];
    for (const row of starMdMatrix) {
      expect(await evalStarMd("write", row.input), `*.md: ${row.label}`).toBe(row.expected);
    }

    // 2. Relative "*/docs/*.md" must match only nested docs inside root, never top-level docs/ or outside paths.
    const evalNestedDocs = createEvaluator({
      write: [
        { pattern: "*", action: "ask" },
        { pattern: "*/docs/*.md", action: "allow" },
      ],
    });
    expect(await evalNestedDocs("write", { path: "packages/app/docs/spec.md" })).toBe("allow");
    expect(await evalNestedDocs("write", { path: "docs/guide.md" })).toBe("ask");
    expect(await evalNestedDocs("write", { path: join(realOutside, "docs", "outside.md") })).toBe("ask");
    expect(await evalNestedDocs("write", { workdir: outside, path: "docs/outside.md" })).toBe("ask");
    expect(await evalNestedDocs("write", { path: "packages/app/docs/escape.md" })).toBe("ask");

    // 3. Relative "docs/*.md" must match only root/docs/*.md.
    const evalDocsMd = createEvaluator({
      write: [
        { pattern: "*", action: "ask" },
        { pattern: "docs/*.md", action: "allow" },
      ],
    });
    expect(await evalDocsMd("write", { path: "docs/guide.md" })).toBe("allow");
    expect(await evalDocsMd("write", { path: "packages/app/docs/spec.md" })).toBe("ask");
    expect(await evalDocsMd("write", { workdir: outside, path: "docs/outside.md" })).toBe("ask");
    expect(await evalDocsMd("write", { path: join(realOutside, "docs", "outside.md") })).toBe("ask");
    expect(await evalDocsMd("write", { path: "docs/escape.md" })).toBe("ask");

    // 4. Explicit absolute, ~/..., $HOME/..., ${HOME}/..., "**" (relative-only), and global '*' allow rules.
    const home = homedir();
    const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const homeRegistry = createToolRegistry({ hasUI: false });
    registerPermissionGuard(homeRegistry.pi as any, {
      loadSettings: () => ({
        globalPath: "",
        projectPath: join(root, ".pi", "pi-base.json"),
        settings: {
          permission: {
            write: [
              { pattern: "*", action: "ask" },
              { pattern: "~/pi-base-home-allow/*.md", action: "allow" },
              { pattern: "$HOME/pi-base-env-allow/*.md", action: "allow" },
              { pattern: "${HOME}/pi-base-brace-allow/*.md", action: "allow" },
            ],
          },
        },
      }),
      isYoloEnabled: () => false,
      pathFs: {
        realpath: async (p) => {
          if (p === root || p === realRoot || p === home) return p;
          throw enoent();
        },
        lstat: async (p) => {
          if (p === root || p === realRoot || p === home) {
            return { isSymbolicLink: () => false, isDirectory: () => true };
          }
          throw enoent();
        },
      },
    });
    const evalHome = async (input: Record<string, unknown>): Promise<MatrixDecision> => {
      const result = await homeRegistry.emit("tool_call", {
        type: "tool_call", toolName: "write", toolCallId: `home:${JSON.stringify(input)}`, input,
      }, { cwd: root, hasUI: false });
      if (!result?.block) return "allow";
      if (result.reason?.includes("denied for")) return "deny";
      return "ask";
    };
    expect(await evalHome({ path: "~/pi-base-home-allow/note.md" })).toBe("allow");
    expect(await evalHome({ path: "$HOME/pi-base-env-allow/note.md" })).toBe("allow");
    expect(await evalHome({ path: "${HOME}/pi-base-brace-allow/note.md" })).toBe("allow");
    expect(await evalHome({ path: "pi-base-home-allow/note.md" })).toBe("ask");

    const evalAbsoluteAndGlobal = createEvaluator({
      "*": [{ pattern: "*", action: "ask" }],
      read: [{ pattern: "*", action: "allow" }],
      write: [
        { pattern: "*", action: "ask" },
        { pattern: `${realOutside}/docs/*.md`, action: "allow" },
      ],
      grep: [
        { pattern: "*", action: "ask" },
        { pattern: "**", action: "allow" },
      ],
    });
    expect(await evalAbsoluteAndGlobal("write", { path: join(realOutside, "docs", "outside.md") })).toBe("allow");
    expect(await evalAbsoluteAndGlobal("write", { path: "packages/app/docs/escape.md" })).toBe("allow");
    expect(await evalAbsoluteAndGlobal("write", { path: join(realOutside, "outside.md") })).toBe("ask");
    // Only exact global '*' matches outside root; '**' is treated as a relative pattern.
    expect(await evalAbsoluteAndGlobal("grep", { path: "README.md" })).toBe("allow");
    expect(await evalAbsoluteAndGlobal("grep", { path: join(realOutside, "outside.md") })).toBe("ask");
    // Global '*' allow authorizes any resolved canonical target, while indeterminate targets still ask.
    expect(await evalAbsoluteAndGlobal("read", { path: "README.md" })).toBe("allow");
    expect(await evalAbsoluteAndGlobal("read", { path: join(realOutside, "outside.md") })).toBe("allow");
    expect(await evalAbsoluteAndGlobal("read", { path: "docs/escape.md" })).toBe("allow");
    expect(await evalAbsoluteAndGlobal("read", { path: "docs/broken.md" })).toBe("ask");

    // 5. Restrictive deny/ask rules continue matching all canonical & alias candidates including outside targets.
    const evalRestrictive = createEvaluator({
      write: [
        { pattern: "*", action: "allow" },
        { pattern: "*.env", action: "deny" },
        { pattern: "*/secrets/*.txt", action: "deny" },
        { pattern: "*.bak", action: "ask" },
      ],
      edit: [
        { pattern: "*", action: "deny" },
        { pattern: "*.md", action: "allow" },
      ],
    });
    expect(await evalRestrictive("write", { path: ".env" })).toBe("deny");
    expect(await evalRestrictive("write", { path: join(realOutside, "secret.env") })).toBe("deny");
    expect(await evalRestrictive("write", { workdir: outside, path: "secret.env" })).toBe("deny");
    expect(await evalRestrictive("write", { path: join(realOutside, "secrets", "key.txt") })).toBe("deny");
    expect(await evalRestrictive("write", { path: join(realOutside, "notes.bak") })).toBe("ask");
    expect(await evalRestrictive("write", { path: join(realOutside, "outside.md") })).toBe("allow");
    // Under "*": "deny" + "*.md": "allow", relative allow grants inside root only and never overrides deny outside root.
    expect(await evalRestrictive("edit", { path: "README.md" })).toBe("allow");
    expect(await evalRestrictive("edit", { path: join(realOutside, "outside.md") })).toBe("deny");
    expect(await evalRestrictive("edit", { path: "docs/escape.md" })).toBe("deny");
  });

  it("enforces relative vs absolute allow separation for Windows drives, UNC shares, global *, and deny compatibility", async () => {
    // Intent: on win32, relative wildcards (*.md, */docs/*.md) must not match other drives, sibling
    // prefixes, or UNC shares; explicit drive ([A-Za-z]:/) and UNC (//server/share/...) rules match
    // canonical absolute paths case-insensitively, global '*' matches any resolved path, and '*.env'
    // deny remains effective across drives and UNC shares.
    const virtualDirs = new Set([
      "C:\\repo",
      "C:\\repo\\docs",
      "C:\\repo\\packages",
      "C:\\repo\\packages\\app",
      "C:\\repo\\packages\\app\\docs",
      "C:\\repo2",
      "C:\\repo2\\docs",
      "D:\\outside",
      "D:\\outside\\docs",
      "D:\\allowed",
      "D:\\allowed-bs",
      "\\\\server\\share",
      "\\\\server\\share\\docs",
      "\\\\server\\allowed",
      "\\\\server\\allowed-slash",
    ]);
    const virtualFiles = new Set([
      "C:\\repo\\README.md",
      "C:\\repo\\docs\\guide.md",
      "C:\\repo\\packages\\app\\docs\\spec.md",
      "C:\\repo\\config.env",
      "C:\\repo2\\README.md",
      "C:\\repo2\\docs\\guide.md",
      "D:\\outside\\README.md",
      "D:\\outside\\docs\\guide.md",
      "D:\\outside\\secret.env",
      "D:\\allowed\\ok.md",
      "D:\\allowed\\secret.env",
      "D:\\allowed-bs\\OK.MD",
      "\\\\server\\share\\README.md",
      "\\\\server\\share\\docs\\guide.md",
      "\\\\server\\share\\prod.env",
      "\\\\server\\allowed\\ok.md",
      "\\\\server\\allowed-slash\\OK.MD",
    ]);
    const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const registry = createToolRegistry({ hasUI: false });
    registerPermissionGuard(registry.pi as any, {
      loadSettings: () => ({
        globalPath: "",
        projectPath: "C:\\repo\\.pi\\pi-base.json",
        settings: {
          permission: {
            "*": [{ pattern: "*", action: "ask" }],
            read: [{ pattern: "*", action: "allow" }],
            write: [
              { pattern: "*", action: "ask" },
              { pattern: "*.md", action: "allow" },
              { pattern: "D:/allowed/*.md", action: "allow" },
              { pattern: "D:\\allowed-bs\\*.md", action: "allow" },
              { pattern: "\\\\server\\allowed\\*.md", action: "allow" },
              { pattern: "//server/allowed-slash/*.md", action: "allow" },
              { pattern: "*.env", action: "deny" },
            ],
            edit: [
              { pattern: "*", action: "ask" },
              { pattern: "*/docs/*.md", action: "allow" },
            ],
          },
        },
      }),
      isYoloEnabled: () => false,
      platform: "win32",
      pathFs: {
        realpath: async (p) => {
          if (virtualDirs.has(p) || virtualFiles.has(p)) return p;
          throw enoent();
        },
        lstat: async (p) => {
          if (virtualDirs.has(p)) return { isSymbolicLink: () => false, isDirectory: () => true };
          if (virtualFiles.has(p)) return { isSymbolicLink: () => false, isDirectory: () => false };
          throw enoent();
        },
      },
    });

    type MatrixDecision = "allow" | "ask" | "deny";
    const evaluate = async (toolName: string, input: Record<string, unknown>): Promise<MatrixDecision> => {
      const result = await registry.emit("tool_call", {
        type: "tool_call", toolName, toolCallId: `${toolName}:${JSON.stringify(input)}`, input,
      }, { cwd: "C:\\repo", hasUI: false });
      if (!result?.block) return "allow";
      if (result.reason?.includes("denied for")) return "deny";
      return "ask";
    };

    const matrix: Array<{ label: string; toolName: string; input: Record<string, unknown>; expected: MatrixDecision }> = [
      // Inside C:\repo
      { label: "inside root README.md", toolName: "write", input: { path: "README.md" }, expected: "allow" },
      { label: "inside root nested md (case-insensitive)", toolName: "write", input: { path: "docs\\guide.md" }, expected: "allow" },
      { label: "inside root nested */docs/*.md", toolName: "edit", input: { path: "packages\\app\\docs\\spec.md" }, expected: "allow" },
      { label: "inside root top-level docs/ does not match */docs/*.md", toolName: "edit", input: { path: "docs\\guide.md" }, expected: "ask" },
      // Outside C:\repo must NOT match relative wildcards (*.md or */docs/*.md)
      { label: "cross-drive md blocked by *.md", toolName: "write", input: { path: "D:\\outside\\README.md" }, expected: "ask" },
      { label: "cross-drive workdir md blocked by *.md", toolName: "write", input: { workdir: "D:\\outside", path: "README.md" }, expected: "ask" },
      { label: "cross-drive docs md blocked by */docs/*.md", toolName: "edit", input: { path: "D:\\outside\\docs\\guide.md" }, expected: "ask" },
      { label: "sibling prefix md blocked by *.md", toolName: "write", input: { path: "C:\\repo2\\README.md" }, expected: "ask" },
      { label: "sibling prefix docs md blocked by */docs/*.md", toolName: "edit", input: { path: "C:\\repo2\\docs\\guide.md" }, expected: "ask" },
      { label: "UNC md blocked by *.md", toolName: "write", input: { path: "\\\\server\\share\\README.md" }, expected: "ask" },
      { label: "UNC docs md blocked by */docs/*.md", toolName: "edit", input: { path: "\\\\server\\share\\docs\\guide.md" }, expected: "ask" },
      // Explicit Windows drive & UNC absolute allow rules
      { label: "explicit drive forward-slash allow", toolName: "write", input: { path: "D:\\allowed\\ok.md" }, expected: "allow" },
      { label: "explicit drive backslash allow (case-insensitive)", toolName: "write", input: { path: "D:\\allowed-bs\\OK.MD" }, expected: "allow" },
      { label: "explicit UNC backslash allow", toolName: "write", input: { path: "\\\\server\\allowed\\ok.md" }, expected: "allow" },
      { label: "explicit UNC forward-slash allow (case-insensitive)", toolName: "write", input: { path: "\\\\server\\allowed-slash\\OK.MD" }, expected: "allow" },
      // Global '*' allow works across drives and UNC shares
      { label: "global * allows cross-drive read", toolName: "read", input: { path: "D:\\outside\\README.md" }, expected: "allow" },
      { label: "global * allows UNC read", toolName: "read", input: { path: "\\\\server\\share\\README.md" }, expected: "allow" },
      // Restrictive '*.env' deny stays effective inside root, across drives, and on UNC shares
      { label: "inside root .env denied", toolName: "write", input: { path: "config.env" }, expected: "deny" },
      { label: "cross-drive .env denied", toolName: "write", input: { path: "D:\\outside\\secret.env" }, expected: "deny" },
      { label: "cross-drive allowed dir .env still denied", toolName: "write", input: { path: "D:\\allowed\\secret.env" }, expected: "deny" },
      { label: "UNC .env denied", toolName: "write", input: { path: "\\\\server\\share\\prod.env" }, expected: "deny" },
    ];

    for (const row of matrix) {
      expect(await evaluate(row.toolName, row.input), row.label).toBe(row.expected);
    }
  });

  it("checks both path and non-jdt target for lsp_java_decompile", async () => {
    // Intent: lsp_java_decompile uses `path` only to pick the workspace while `target` can point to
    // any local .class or file:// URL, so path permissions must cover both unless target is a jdt:// URI.
    const root = await createTempWorkspace();
    const outsideAsk = await createTempWorkspace();
    const outsideDeny = await createTempWorkspace();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "Main.java"), "class Main {}\n", "utf8");
    const askClass = join(outsideAsk, "Ask.class");
    await writeFile(askClass, "bytecode", "utf8");
    const denyClass = join(outsideDeny, "Secret.class");
    await writeFile(denyClass, "bytecode", "utf8");
    const insideClass = join(root, "src", "Local.class");
    await writeFile(insideClass, "bytecode", "utf8");
    await writeProjectSettings(root, {
      permission: {
        lsp_java_decompile: {
          "*": "ask",
          "src/**": "allow",
          [`${outsideDeny}/**`]: "deny",
        },
      },
    });
    const registry = createToolRegistry();
    registerPermissionGuard(registry.pi as any);
    await registry.emit("session_start", { reason: "startup" }, { cwd: root });

    // Local .class target inside allowed src/** is allowed.
    expect(
      await registry.emit("tool_call", {
        toolName: "lsp_java_decompile",
        input: { path: "src/Main.java", target: "src/Local.class" },
      }, { cwd: root, hasUI: false }),
    ).toBeUndefined();

    // External jdt:// URI delegates to JDTLS rather than local file resolution and remains allowed.
    expect(
      await registry.emit("tool_call", {
        toolName: "lsp_java_decompile",
        input: { path: "src/Main.java", target: "jdt://contents/java.base/java.lang/String.class" },
      }, { cwd: root, hasUI: false }),
    ).toBeUndefined();

    // Outside .class target under `* -> ask` requires approval even when workspace `path` is allowed.
    for (const target of [askClass, `file://${askClass}`]) {
      expect(
        await registry.emit("tool_call", {
          toolName: "lsp_java_decompile",
          input: { path: "src/Main.java", target },
        }, { cwd: root, hasUI: false }),
        target,
      ).toMatchObject({ block: true, reason: expect.stringContaining("Permission approval is required") });
    }

    // Denied outside .class path and file:// URL are denied even when workspace `path` is allowed.
    for (const target of [denyClass, `file://${denyClass}`]) {
      expect(
        await registry.emit("tool_call", {
          toolName: "lsp_java_decompile",
          input: { path: "src/Main.java", target },
        }, { cwd: root, hasUI: false }),
        target,
      ).toMatchObject({ block: true, reason: expect.stringContaining("denied") });
    }
  });
});
