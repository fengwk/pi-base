// Intent: permission rules and command authorization attach to the shell tool, not the host executable.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

  it("matches bash executable candidates after environment assignment prefixes", async () => {
    // Intent: shell authorization recognizes an executable following environment assignments.
    const root = await createTempWorkspace();
    await writeProjectSettings(root, {
      permission: {
        shell: {
          "*": "ask",
          "npm *": "allow",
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
      { command: "NODE_ENV=test DEBUG=pi-base npm test", workdir: "." },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(prompts).toHaveLength(0);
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
});
