import iconv from "iconv-lite";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { buildJdtlsWorkspaceDataDir, buildLspSpawnInvocation, LspClient, LspManager, lspManager } from "../src/lsp/client.js";
import { LspDiscoveryResolver } from "../src/lsp/discovery.js";
import { createTempWorkspace, writeWorkspaceFile } from "./helpers.js";

function encodeMessage(payload: unknown): Buffer {
  const body = JSON.stringify(payload);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, "utf8");
}

function decodeMessage(frame: string): any {
  return JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function waitForPidFile(filePath: string, timeoutMs = 2_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return Number(await readFile(filePath, "utf8"));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`pid file was not written within ${timeoutMs}ms`);
}

describe("LspClient internals", () => {
  describe("jdtls workspace data", () => {
    it("builds the stable default workspace data directory", () => {
      // Intent: the default mode must preserve the old deterministic jdtls
      // workspace path so existing users do not lose their indexes.
      const root = "/tmp/pi-base-java-project";
      const hash = createHash("md5").update(root).digest("hex");
      expect(buildJdtlsWorkspaceDataDir(root, undefined)).toBe(join(homedir(), ".cache", "jdtls-workspace", hash));
    });

    it("builds a process-scoped workspace data directory", () => {
      // Intent: process mode must isolate concurrent Pi processes while still
      // keeping the project-derived hash for debuggability.
      const root = "/tmp/pi-base-java-project";
      const hash = createHash("md5").update(root).digest("hex");
      expect(buildJdtlsWorkspaceDataDir(root, { mode: "process", baseDir: "/tmp/jdtls-data" })).toBe(join("/tmp/jdtls-data", `${hash}-${process.pid}`));
    });

    it("can disable automatic jdtls workspace data injection", () => {
      // Intent: disabled mode lets users fully own `-data` handling in custom
      // launchers, so command enhancement must have no generated path.
      expect(buildJdtlsWorkspaceDataDir("/tmp/pi-base-java-project", { mode: "disabled" })).toBeNull();
    });
  });

  it("encodes utf16 character offsets from code point offsets", () => {
    const client = new LspClient("/tmp/demo", { id: "typescript", command: ["tsserver"], extensions: [".ts"] } as any);
    (client as any).fileContents.set("/tmp/demo/a.ts", "a😀b\n");
    (client as any).positionEncoding = "utf-16";
    expect((client as any).toEncodedCharacter("/tmp/demo/a.ts", 0, 2)).toBe(3);
  });

  it("encodes utf8 character offsets from code point offsets", () => {
    const client = new LspClient("/tmp/demo", { id: "typescript", command: ["tsserver"], extensions: [".ts"] } as any);
    (client as any).fileContents.set("/tmp/demo/a.ts", "a😀b\n");
    (client as any).positionEncoding = "utf-8";
    expect((client as any).toEncodedCharacter("/tmp/demo/a.ts", 0, 2)).toBe(Buffer.byteLength("a😀", "utf8"));
  });

  it("recovers from a malformed protocol header before the next valid message", async () => {
    // Intent: an LSP server that accidentally writes one malformed header to stdout must not pin
    // the parser on those bytes and make every later response time out.
    const client = new LspClient("/tmp/demo", { id: "typescript", command: ["tsserver"], extensions: [".ts"] } as any);
    (client as any).proc = { exitCode: null, killed: false, stdin: { write: () => true } };
    const promise = (client as any).send("workspace/symbol", { query: "demo" });

    (client as any).onData(Buffer.from("unexpected server output\r\n\r\n", "utf8"));
    (client as any).onData(encodeMessage({ jsonrpc: "2.0", id: 1, result: [{ name: "recovered" }] }));

    await expect(promise).resolves.toEqual([{ name: "recovered" }]);
    expect((client as any).buffer.length).toBe(0);
  });

  it.each([
    ["file.mts", "typescript"],
    ["file.cts", "typescript"],
    ["file.mjs", "javascript"],
    ["file.cjs", "javascript"],
    ["file.pyi", "python"],
    ["APP.TS", "typescript"],
    ["Main.JAVA", "java"],
  ])("uses the correct didOpen languageId for %s", async (fileName, languageId) => {
    const root = await createTempWorkspace();
    const filePath = await writeWorkspaceFile(root, fileName, "export const x = 1;\n");
    const client = new LspClient(root, { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
    const notifySpy = vi.spyOn(client as any, "notify");
    await client.openFile(filePath);
    expect(notifySpy).toHaveBeenCalledWith(
      "textDocument/didOpen",
      expect.objectContaining({ textDocument: expect.objectContaining({ languageId }) }),
    );
    notifySpy.mockRestore();
  });

  describe("supportsMethod", () => {
    function client(id: string, capabilities: Record<string, unknown>) {
      const c = new LspClient("/tmp/demo", { id, command: [id === "jdtls" ? "jdtls" : "mock"], extensions: [".ts"] } as any);
      (c as any).serverCapabilities = capabilities;
      return c;
    }

    it("reports workspace/symbol supported when capability is a boolean true", () => {
      expect(client("foo", { workspaceSymbolProvider: true }).supportsMethod("workspace/symbol")).toBe(true);
    });
    it("reports workspace/symbol supported when capability is options object", () => {
      expect(client("foo", { workspaceSymbolProvider: { resolveProvider: true } }).supportsMethod("workspace/symbol")).toBe(true);
    });
    it("reports workspace/symbol unsupported when capability is missing or false", () => {
      expect(client("foo", {}).supportsMethod("workspace/symbol")).toBe(false);
      expect(client("foo", { workspaceSymbolProvider: false }).supportsMethod("workspace/symbol")).toBe(false);
    });
    it("reports definition supported when capability is boolean true or options object", () => {
      expect(client("foo", { definitionProvider: true }).supportsMethod("textDocument/definition")).toBe(true);
      expect(client("foo", { definitionProvider: {} }).supportsMethod("textDocument/definition")).toBe(true);
      expect(client("foo", { definitionProvider: false }).supportsMethod("textDocument/definition")).toBe(false);
      expect(client("foo", {}).supportsMethod("textDocument/definition")).toBe(false);
    });
    it("reports java/classFileContents only for jdtls", () => {
      expect(client("jdtls", {}).supportsMethod("java/classFileContents")).toBe(true);
      expect(client("typescript", {}).supportsMethod("java/classFileContents")).toBe(false);
    });
    it("treats jdtls wrapper executables as jdtls", () => {
      const c = new LspClient("/tmp/demo", { id: "jdtls", command: ["jdtls.cmd"], extensions: [".java"] } as any);
      expect(c.isJdtls()).toBe(true);
      expect(c.supportsMethod("java/classFileContents")).toBe(true);
    });
    it("returns true for unknown methods (no pre-check)", () => {
      expect(client("foo", {}).supportsMethod("workspace/executeCommand")).toBe(true);
    });
  });

  describe("requestTimeoutMs", () => {
    it("defaults to 60000ms when not configured", () => {
      const c = new LspClient("/tmp/demo", { id: "x", command: ["x"], extensions: [".x"] } as any);
      expect((c as any).requestTimeoutMs).toBe(60000);
    });
    it("honors a configured timeout", () => {
      const c = new LspClient("/tmp/demo", { id: "x", command: ["x"], extensions: [".x"], requestTimeoutMs: 90000 } as any);
      expect((c as any).requestTimeoutMs).toBe(90000);
    });
    it("reports the method, timeout and server without configuration advice", async () => {
      vi.useFakeTimers();
      try {
        const c = new LspClient("/tmp/demo", { id: "gopls", command: ["gopls"], extensions: [".go"], requestTimeoutMs: 100 } as any);
        const writes: string[] = [];
        // Simulate a started process so `send` can run.
        (c as any).proc = { stdin: { write: (frame: string) => writes.push(frame) }, exitCode: null, killed: false };
        const promise = (c as any).send("workspace/symbol", { query: "x" });
        // Promise must not yet have settled.
        let settled = false;
        promise.catch(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(50);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(60);
        await expect(promise).rejects.toThrow(/^LSP request timeout \(workspace\/symbol\) after 100ms\. Server: gopls\.$/);
        expect(decodeMessage(writes[1]!)).toEqual({
          jsonrpc: "2.0",
          method: "$/cancelRequest",
          params: { id: 1 },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears the request timer once a response arrives", async () => {
      vi.useFakeTimers();
      try {
        const c = new LspClient("/tmp/demo", { id: "gopls", command: ["gopls"], extensions: [".go"], requestTimeoutMs: 100 } as any);
        (c as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        const promise = (c as any).send("workspace/symbol", { query: "x" });
        expect(vi.getTimerCount()).toBe(1);
        (c as any).onData(encodeMessage({ jsonrpc: "2.0", id: 1, result: [{ name: "Foo" }] }));
        await expect(promise).resolves.toEqual([{ name: "Foo" }]);
        expect(vi.getTimerCount()).toBe(0);
        // Advancing past the original timeout must not affect anything.
        await vi.advanceTimersByTimeAsync(500);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not consume a pending client request when a server request reuses its id", async () => {
      // Intent: JSON-RPC ids are scoped by sender, so a reverse request must be
      // answered independently while the same-id client request stays pending.
      const writes: string[] = [];
      const c = new LspClient("/tmp/demo", { id: "gopls", command: ["gopls"], extensions: [".go"] } as any);
      (c as any).proc = {
        stdin: { write: (frame: string) => writes.push(frame) },
        exitCode: null,
        killed: false,
      };
      const promise = (c as any).send("workspace/symbol", { query: "x" });

      (c as any).onData(encodeMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "window/showMessageRequest",
        params: { type: 3, message: "Choose", actions: [{ title: "OK" }] },
      }));

      expect((c as any).pending.has(1)).toBe(true);
      expect(decodeMessage(writes[1]!)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "Method not found: window/showMessageRequest" },
      });

      (c as any).onData(encodeMessage({ jsonrpc: "2.0", id: 1, result: [{ name: "Foo" }] }));
      await expect(promise).resolves.toEqual([{ name: "Foo" }]);
    });

    it("answers workspace/workspaceFolders server requests", () => {
      // Intent: the client advertises workspace-folder support and must return
      // the same workspace it supplied during initialization.
      const writes: string[] = [];
      const c = new LspClient("/tmp/demo", { id: "gopls", command: ["gopls"], extensions: [".go"] } as any);
      (c as any).proc = {
        stdin: { write: (frame: string) => writes.push(frame) },
        exitCode: null,
        killed: false,
      };

      (c as any).onData(encodeMessage({ jsonrpc: "2.0", id: "folders-1", method: "workspace/workspaceFolders", params: null }));

      expect(decodeMessage(writes[0]!)).toEqual({
        jsonrpc: "2.0",
        id: "folders-1",
        result: [{ uri: pathToFileURL("/tmp/demo").href, name: "workspace" }],
      });
    });

    it("rejects send promptly when the caller aborts", async () => {
      vi.useFakeTimers();
      try {
        const c = new LspClient("/tmp/demo", { id: "gopls", command: ["gopls"], extensions: [".go"], requestTimeoutMs: 1000 } as any);
        const writes: string[] = [];
        (c as any).proc = { stdin: { write: (frame: string) => writes.push(frame) }, exitCode: null, killed: false };
        const controller = new AbortController();
        const promise = (c as any).send("workspace/symbol", { query: "x" }, controller.signal);
        controller.abort();
        await expect(promise).rejects.toThrow(/Operation aborted/);
        expect(vi.getTimerCount()).toBe(0);
        expect(decodeMessage(writes[1]!)).toEqual({
          jsonrpc: "2.0",
          method: "$/cancelRequest",
          params: { id: 1 },
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("file synchronization and request helpers", () => {
    it("sends didChange/didSave for changed open files and closes missing files", async () => {
      // Intent: definition and symbol requests depend on the LSP client keeping the server
      // synchronized with local edits and deleted files.
      const root = await createTempWorkspace();
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "first\n");
      const client = new LspClient(root, { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
      const notifySpy = vi.spyOn(client as any, "notify").mockImplementation(() => undefined);
      await client.openFile(filePath);

      const uri = pathToFileURL(filePath).href;
      await writeFile(filePath, "second\n");
      client.syncFile(filePath);

      expect(notifySpy).toHaveBeenCalledWith("textDocument/didChange", {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text: "second\n" }],
      });
      expect(notifySpy).toHaveBeenCalledWith("textDocument/didSave", { textDocument: { uri } });
      expect((client as any).fileContents.get(filePath)).toBe("second\n");

      notifySpy.mockClear();
      client.syncExternalChanges();
      expect(notifySpy).not.toHaveBeenCalled();

      await unlink(filePath);
      client.syncExternalChanges();
      expect(notifySpy).toHaveBeenCalledExactlyOnceWith("textDocument/didClose", { textDocument: { uri } });
      expect(client.isOpen(filePath)).toBe(false);
      expect((client as any).fileContents.has(filePath)).toBe(false);
    });

    it.each(["rewrite", "replace"])("refreshes an external %s with identical mtime and size", async (operation) => {
      // Both cases defeat a size/mtime check; rewriting also keeps the inode.
      const root = await createTempWorkspace();
      const filePath = await writeWorkspaceFile(root, "example.ts", "first\n");
      const mtime = 1_700_000_000;
      await utimes(filePath, mtime, mtime);
      const client = new LspClient(root, { id: "mock", command: ["mock"], extensions: [".ts"] });
      const notifySpy = vi.spyOn(client as any, "notify").mockImplementation(() => undefined);
      await client.openFile(filePath);
      notifySpy.mockClear();
      const before = await stat(filePath, { bigint: true });

      const writePath = operation === "rewrite" ? filePath : join(root, "replacement.ts");
      await writeFile(writePath, "other\n");
      await utimes(writePath, mtime, mtime);
      if (operation === "replace") await rename(writePath, filePath);
      const after = await stat(filePath, { bigint: true });
      expect(after.mtimeNs).toBe(before.mtimeNs);
      expect(after.size).toBe(before.size);

      // On coarse filesystems an in-place rewrite may keep ctime too. Check that queried
      // file by content; a replaced inode should be noticed even on a background scan.
      client.syncExternalChanges(operation === "rewrite" ? filePath : undefined);
      const uri = pathToFileURL(filePath).href;
      expect(notifySpy.mock.calls).toEqual([
        ["textDocument/didChange", { textDocument: { uri, version: 2 }, contentChanges: [{ text: "other\n" }] }],
        ["textDocument/didSave", { textDocument: { uri } }],
      ]);
      expect((client as any).fileContents.get(filePath)).toBe("other\n");

      notifySpy.mockClear();
      client.syncExternalChanges();
      await utimes(filePath, mtime, mtime + 1);
      client.syncExternalChanges();
      client.syncExternalChanges();
      expect(notifySpy).not.toHaveBeenCalled();
    });

    it("decodes BOM-marked source before didOpen and didChange", async () => {
      // Intent: file tools preserve non-UTF-8 encodings; LSP synchronization
      // must send their decoded source text rather than UTF-8 replacement bytes.
      const root = await createTempWorkspace();
      const filePath = join(root, "src", "encoded.ts");
      await mkdir(join(root, "src"), { recursive: true });
      const bom = Buffer.from([0xff, 0xfe]);
      await writeFile(filePath, Buffer.concat([bom, iconv.encode("export const value = '旧';\r\n", "utf-16le")]));
      const client = new LspClient(root, { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
      const notifySpy = vi.spyOn(client as any, "notify").mockImplementation(() => undefined);

      await client.openFile(filePath);
      expect(notifySpy).toHaveBeenCalledWith("textDocument/didOpen", {
        textDocument: expect.objectContaining({ text: "export const value = '旧';\r\n" }),
      });

      notifySpy.mockClear();
      await writeFile(filePath, Buffer.concat([bom, iconv.encode("export const value = '新';\r\n", "utf-16le")]));
      client.syncFile(filePath);
      expect(notifySpy).toHaveBeenCalledWith("textDocument/didChange", {
        textDocument: expect.objectContaining({ version: 2 }),
        contentChanges: [{ text: "export const value = '新';\r\n" }],
      });
      expect((client as any).fileContents.get(filePath)).toBe("export const value = '新';\r\n");
    });

    it("replacement-decodes invalid UTF-8 before didOpen", async () => {
      // Intent: LSP synchronization uses the shared text codec, so malformed bytes
      // become U+FFFD in the document rather than rejecting the file.
      const root = await createTempWorkspace();
      const filePath = join(root, "src", "invalid.ts");
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(filePath, Buffer.concat([Buffer.from("export const value = '"), Buffer.from([0xff]), Buffer.from("';\n")]));
      const client = new LspClient(root, { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
      const notifySpy = vi.spyOn(client as any, "notify").mockImplementation(() => undefined);

      await client.openFile(filePath);

      expect(notifySpy).toHaveBeenCalledWith("textDocument/didOpen", {
        textDocument: expect.objectContaining({ text: "export const value = '\uFFFD';\n" }),
      });
    });

    it("rejects binary files without opening an LSP document", async () => {
      const root = await createTempWorkspace();
      const filePath = join(root, "binary.ts");
      await writeFile(filePath, Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));
      const client = new LspClient(root, { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
      const notifySpy = vi.spyOn(client as any, "notify").mockImplementation(() => undefined);

      await expect(client.openFile(filePath)).rejects.toThrow(`LSP cannot open binary file: ${filePath}`);
      expect(notifySpy).not.toHaveBeenCalledWith("textDocument/didOpen", expect.anything());
      expect(client.isOpen(filePath)).toBe(false);
    });

    it("closes an open file and clears all per-file client state", async () => {
      // Intent: closing a document clears its caches and sends didClose only once,
      // so externally removed files do not leave stale LSP state.
      const root = await createTempWorkspace();
      const filePath = await writeWorkspaceFile(root, "src/deleted.ts", "export const value = 1;\n");
      const client = new LspClient(root, { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
      const notifySpy = vi.spyOn(client as any, "notify").mockImplementation(() => undefined);
      await client.openFile(filePath);
      notifySpy.mockClear();

      const uri = pathToFileURL(filePath).href;
      client.closeFile(filePath);

      expect(notifySpy).toHaveBeenCalledOnce();
      expect(notifySpy).toHaveBeenCalledWith("textDocument/didClose", { textDocument: { uri } });
      expect(client.isOpen(filePath)).toBe(false);
      expect((client as any).fileVersions.has(filePath)).toBe(false);
      expect((client as any).fileFingerprints.has(filePath)).toBe(false);
      expect((client as any).fileContents.has(filePath)).toBe(false);

      client.closeFile(filePath);
      expect(notifySpy).toHaveBeenCalledOnce();
    });

    it("maps high-level helper methods to the expected JSON-RPC requests", async () => {
      // Intent: LSP tools rely on these helpers to translate user-facing
      // arguments into protocol requests, including encoded character offsets.
      const root = await createTempWorkspace();
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "a😀b\n");
      const client = new LspClient(root, { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
      (client as any).positionEncoding = "utf-16";
      vi.spyOn(client, "openFile").mockImplementation(async (path: string) => {
        (client as any).fileContents.set(path, "a😀b\n");
      });
      const sendSpy = vi.spyOn(client as any, "send")
        .mockImplementationOnce(async () => [{ uri: "definition" }])
        .mockImplementationOnce(async () => [{ name: "Symbol" }])
        .mockImplementationOnce(async () => "class bytes")
        .mockImplementationOnce(async () => ({ not: "text" }))
        .mockImplementationOnce(async () => "decompiled");

      await expect(client.definition(filePath, 1, 2)).resolves.toEqual([{ uri: "definition" }]);
      expect(sendSpy).toHaveBeenNthCalledWith(1, "textDocument/definition", {
        textDocument: { uri: pathToFileURL(filePath).href },
        position: { line: 0, character: 3 },
      }, undefined);

      await expect(client.workspaceSymbols("Example")).resolves.toEqual([{ name: "Symbol" }]);
      expect(sendSpy).toHaveBeenNthCalledWith(2, "workspace/symbol", { query: "Example" }, undefined);

      await expect(client.classFileContents("jdt://demo")).resolves.toBe("class bytes");
      await expect(client.classFileContents("jdt://demo")).resolves.toBeNull();
      await expect(client.decompileClass("jdt://demo")).resolves.toBe("decompiled");
      expect(sendSpy).toHaveBeenNthCalledWith(5, "workspace/executeCommand", {
        command: "java.decompile",
        arguments: ["jdt://demo"],
      }, undefined);
    });
  });

  describe("initialize", () => {
    it("sends standard capabilities plus jdtls extended capabilities and records server capabilities", async () => {
      // Intent: initialization is the LSP compatibility boundary; jdtls needs
      // extra client capabilities while generic servers should expose returned
      // capabilities to later tool checks.
      const client = new LspClient("/tmp/demo", { id: "jdtls", command: ["jdtls"], extensions: [".java"] } as any);
      const notifySpy = vi.spyOn(client as any, "notify").mockImplementation(() => undefined);
      const sendSpy = vi.spyOn(client as any, "send").mockImplementation(async (...args: unknown[]) => {
        const [_method, params] = args as [string, any];
        expect(params.rootUri).toBe(pathToFileURL("/tmp/demo").href);
        expect(params.capabilities.general.positionEncodings).toEqual(["utf-32", "utf-16", "utf-8"]);
        expect(params.capabilities.workspace).toEqual({ workspaceFolders: true });
        expect(params.initializationOptions.extendedClientCapabilities.classFileContentsSupport).toBe(true);
        return { capabilities: { positionEncoding: "utf-8", workspaceSymbolProvider: true } };
      });

      await client.initialize();

      expect(sendSpy).toHaveBeenCalledWith("initialize", expect.any(Object));
      expect((client as any).positionEncoding).toBe("utf-8");
      expect(client.supportsMethod("workspace/symbol")).toBe(true);
      expect(notifySpy).toHaveBeenCalledWith("initialized", {});
    });

    it("retries initialize failures and reports the final error", async () => {
      // Intent: transient startup failures are retried, but persistent failures
      // must produce an actionable error containing the server command.
      vi.useFakeTimers();
      try {
        const client = new LspClient("/tmp/demo", { id: "mock", command: ["mock-lsp"], extensions: [".x"] } as any);
        const sendSpy = vi.spyOn(client as any, "send").mockRejectedValue(new Error("booting"));
        const pending = client.initialize();
        const assertion = expect(pending).rejects.toThrow("LSP initialize failed for mock-lsp: booting");
        await vi.advanceTimersByTimeAsync(2_000);
        await assertion;
        expect(sendSpy).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops retrying initialize immediately once the client dies or is stopped", async () => {
      // Intent: retrying initialize against a dead/stopped process wastes backoff timers and masks exit failures.
      vi.useFakeTimers();
      try {
        // 1. Process dies during first initialize attempt: must not retry or arm a backoff timer.
        const deadClient = new LspClient("/tmp/demo", { id: "mock", command: ["mock-lsp"], extensions: [".x"] } as any);
        const proc = { stdin: { write: () => undefined }, exitCode: null as number | null, killed: false };
        (deadClient as any).proc = proc;
        const deadSend = vi.spyOn(deadClient as any, "send").mockImplementation(async () => {
          proc.exitCode = 1;
          (deadClient as any).recordTransportFailure("LSP server exited (code: 1)");
          throw new Error("LSP server exited (code: 1)");
        });

        await expect(deadClient.initialize()).rejects.toThrow("LSP initialize failed for mock-lsp: LSP server exited (code: 1)");
        expect(deadSend).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);

        // 2. Client is stopped while waiting in the retry backoff sleep: wakes immediately and clears timer.
        const stoppedClient = new LspClient("/tmp/demo", { id: "mock", command: ["mock-lsp"], extensions: [".x"] } as any);
        (stoppedClient as any).proc = {
          stdin: { write: () => undefined },
          exitCode: null,
          killed: false,
          kill: () => undefined,
        };
        const stopSend = vi.spyOn(stoppedClient as any, "send").mockRejectedValue(new Error("transient"));
        const initPromise = stoppedClient.initialize();
        const initAssertion = expect(initPromise).rejects.toThrow("LSP client stopped");
        await Promise.resolve();
        await Promise.resolve();
        expect(stopSend).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);

        await stoppedClient.stop({ shutdownGraceMs: 0 });
        await initAssertion;
        expect(stopSend.mock.calls.filter(([method]) => method === "initialize")).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("LspManager", () => {
    it("refreshes only the lookup target on a fingerprint collision", async () => {
      const root = await createTempWorkspace();
      const manager = new LspManager();
      const resolver = new LspDiscoveryResolver({
        servers: { mock: { command: [process.execPath], extensions: [".ts"] } },
      });
      const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
        this.proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
      });
      const initializeSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
      try {
        const target = await writeWorkspaceFile(root, "target.ts", "first\n");
        const other = await writeWorkspaceFile(root, "other.ts", "first\n");
        const client = await manager.getClient(target, resolver);
        const notifySpy = vi.spyOn(client as any, "notify");
        for (const path of [target, other]) {
          await client.openFile(path);
          await writeFile(path, "newer\n");
          // Force the cache and current stat to agree while the cached text is stale.
          // This models a coarse filesystem regardless of the host's clock precision.
          const { dev, ino, size, ctimeNs, mtimeNs } = await stat(path, { bigint: true });
          (client as any).fileFingerprints.set(path, `${dev}:${ino}:${size}:${ctimeNs}:${mtimeNs}`);
        }
        const expectedChange = (path: string) => [
          ["textDocument/didChange", {
            textDocument: { uri: pathToFileURL(path).href, version: 2 },
            contentChanges: [{ text: "newer\n" }],
          }],
          ["textDocument/didSave", { textDocument: { uri: pathToFileURL(path).href } }],
        ];

        notifySpy.mockClear();
        expect(await manager.getClient(target, resolver)).toBe(client);
        expect(notifySpy.mock.calls).toEqual(expectedChange(target));

        notifySpy.mockClear();
        await manager.getClient(target, resolver);
        expect(notifySpy).not.toHaveBeenCalled();
        await manager.getClient(other, resolver);
        expect(notifySpy.mock.calls).toEqual(expectedChange(other));

        notifySpy.mockClear();
        await unlink(target);
        await manager.getClient(target, resolver);
        expect(notifySpy).toHaveBeenCalledExactlyOnceWith("textDocument/didClose", {
          textDocument: { uri: pathToFileURL(target).href },
        });
        expect(client.isOpen(target)).toBe(false);
      } finally {
        await manager.shutdownAll();
        startSpy.mockRestore();
        initializeSpy.mockRestore();
        stopSpy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    });

    it("deduplicates concurrent client boot for the same workspace and server", async () => {
      const root = await createTempWorkspace();
      const binDir = join(root, "bin");
      const fakeServer = join(binDir, "fake-lsp");
      await mkdir(binDir, { recursive: true });
      await writeFile(fakeServer, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "export const x = 1;\n");
      const resolver = new LspDiscoveryResolver({
        servers: {
          typescript: {
            command: [fakeServer],
            extensions: [".ts"],
          },
        },
      });
      const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
        (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
      });
      const initializeSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
      try {
        const [first, second] = await Promise.all([
          lspManager.getClient(filePath, resolver),
          lspManager.getClient(filePath, resolver),
        ]);
        expect(first).toBe(second);
        expect(startSpy).toHaveBeenCalledTimes(1);
        expect(initializeSpy).toHaveBeenCalledTimes(1);
      } finally {
        await lspManager.shutdownAll();
        startSpy.mockRestore();
        initializeSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });

    it("lets a single waiter abort without interrupting shared client initialization", async () => {
      // Intent: cancelling one tool call must reject only that caller while the shared boot finishes for peers.
      const root = await createTempWorkspace();
      const binDir = join(root, "bin");
      const fakeServer = join(binDir, "fake-lsp");
      await mkdir(binDir, { recursive: true });
      await writeFile(fakeServer, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "export const x = 1;\n");
      const resolver = new LspDiscoveryResolver({
        servers: { typescript: { command: [fakeServer], extensions: [".ts"] } },
      });
      let releaseInit!: () => void;
      const initGate = new Promise<void>((resolve) => { releaseInit = resolve; });
      const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
        this.proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
      });
      const initializeSpy = vi.spyOn(LspClient.prototype, "initialize").mockImplementation(async () => {
        await initGate;
      });
      const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
      const manager = new LspManager();
      try {
        const firstController = new AbortController();
        const secondController = new AbortController();
        const firstWaiter = manager.getClient(filePath, resolver, firstController.signal);
        const secondWaiter = manager.getClient(filePath, resolver, secondController.signal);

        firstController.abort();
        await expect(firstWaiter).rejects.toThrow("Operation aborted");
        expect(stopSpy).not.toHaveBeenCalled();

        releaseInit();
        const client = await secondWaiter;
        expect(client.isAlive()).toBe(true);
        expect(startSpy).toHaveBeenCalledTimes(1);
        expect(initializeSpy).toHaveBeenCalledTimes(1);
        expect(stopSpy).not.toHaveBeenCalled();
      } finally {
        releaseInit();
        await manager.shutdownAll();
        startSpy.mockRestore();
        initializeSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });

    it("does not reuse a client when the same root and server id resolve to different configurations", async () => {
      // Intent: nested pi-base configs may reuse an id while changing the command or timeout;
      // the manager key must include the effective server config rather than only root + id.
      const root = await createTempWorkspace();
      const binDir = join(root, "bin");
      const serverA = join(binDir, "fake-lsp-a");
      const serverB = join(binDir, "fake-lsp-b");
      await mkdir(binDir, { recursive: true });
      await writeFile(serverA, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      await writeFile(serverB, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "export const x = 1;\n");
      const resolverA = new LspDiscoveryResolver({
        servers: { typescript: { command: [serverA], extensions: [".ts"], requestTimeoutMs: 1000 } },
      });
      const resolverB = new LspDiscoveryResolver({
        servers: { typescript: { command: [serverB], extensions: [".ts"], requestTimeoutMs: 2000 } },
      });
      const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
        (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
      });
      const initializeSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
      const manager = new LspManager();
      try {
        const first = await manager.getClient(filePath, resolverA);
        const second = await manager.getClient(filePath, resolverB);

        expect(second).not.toBe(first);
        expect((first as any).server.command).toEqual([serverA]);
        expect((second as any).server.command).toEqual([serverB]);
        expect(startSpy).toHaveBeenCalledTimes(2);
        expect(initializeSpy).toHaveBeenCalledTimes(2);
      } finally {
        await manager.shutdownAll();
        startSpy.mockRestore();
        initializeSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });
  });

  describe("transport failures and shutdown", () => {
    it.skipIf(process.platform === "win32")("rejects requests instead of crashing when the server closes stdin", async () => {
      // Intent: a broken LSP input pipe must become a normal client failure;
      // the stdin stream's error event must never escape as an uncaught EPIPE.
      const root = await createTempWorkspace();
      const client = new LspClient(root, {
        id: "closed-stdin",
        command: [process.execPath, "-e", "require('node:fs').closeSync(0); setInterval(() => {}, 1000)"],
        extensions: [".ts"],
        requestTimeoutMs: 10_000,
      } as any);

      await client.start();
      try {
        await expect(client.workspaceSymbols("demo")).rejects.toThrow(/LSP stdin error: write EPIPE/);
        expect(client.isAlive()).toBe(false);
      } finally {
        await client.stop({ shutdownGraceMs: 0 });
      }
    }, 15_000);

    it.skipIf(process.platform === "win32")("force-stops descendants of an unresponsive LSP wrapper", async () => {
      // Intent: reload/idle shutdown is complete only after the wrapper's
      // process group is gone; a detached language-server child must not survive.
      const root = await createTempWorkspace();
      const wrapperPath = join(root, "lsp-wrapper.cjs");
      const pidPath = join(root, "lsp-descendant.pid");
      const survivorMarker = join(root, "lsp-descendant-survived.txt");
      const descendantScript = [
        "const fs = require('node:fs');",
        `setTimeout(() => fs.writeFileSync(${JSON.stringify(survivorMarker)}, 'alive'), 300);`,
        "setInterval(() => {}, 1000);",
      ].join(" ");
      await writeFile(wrapperPath, [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        `const child = spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(descendantScript)}], { stdio: 'ignore' });`,
        `fs.writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"), "utf8");
      const client = new LspClient(root, {
        id: "wrapper",
        command: [process.execPath, wrapperPath],
        extensions: [".ts"],
      } as any);
      let descendantPid: number | undefined;

      try {
        await client.start();
        descendantPid = await waitForPidFile(pidPath);
        expect(isProcessAlive(descendantPid)).toBe(true);

        await client.stop({ shutdownGraceMs: 25 });
        await new Promise((resolve) => setTimeout(resolve, 400));

        await expect(readFile(survivorMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await client.stop({ shutdownGraceMs: 0 });
        if (descendantPid !== undefined && isProcessAlive(descendantPid)) {
          process.kill(descendantPid, "SIGKILL");
        }
      }
    }, 5_000);

    it("allows a responsive server to exit naturally within the shutdown grace period", async () => {
      // Intent: after a successful shutdown response, the LSP `exit` notification must get the
      // remaining grace budget before SIGKILL so servers can flush and release workspace locks.
      const client = new LspClient("/tmp/demo", { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
      const proc = new EventEmitter() as EventEmitter & {
        stdin: { write: (wire: string) => void };
        exitCode: number | null;
        killed: boolean;
        kill: ReturnType<typeof vi.fn>;
      };
      proc.exitCode = null;
      proc.killed = false;
      proc.kill = vi.fn();
      proc.stdin = {
        write: (wire: string) => {
          const payload = JSON.parse(wire.slice(wire.indexOf("\r\n\r\n") + 4));
          if (payload.method === "shutdown") {
            setTimeout(() => {
              (client as any).onData(encodeMessage({ jsonrpc: "2.0", id: payload.id, result: null }));
            }, 0);
          } else if (payload.method === "exit") {
            setTimeout(() => {
              proc.exitCode = 0;
              proc.emit("exit", 0);
            }, 10);
          }
        },
      };
      (client as any).proc = proc;

      await client.stop({ shutdownGraceMs: 100 });

      expect(proc.kill).not.toHaveBeenCalled();
    });

    it("force-kills an unresponsive client after the bounded shutdown grace period", async () => {
      // Intent: reload must not inherit the server's normal request timeout when shutdown is ignored.
      vi.useFakeTimers();
      try {
        const kill = vi.fn();
        const client = new LspClient("/tmp/demo", { id: "mock", command: ["mock"], extensions: [".ts"] } as any);
        (client as any).proc = {
          stdin: { write: () => undefined },
          exitCode: null,
          killed: false,
          kill,
        };

        const stopping = client.stop({ shutdownGraceMs: 100 });
        await vi.advanceTimersByTimeAsync(100);
        await stopping;

        expect(kill).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

  });


  describe("resolver isolation", () => {
    it("does not leak server config from one resolver to another", () => {
      const projectA = new LspDiscoveryResolver({
        servers: { jdtls: { command: ["jdtls"], extensions: [".java"] } },
      });
      const projectB = new LspDiscoveryResolver({});
      expect(projectA.supportsLsp("/tmp/A.java").supported).toBe(true);
      expect(projectB.supportsLsp("/tmp/A.java").supported).toBe(false);
      expect(() => projectB.findServerForFile("/tmp/A.java")).toThrowError(/No LSP server configured/);
    });

    it("does not treat resolver instances as shared global config", () => {
      const projectA = new LspDiscoveryResolver({ servers: { ts: { command: ["ts-lsp"], extensions: [".ts"] } } });
      const projectB = new LspDiscoveryResolver({});
      expect(projectA.getConfig().servers?.ts?.command).toEqual(["ts-lsp"]);
      expect(projectB.getConfig().servers).toBeUndefined();
    });

    it("uses the resolver passed to getClient, not a shared global config", async () => {
      const root = await createTempWorkspace();
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "export const x = 1;\n");
      // resolverA: declares a server for .ts but the binary is not installed.
      const resolverA = new LspDiscoveryResolver({
        servers: { ts: { command: ["definitely-missing-binary-a"], extensions: [".ts"] } },
      });
      // resolverB: no servers at all.
      const resolverB = new LspDiscoveryResolver({});
      const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
        (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
      });
      const initializeSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
      try {
        // resolverA rejects because the binary is not installed.
        await expect(lspManager.getClient(filePath, resolverA)).rejects.toThrow(`LSP server 'ts' is unavailable for ${filePath}. Command 'definitely-missing-binary-a'`);
        // resolverB rejects because no servers are configured.
        await expect(lspManager.getClient(filePath, resolverB)).rejects.toThrow(/No LSP server configured/);
        // Neither call should have started a client.
        expect(startSpy).not.toHaveBeenCalled();
        expect(initializeSpy).not.toHaveBeenCalled();
      } finally {
        await lspManager.shutdownAll();
        startSpy.mockRestore();
        initializeSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });
  });

  describe("manager shutdown", () => {
    it("stops a booting client without waiting for its initialization to settle", async () => {
      // Intent: reload must terminate an in-flight boot and prevent it from repopulating the client cache later.
      const root = await createTempWorkspace();
      const binDir = join(root, "bin");
      await mkdir(binDir, { recursive: true });
      const executable = join(binDir, "fake-lsp");
      await writeFile(executable, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
      const resolver = new LspDiscoveryResolver({
        servers: { typescript: { command: [executable], extensions: [".ts"] } },
      });
      let releaseStart!: () => void;
      const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
      const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
        await startGate;
        (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
      });
      const initializeSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
      const manager = new LspManager({ shutdownGraceMs: 10 });
      const boot = manager.getClient(filePath, resolver);

      try {
        await Promise.resolve();
        await manager.shutdownAll();
        expect(stopSpy).toHaveBeenCalledTimes(1);

        releaseStart();
        await expect(boot).rejects.toThrow("LSP client startup cancelled");
        expect((manager as any).clients.size).toBe(0);
      } finally {
        releaseStart();
        await manager.shutdownAll();
        startSpy.mockRestore();
        initializeSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });
  });

  describe("idle eviction", () => {
    it("stops a client that has been idle past the timeout", async () => {
      vi.useFakeTimers();
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 1000, shutdownGraceMs: 25 });
        try {
          await manager.getClient(filePath, resolver);
          expect(stopSpy).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1500);
          expect(stopSpy).toHaveBeenCalledTimes(1);
          expect(stopSpy).toHaveBeenCalledWith({ shutdownGraceMs: 25 });
        } finally {
          await manager.shutdownAll();
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("waits for idle retirement before starting a same-workspace replacement", async () => {
      // Intent: graceful shutdown must finish before a replacement can reuse a workspace such as jdtls -data.
      vi.useFakeTimers();
      let releaseStop!: () => void;
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
        const stopSpy = vi.spyOn(LspClient.prototype, "stop")
          .mockImplementationOnce(() => stopGate)
          .mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 1000 });
        try {
          await manager.getClient(filePath, resolver);
          await vi.advanceTimersByTimeAsync(1500);
          expect(stopSpy).toHaveBeenCalledTimes(1);

          const replacement = manager.getClient(filePath, resolver);
          await Promise.resolve();
          expect(startSpy).toHaveBeenCalledTimes(1);

          releaseStop();
          await replacement;
          expect(startSpy).toHaveBeenCalledTimes(2);
        } finally {
          releaseStop?.();
          await manager.shutdownAll();
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not stop a client that received activity within the timeout window", async () => {
      vi.useFakeTimers();
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 1000 });
        try {
          const client = await manager.getClient(filePath, resolver);
          // Trigger activity: send a request at t=0
          const sendPromise = (client as any).send("workspace/symbol", { query: "x" });
          // Advance 800ms (still within the original idle window)
          await vi.advanceTimersByTimeAsync(800);
          // Reply to the send at t=800; the response wrapper updates lastUsedAt
          (client as any).onData(encodeMessage({ jsonrpc: "2.0", id: 1, result: [] }));
          await sendPromise;
          // Advance another 800ms (now t=1600, but lastUsedAt = 800; diff = 800 < 1000)
          await vi.advanceTimersByTimeAsync(800);
          expect(stopSpy).not.toHaveBeenCalled();
          // Advance past the new deadline (t=800 + 1000 = 1800, currently at 1600; advance 300 more)
          await vi.advanceTimersByTimeAsync(300);
          expect(stopSpy).toHaveBeenCalledTimes(1);
        } finally {
          await manager.shutdownAll();
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not stop a client whose boot is still in flight when the check fires", async () => {
      vi.useFakeTimers();
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        // Make `start` block on a manually-controlled promise so the boot
        // is in flight when the timer fires.
        let resolveStart!: () => void;
        const startGate = new Promise<void>((r) => { resolveStart = r; });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          await startGate;
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 500 });
        try {
          const bootPromise = manager.getClient(filePath, resolver);
          // Yield once so the boot is in flight inside `start`.
          await Promise.resolve();
          // Advance well past the timeout: the boot is still pending.
          await vi.advanceTimersByTimeAsync(2000);
          expect(stopSpy).not.toHaveBeenCalled();
          // Release the boot.
          resolveStart();
          await bootPromise;
          // After the boot, the manager re-arms; advancing past the new
          // deadline should evict the now-live client.
          await vi.advanceTimersByTimeAsync(1000);
          expect(stopSpy).toHaveBeenCalledTimes(1);
        } finally {
          await manager.shutdownAll();
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("uses the boot's `finally`-recorded activity as the deadline (not the getClient start time)", async () => {
      // A new boot's `clients.set` runs before its `finally` records
      // activity. The check must NOT treat that moment as "dead since
      // the original getClient" — it must wait for activity recorded
      // by the boot's `finally` (or any subsequent call) before
      // deciding to evict.
      vi.useFakeTimers();
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 1000 });
        try {
          // Simulate: a previous getClient was made, ran for a while,
          // and eventually the boot completed. The "current time" is
          // far past the original getClient start. We verify the
          // client's deadline is measured from the boot's `finally`
          // (which is the moment activity was actually recorded),
          // not from any earlier time.
          await manager.getClient(filePath, resolver);
          // The boot's `finally` recorded activity NOW. Advance
          // less than the idle timeout: client must still be alive.
          await vi.advanceTimersByTimeAsync(500);
          expect(stopSpy).not.toHaveBeenCalled();
          // Advance past the idle timeout: NOW the client is evicted.
          await vi.advanceTimersByTimeAsync(600);
          expect(stopSpy).toHaveBeenCalledTimes(1);
        } finally {
          await manager.shutdownAll();
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not arm the timer when no LSP calls are made", async () => {
      vi.useFakeTimers();
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 1000 });
        try {
          await manager.getClient(filePath, resolver);
          // One timer is armed after getClient.
          expect(vi.getTimerCount()).toBe(1);
          // Run the check: it should evict the client and NOT re-arm.
          await vi.advanceTimersByTimeAsync(1500);
          expect(stopSpy).toHaveBeenCalledTimes(1);
          expect(vi.getTimerCount()).toBe(0);
          // Further advances don't fire any more timers.
          await vi.advanceTimersByTimeAsync(10_000);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          await manager.shutdownAll();
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("only evicts clients that are past their deadline when multiple clients exist", async () => {
      vi.useFakeTimers();
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        // Two roots → two distinct client keys
        const rootA = await createTempWorkspace();
        const rootB = await createTempWorkspace();
        const fileA = await writeWorkspaceFile(rootA, "src/a.ts", "a\n");
        const fileB = await writeWorkspaceFile(rootB, "src/b.ts", "b\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 1000 });
        try {
          const clientA = await manager.getClient(fileA, resolver);
          await manager.getClient(fileB, resolver);
          // Touch clientA at t=900 to keep it alive.
          await vi.advanceTimersByTimeAsync(900);
          const sendA = (clientA as any).send("workspace/symbol", { query: "a" });
          (clientA as any).onData(encodeMessage({ jsonrpc: "2.0", id: 1, result: [] }));
          await sendA;
          // Advance to t=1100. B's lastUsedAt=0 (diff=1100 ≥ 1000, kill).
          // A's lastUsedAt=900 (diff=200 < 1000, keep).
          await vi.advanceTimersByTimeAsync(200);
          expect(stopSpy).toHaveBeenCalledTimes(1);
          // Now advance past A's deadline (900 + 1000 = 1900, currently at 1100; advance 900 more).
          await vi.advanceTimersByTimeAsync(900);
          expect(stopSpy).toHaveBeenCalledTimes(2);
        } finally {
          await manager.shutdownAll();
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears the idle timer on shutdownAll", async () => {
      vi.useFakeTimers();
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 1000 });
        try {
          await manager.getClient(filePath, resolver);
          expect(vi.getTimerCount()).toBe(1);
          await manager.shutdownAll();
          expect(vi.getTimerCount()).toBe(0);
          // Advancing time after shutdown must not fire any timer.
          await vi.advanceTimersByTimeAsync(10_000);
          expect(stopSpy).toHaveBeenCalledTimes(1); // shutdownAll itself stopped the client
        } finally {
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("removes the dead client from the pool when a replacement boot fails", async () => {
      const root = await createTempWorkspace();
      const binDir = join(root, "bin");
      await mkdir(binDir, { recursive: true });
      await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
      const resolver = new LspDiscoveryResolver({
        servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
      });
      // First boot: success. Second boot: failure. Third+ boot: success.
      const startSpy = vi.spyOn(LspClient.prototype, "start")
        .mockImplementationOnce(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        })
        .mockImplementationOnce(async function (this: any) {
          throw new Error("simulated boot failure");
        })
        .mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
      const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
      const manager = new LspManager({ idleTimeoutMs: 5000 });
      try {
        // 1) First getClient: success, client lives in the pool.
        const first = await manager.getClient(filePath, resolver);
        expect(startSpy).toHaveBeenCalledTimes(1);
        // 2) Force the first client to look dead.
        (first as any).proc = { stdin: { write: () => undefined }, exitCode: 1, killed: true };
        // 3) Second getClient: triggers boot, boot fails. The boot
        //    stops the stale client and the new (failed) client.
        await expect(manager.getClient(filePath, resolver)).rejects.toThrow(/simulated/);
        expect(startSpy).toHaveBeenCalledTimes(2);
        // Both the dead client and the new failed client were stopped.
        expect(stopSpy).toHaveBeenCalledTimes(2);
        // 4) Third getClient: should boot fresh, not reuse the dead first.
        const third = await manager.getClient(filePath, resolver);
        expect(startSpy).toHaveBeenCalledTimes(3);
        expect(third).not.toBe(first);
        // shutdownAll stops only the surviving (third) client, not the
        // already-stopped dead/failed pair.
        await manager.shutdownAll();
        expect(stopSpy).toHaveBeenCalledTimes(3);
      } finally {
        startSpy.mockRestore();
        initSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });

    it("ignores a late onData from a killed client (no new idle timer armed)", async () => {
      vi.useFakeTimers();
      try {
        const root = await createTempWorkspace();
        const binDir = join(root, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(join(binDir, "fake-lsp"), "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
        const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
        const resolver = new LspDiscoveryResolver({
          servers: { typescript: { command: [join(binDir, "fake-lsp")], extensions: [".ts"] } },
        });
        const startSpy = vi.spyOn(LspClient.prototype, "start").mockImplementation(async function (this: any) {
          (this as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        });
        const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
        const manager = new LspManager({ idleTimeoutMs: 1000 });
        try {
          const client = await manager.getClient(filePath, resolver);
          // We never call `client.send`: the only timer armed is the
          // idle timer the manager scheduled.
          expect(vi.getTimerCount()).toBe(1);
          // Advance past the idle deadline: the check fires, the
          // client is killed, the idle timer is cleared.
          await vi.advanceTimersByTimeAsync(1500);
          expect(stopSpy).toHaveBeenCalledTimes(1);
          expect(vi.getTimerCount()).toBe(0);
          // Late traffic from the killed client arrives. `onData` calls
          // `onActivity` -> `noteActivity`; without the
          // `clients.has(key)` guard this would arm a fresh idle timer
          // for an already-evicted key. With the guard, the manager
          // stays quiet.
          (client as any).onData(encodeMessage({ jsonrpc: "2.0", method: "window/logMessage", params: { type: 3, message: "late" } }));
          expect(vi.getTimerCount()).toBe(0);
          // Further advances must not fire anything either.
          await vi.advanceTimersByTimeAsync(10_000);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          await manager.shutdownAll();
          startSpy.mockRestore();
          initSpy.mockRestore();
          stopSpy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("unrefs the idle eviction timer and clears it when the last client fails to replace", async () => {
      // Intent: the idle eviction timer must never keep Node alive on exit and must be released
      // once no live clients remain in the pool.
      const root = await createTempWorkspace();
      const binDir = join(root, "bin");
      await mkdir(binDir, { recursive: true });
      const executable = join(binDir, "fake-lsp");
      await writeFile(executable, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      const filePath = await writeWorkspaceFile(root, "src/example.ts", "x\n");
      const resolver = new LspDiscoveryResolver({
        servers: { typescript: { command: [executable], extensions: [".ts"] } },
      });
      const startSpy = vi.spyOn(LspClient.prototype, "start")
        .mockImplementationOnce(async function (this: any) {
          this.proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
        })
        .mockRejectedValueOnce(new Error("replacement boot failed"));
      const initSpy = vi.spyOn(LspClient.prototype, "initialize").mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(LspClient.prototype, "stop").mockResolvedValue(undefined);
      const manager = new LspManager({ idleTimeoutMs: 60_000 });
      try {
        const client = await manager.getClient(filePath, resolver);
        const timer = (manager as any).idleCheckTimer as NodeJS.Timeout | null;
        expect(timer).not.toBeNull();
        expect(timer!.hasRef()).toBe(false);

        (client as any).proc = { stdin: { write: () => undefined }, exitCode: 1, killed: true };
        await expect(manager.getClient(filePath, resolver)).rejects.toThrow("replacement boot failed");
        expect((manager as any).idleCheckTimer).toBeNull();
      } finally {
        await manager.shutdownAll();
        startSpy.mockRestore();
        initSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });

    it("routes Windows .cmd/.bat LSP shims through cmd.exe while keeping native binaries direct", () => {
      // Intent: Node >= 22.19 fails with EINVAL when spawning .cmd/.bat directly on Windows.
      const cmdShim = buildLspSpawnInvocation(
        ["C:\\Users\\Alice Smith\\AppData\\npm\\typescript-language-server.cmd", "--stdio", "100%PATH%"],
        "win32",
        "C:\\Windows\\System32\\cmd.exe",
      );
      expect(cmdShim).toEqual({
        command: "C:\\Windows\\System32\\cmd.exe",
        args: [
          "/d",
          "/s",
          "/c",
          '""C:\\Users\\Alice Smith\\AppData\\npm\\typescript-language-server.cmd" "--stdio" "100"^%"PATH"^%"""',
        ],
        windowsVerbatimArguments: true,
      });

      const winExe = buildLspSpawnInvocation(["C:\\tools\\gopls.exe", "-remote=auto"], "win32");
      expect(winExe).toEqual({ command: "C:\\tools\\gopls.exe", args: ["-remote=auto"] });

      const posixBin = buildLspSpawnInvocation(["/usr/local/bin/jdtls.cmd", "--stdio"], "linux");
      expect(posixBin).toEqual({ command: "/usr/local/bin/jdtls.cmd", args: ["--stdio"] });
    });

    it("rejects non-regular files when opening an LSP document", async () => {
      // Intent: readLspTextFile must fail fast on directories/special files instead of blocking or misreading.
      const root = await createTempWorkspace();
      const dirAsFile = join(root, "fake.ts");
      await mkdir(dirAsFile, { recursive: true });
      const client = new LspClient(root, { id: "typescript", command: ["fake-lsp"], extensions: [".ts"] } as any);
      (client as any).proc = { stdin: { write: () => undefined }, exitCode: null, killed: false };
      await expect(client.openFile(dirAsFile)).rejects.toThrow("not a regular file");
    });
  });
});
