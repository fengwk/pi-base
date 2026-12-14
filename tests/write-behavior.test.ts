import { beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { type FileHandle, open, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { registerWriteTool } from "../src/write.js";
import { createTempWorkspace, createToolRegistry, getText, writeWorkspaceFile } from "./helpers.js";

const openHooks = vi.hoisted(() => ({
  onOpen: undefined as ((handle: FileHandle, path: string, flags: unknown) => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await Reflect.apply(actual.open, actual, args);
      openHooks.onOpen?.(handle, String(args[0]), args[1]);
      return handle;
    },
  };
});

function render(component: any): string {
  return component.render(200).join("\n");
}

describe("write behavior", () => {
  it("renders full multi-line write call previews with explicit workdir", () => {
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);
    const rendered = render(registry.getTool("write").renderCall(
      { path: "src/example.ts", workdir: "services/api", content: "alpha\nbeta\n" },
      {} as any,
      { lastComponent: undefined },
    ));

    expect(rendered).toContain("write src/example.ts in services/api");
    expect(rendered).toContain("alpha");
    expect(rendered).toContain("beta");
  });

  it("requires path and defaults workdir during execution", async () => {
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);

    const missingPath = await registry.getTool("write").execute("1", { content: "x" }, undefined, undefined, { cwd: process.cwd() });
    expect(missingPath.isError).toBe(true);
    expect(getText(missingPath)).toContain("path is required");

    const root = await createTempWorkspace();
    const created = await registry.getTool("write").execute("2", { path: "x.ts", content: "x" }, undefined, undefined, { cwd: root });
    expect(created.isError).not.toBe(true);
    expect(await readFile(join(root, "x.ts"), "utf8")).toBe("x");
  });

  it("rejects an unpaired high surrogate without rewriting the existing file", async () => {
    const root = await createTempWorkspace();
    const path = "example.txt";
    const original = Buffer.from("original\n");
    await writeFile(join(root, path), original);
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);
    const write = registry.getTool("write");
    const invalid = await write.execute("1", { path, content: "first\r\nA\uD800B" }, undefined, undefined, { cwd: root });
    expect(invalid.isError).toBe(true);
    expect(getText(invalid)).toContain("unpaired UTF-16 surrogate U+D800 on line 2");
    expect(await readFile(join(root, path))).toEqual(original);

    // Intent: valid supplementary characters and explicit U+FFFD must still be written verbatim.
    const valid = await write.execute("2", { path, content: "\u{1F600}\uFFFD" }, undefined, undefined, { cwd: root });
    expect(valid.isError).not.toBe(true);
    expect((await readFile(join(root, path))).toString("hex")).toBe("f09f9880efbfbd");
  });

  it.each([
    { label: "path", args: { path: "@@team/notes.txt" } },
    { label: "workdir", args: { workdir: "@@team", path: "notes.txt" } },
  ])("preserves a literal @ in the $label when writing", async ({ args }) => {
    const root = await createTempWorkspace();
    const target = await writeWorkspaceFile(root, "@team/notes.txt", "target\n");
    const other = await writeWorkspaceFile(root, "team/notes.txt", "leave alone\n");
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);

    const result = await registry.getTool("write").execute("1", { ...args, content: "updated\n" }, undefined, undefined, { cwd: root });

    expect(result.isError).not.toBe(true);
    expect(await readFile(target, "utf8")).toBe("updated\n");
    expect(await readFile(other, "utf8")).toBe("leave alone\n");
  });

  it("writes caller-provided line endings when overwriting an existing file", async () => {
    // Intent: whole-file write follows the supplied content while still preserving the existing
    // encoding/BOM; unlike edit, it does not silently restore the previous newline style.
    const root = await createTempWorkspace();
    await writeWorkspaceFile(root, "existing.txt", "old\r\ntext\r\n");
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);

    const result = await registry.getTool("write").execute(
      "1",
      { path: "existing.txt", content: "new\ntext\n" },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(await readFile(join(root, "existing.txt"), "utf8")).toBe("new\ntext\n");
  });

  it("rejects an existing binary file without modifying it", async () => {
    // Intent: write supports text only, so binary detection must fail before writeFile commits
    // any bytes or notifies downstream observers.
    const root = await createTempWorkspace();
    const target = join(root, "image.png");
    const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
    await writeFile(target, original);
    const writes: string[] = [];
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any, {
      onSuccessfulWrite: (absolutePath) => writes.push(absolutePath),
    });

    const result = await registry.getTool("write").execute(
      "write-binary",
      { path: "image.png", content: "replacement text" },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).toBe(true);
    expect(getText(result)).toContain("is a binary file (it contains NUL bytes)");
    expect(await readFile(target)).toEqual(original);
    expect(writes).toEqual([]);
  });

  it("calls onSuccessfulWrite hook and reports overwrites", async () => {
    const root = await createTempWorkspace();
    await writeWorkspaceFile(root, "src/existing.ts", "old\n");
    const writes: string[] = [];
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any, {
      onSuccessfulWrite: (absolutePath) => writes.push(absolutePath),
    });

    const result = await registry.getTool("write").execute(
      "1",
      { workdir: ".", path: "src/existing.ts", content: "new\ncontent\n" },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(getText(result)).toContain("Overwrote src/existing.ts successfully.");
    expect(writes[0]).toContain("src/existing.ts");
  });

  it("reports success once the file write has committed even if cancellation arrives at completion", async () => {
    // Intent: cancellation may stop work before the write starts, but observing it only after the
    // file exists must not report an error while leaving an untracked committed mutation behind.
    const root = await createTempWorkspace();
    const target = join(root, "committed.txt");
    const writes: string[] = [];
    const signal = {
      get aborted() {
        return existsSync(target);
      },
    } as AbortSignal;
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any, {
      onSuccessfulWrite: (absolutePath) => writes.push(absolutePath),
    });

    const result = await registry.getTool("write").execute(
      "write-committed",
      { path: "committed.txt", content: "committed\n" },
      signal,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(getText(result)).toContain("Created committed.txt successfully.");
    expect(await readFile(target, "utf8")).toBe("committed\n");
    expect(writes).toEqual([target]);
  });

  it("keeps a committed write successful when its observer throws", async () => {
    // Intent: post-write bookkeeping is best-effort and cannot roll back the file, so an observer
    // failure must not turn the committed mutation into a misleading tool error.
    const root = await createTempWorkspace();
    const target = join(root, "observer.txt");
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any, {
      onSuccessfulWrite: () => {
        throw new Error("observer failed");
      },
    });

    const result = await registry.getTool("write").execute(
      "write-observer",
      { path: "observer.txt", content: "written\n" },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).not.toBe(true);
    expect(getText(result)).toContain("Created observer.txt successfully.");
    expect(await readFile(target, "utf8")).toBe("written\n");
  });

  it("probes only a bounded prefix when overwriting an oversized existing text or binary file", async () => {
    // Intent: F3 — overwriting an existing file over 64 MiB must determine binary status and
    // existing declarations from a bounded prefix without loading the full file into memory.
    const root = await createTempWorkspace();
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);

    // 1. Oversized declared GBK file (sparse >2 GiB on Linux so full readFile throws ERR_FS_FILE_TOO_LARGE):
    // dropping the declaration must still be refused via bounded prefix inspection.
    const sparseOffset = process.platform === "linux" ? 2150 * 1024 * 1024 : 65 * 1024 * 1024;
    const gbkFile = join(root, "huge.py");
    const gbkHandle = await open(gbkFile, "w");
    try {
      const header = Buffer.from(`# coding: gbk\n${"a".repeat(8100)}\n`, "ascii");
      await gbkHandle.write(header, 0, header.length, 0);
      await gbkHandle.write(Buffer.from("\n"), 0, 1, sparseOffset);
    } finally {
      await gbkHandle.close();
    }
    const gbkBefore = (await stat(gbkFile)).size;

    const refused = await registry.getTool("write").execute(
      "write-huge-gbk-drop",
      { path: "huge.py", content: "plain\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(refused.isError).toBe(true);
    expect(getText(refused)).toContain("removes the GBK declaration");
    expect((await stat(gbkFile)).size).toBe(gbkBefore);

    const accepted = await registry.getTool("write").execute(
      "write-huge-gbk-keep",
      { path: "huge.py", content: "# coding: gbk\n中文\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(accepted.isError).not.toBe(true);
    expect((await stat(gbkFile)).size).toBeLessThan(100);

    // 2. Oversized binary file (sparse >2 GiB on Linux with early NUL): rejected without touching file.
    const binFile = join(root, "huge.bin");
    const binHandle = await open(binFile, "w");
    try {
      const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
      await binHandle.write(header, 0, header.length, 0);
      await binHandle.write(Buffer.from([0x01]), 0, 1, sparseOffset);
    } finally {
      await binHandle.close();
    }
    const binBefore = (await stat(binFile)).size;

    const binRefused = await registry.getTool("write").execute(
      "write-huge-bin",
      { path: "huge.bin", content: "text\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(binRefused.isError).toBe(true);
    expect(getText(binRefused)).toContain("is a binary file");
    expect((await stat(binFile)).size).toBe(binBefore);
  });

  it("refuses a write whose declared encoding pushes the declaration past the byte window", async () => {
    // Intent: F1 — 400 'ß' characters take 800 UTF-8 bytes (< 1024) but 1600 GB18030 bytes (> 1024),
    // so writing GB18030 bytes would drop the declaration on read-back; write must reject instead.
    const root = await createTempWorkspace();
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);
    const html = `<!doctype html><html><head><title>${"ß".repeat(400)}</title><meta charset="gb18030"></head><body>ok</body></html>\n`;

    const result = await registry.getTool("write").execute(
      "write-gb18030-window",
      { path: "conflict.html", content: html },
      undefined,
      undefined,
      { cwd: root },
    );

    expect(result.isError).toBe(true);
    expect(getText(result)).toContain("declaration byte window");
    expect(existsSync(join(root, "conflict.html"))).toBe(false);
  });

  it("closes the prefix FileHandle when cancellation races open()", async () => {
    // Intent: if AbortSignal aborts after fs.open succeeds and before readExistingPrefix resumes,
    // the opened FileHandle must still be closed (fd === -1) with zero descriptor leak.
    const root = await createTempWorkspace();
    const target = await writeWorkspaceFile(root, "original.txt", "original\n");
    const controller = new AbortController();
    let capturedHandle: FileHandle | undefined;
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);

    openHooks.onOpen = (handle, openedPath, flags) => {
      if (openedPath === target && flags === "r") {
        capturedHandle = handle;
        controller.abort();
      }
    };
    try {
      const result = await registry.getTool("write").execute(
        "write-abort-race-open",
        { path: "original.txt", content: "overwritten\n" },
        controller.signal,
        undefined,
        { cwd: root },
      );

      expect(result.isError).toBe(true);
      expect(getText(result)).toContain("Operation aborted");
      expect(await readFile(target, "utf8")).toBe("original\n");
      expect(capturedHandle).toBeDefined();
      expect(capturedHandle!.fd).toBe(-1);
    } finally {
      openHooks.onOpen = undefined;
      if (capturedHandle && capturedHandle.fd !== -1) {
        await capturedHandle.close().catch(() => undefined);
      }
    }
  });

  it("closes the prefix FileHandle when aborted mid-read and skips open when already aborted", async () => {
    // Intent: aborting during handle.read() must close the handle (fd === -1), and a pre-aborted
    // signal must fail before opening any descriptor.
    const root = await createTempWorkspace();
    const target = await writeWorkspaceFile(root, "mid-read.txt", "original\n");
    const registry = createToolRegistry();
    registerWriteTool(registry.pi as any);

    // 1. Pre-aborted signal must never call open().
    const preAborted = new AbortController();
    preAborted.abort();
    let openCalls = 0;
    openHooks.onOpen = (_handle, openedPath) => {
      if (openedPath === target) openCalls++;
    };
    try {
      const preResult = await registry.getTool("write").execute(
        "write-pre-aborted",
        { path: "mid-read.txt", content: "new\n" },
        preAborted.signal,
        undefined,
        { cwd: root },
      );
      expect(preResult.isError).toBe(true);
      expect(getText(preResult)).toContain("Operation aborted");
      expect(openCalls).toBe(0);
    } finally {
      openHooks.onOpen = undefined;
    }

    // 2. Abort racing handle.read() must close the handle before returning error.
    const midReadController = new AbortController();
    let capturedHandle: FileHandle | undefined;
    openHooks.onOpen = (handle, openedPath, flags) => {
      if (openedPath === target && flags === "r") {
        capturedHandle = handle;
        const originalRead = handle.read.bind(handle);
        handle.read = (async (...args: Parameters<FileHandle["read"]>) => {
          const readResult = await originalRead(...args);
          midReadController.abort();
          return readResult;
        }) as FileHandle["read"];
      }
    };
    try {
      const midResult = await registry.getTool("write").execute(
        "write-abort-mid-read",
        { path: "mid-read.txt", content: "new\n" },
        midReadController.signal,
        undefined,
        { cwd: root },
      );
      expect(midResult.isError).toBe(true);
      expect(getText(midResult)).toContain("Operation aborted");
      expect(await readFile(target, "utf8")).toBe("original\n");
      expect(capturedHandle).toBeDefined();
      expect(capturedHandle!.fd).toBe(-1);
    } finally {
      openHooks.onOpen = undefined;
      if (capturedHandle && capturedHandle.fd !== -1) {
        await capturedHandle.close().catch(() => undefined);
      }
    }
  });

  describe("formatWriteCall collapsed preview", () => {
    const path = "../src/write-core.js";
    let formatWriteCall: (args: any, theme: any, cwd?: string, options?: { collapsed?: boolean }) => string;
    let WRITE_COLLAPSED_CALL_PREVIEW_LINES: number;

    beforeAll(async () => {
      const mod = await import(path);
      formatWriteCall = mod.formatWriteCall;
      WRITE_COLLAPSED_CALL_PREVIEW_LINES = mod.WRITE_COLLAPSED_CALL_PREVIEW_LINES;
    });

    function makeTheme() {
      return {
        fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
        bold: (text: string) => `*${text}*`,
      } as any;
    }

    it("exports the collapsed preview line cap as 7 to match the streaming window's body tail", () => {
      expect(WRITE_COLLAPSED_CALL_PREVIEW_LINES).toBe(7);
    });

    it("renders the header alone when content is empty (no body, no hint)", () => {
      const rendered = formatWriteCall({ path: "a.ts", content: "" }, makeTheme(), "/tmp");
      expect(rendered).toContain("write");
      expect(rendered).toContain("a.ts");
      // No body block (header is "write a.ts" with no trailing "\n\n" then content).
      expect(rendered).not.toMatch(/a\.ts\s*\n\s*\n/);
    });

    it("renders the full body in un-collapsed mode regardless of length", () => {
      const content = Array.from({ length: 50 }, (_, i) => `line-${i + 1}`).join("\n");
      const rendered = formatWriteCall({ path: "a.ts", content }, makeTheme(), "/tmp");
      // Un-collapsed default: every line present, no "more lines" hint.
      expect(rendered).toContain("line-1");
      expect(rendered).toContain("line-50");
      expect(rendered).not.toContain("more lines");
    });

    it("collapses long content to the first 7 lines plus a count hint", () => {
      const content = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n");
      const rendered = formatWriteCall({ path: "a.ts", content }, makeTheme(), "/tmp", { collapsed: true });
      expect(rendered).toContain("line-1");
      expect(rendered).toContain("line-7");
      expect(rendered).not.toContain("line-8");
      expect(rendered).toContain("13 more lines");
      expect(rendered).toContain("20 total");
    });

    it("collapses to all lines when content fits within the cap (no hint emitted)", () => {
      const content = "alpha\nbeta\ngamma";
      const rendered = formatWriteCall({ path: "a.ts", content }, makeTheme(), "/tmp", { collapsed: true });
      expect(rendered).toContain("alpha");
      expect(rendered).toContain("beta");
      expect(rendered).toContain("gamma");
      expect(rendered).not.toContain("more lines");
    });

    it("uses the singular 'line' when exactly one line is elided", () => {
      const content = Array.from({ length: 8 }, (_, i) => `line-${i + 1}`).join("\n");
      const rendered = formatWriteCall({ path: "a.ts", content }, makeTheme(), "/tmp", { collapsed: true });
      expect(rendered).toContain("1 more line,");
      expect(rendered).not.toContain("1 more lines,");
      expect(rendered).toContain("8 total");
    });

    it("handles the 7-line boundary (cap equals content) with no elision", () => {
      const content = Array.from({ length: 7 }, (_, i) => `line-${i + 1}`).join("\n");
      const rendered = formatWriteCall({ path: "a.ts", content }, makeTheme(), "/tmp", { collapsed: true });
      expect(rendered).toContain("line-1");
      expect(rendered).toContain("line-7");
      expect(rendered).not.toContain("more lines");
    });

    it("handles the 8-line boundary (cap plus one) with the singular elision hint", () => {
      const content = Array.from({ length: 8 }, (_, i) => `line-${i + 1}`).join("\n");
      const rendered = formatWriteCall({ path: "a.ts", content }, makeTheme(), "/tmp", { collapsed: true });
      expect(rendered).toContain("line-7");
      expect(rendered).not.toContain("line-8");
      expect(rendered).toContain("1 more line,");
    });

    it("drops a trailing newline from the content so it does not inflate the line count", () => {
      const content = "alpha\nbeta\ngamma\n";
      const rendered = formatWriteCall({ path: "a.ts", content }, makeTheme(), "/tmp", { collapsed: true });
      // Trailing newline should not produce a phantom 4th line.
      expect(rendered).toContain("alpha");
      expect(rendered).toContain("beta");
      expect(rendered).toContain("gamma");
      expect(rendered).not.toContain("more lines");
    });

    it("collapses long single-line content down to the cap (preserves the 7 visible lines)", () => {
      const content = "x".repeat(500);
      const lines = content.split("\n");
      expect(lines.length).toBe(1);
      // 1 line of content, ≤ 7, so the collapsed preview is just that one line.
      const rendered = formatWriteCall({ path: "a.ts", content }, makeTheme(), "/tmp", { collapsed: true });
      expect(rendered).toContain("xxxxx");
      expect(rendered).not.toContain("more lines");
    });

    it("omits the path segment when path is missing (no crash, just the title)", () => {
      const rendered = formatWriteCall({ content: "alpha\nbeta" }, makeTheme(), "/tmp", { collapsed: true });
      expect(rendered).toContain("write");
      expect(rendered).toContain("alpha");
      expect(rendered).not.toContain("more lines");
    });
  });
});
