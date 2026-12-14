import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readSync, readdirSync, statSync, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { BinaryFileError, decodeTextFile, MAX_TEXT_FILE_BYTES } from "../text-codec.js";
import { createGracefulTerminator, type GracefulTerminator } from "../process-termination.js";
import { findBestJavaHome, LspDiscoveryResolver, type LspServerConfig, type LspWorkspaceDataConfig } from "./discovery.js";

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".java": "java",
  ".go": "go",
  ".py": "python",
  ".pyi": "python",
  ".c": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".h": "c",
  ".hpp": "cpp",
};

const MAX_INIT_RETRIES = 3;
const INIT_RETRY_DELAY_MS = 500;
const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1000;
const FORCE_KILL_WAIT_MS = 1000;
const NOOP = () => undefined;

function fileFingerprint({ dev, ino, size, ctimeNs, mtimeNs }: BigIntStats): string {
  return `${dev}:${ino}:${size}:${ctimeNs}:${mtimeNs}`;
}

function readBoundedFd(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const read = readSync(fd, scratch, 0, scratch.length, null);
    if (read === 0) break;
    total += read;
    if (total > maxBytes) {
      throw new Error(`file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
    }
    chunks.push(Buffer.from(scratch.subarray(0, read)));
  }
  return Buffer.concat(chunks, total);
}

function readLspTextFile(filePath: string): { text: string; fingerprint: string | undefined } {
  try {
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
    const fd = openSync(filePath, openFlags);
    try {
      // Stat the same file we read, even if the path is replaced mid-read.
      const beforeStat = fstatSync(fd, { bigint: true });
      if (!beforeStat.isFile()) throw new Error("not a regular file");
      if (beforeStat.size > BigInt(MAX_TEXT_FILE_BYTES)) {
        throw new Error(`file exceeds ${Math.round(MAX_TEXT_FILE_BYTES / (1024 * 1024))} MiB limit`);
      }
      const before = fileFingerprint(beforeStat);
      const bytes = readBoundedFd(fd, MAX_TEXT_FILE_BYTES);
      const after = fileFingerprint(fstatSync(fd, { bigint: true }));
      // A concurrent write invalidates the fingerprint so the next scan reads again.
      return { text: decodeTextFile(bytes, filePath).text, fingerprint: before === after ? after : undefined };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof BinaryFileError) throw new Error(`LSP cannot open binary file: ${filePath}`);
    throw new Error(`LSP cannot open ${filePath}: ${(error as Error).message}`);
  }
}

function quoteWinCmdToken(arg: string): string {
  if (/[\r\n]/.test(arg)) throw new Error("LSP command arguments must not contain newlines.");
  // Inside double quotes, cmd.exe treats spaces and metacharacters (& | < > ( ) ^) literally,
  // while % can still trigger env expansion. Split % out as unquoted ^% and double trailing \.
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1")
    .replace(/%/g, '"^%"');
  return `"${escaped}"`;
}

/**
 * Node >= 22.19 rejects direct `spawn()` of `.cmd`/`.bat` shims on Windows with EINVAL.
 * Route batch shims through `cmd.exe /d /s /c` with explicit verbatim quoting.
 */
export function buildLspSpawnInvocation(
  command: string[],
  platform: NodeJS.Platform = process.platform,
  comSpec: string = process.env.ComSpec || "cmd.exe",
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const [executable, ...args] = command;
  if (platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
    const cmdLine = [executable, ...args].map(quoteWinCmdToken).join(" ");
    return {
      command: comSpec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: executable, args };
}

function isJdtlsCommand(command: string[]): boolean {
  return command.some((part) => dirname(part) ? part.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(cmd|bat|exe)$/i, "") === "jdtls" : part.toLowerCase().replace(/\.(cmd|bat|exe)$/i, "") === "jdtls");
}

/**
 * Probe for `lombok.jar` in common locations. We only look in places jdtls
 * users actually tend to install it; we never add implicit search paths.
 */
function findLombokJar(): string | null {
  const candidates = [
    join(homedir(), ".local", "share", "nvim", "mason", "packages", "jdtls", "lombok.jar"),
    join(homedir(), ".local", "share", "eclipse", "lombok.jar"),
    join(homedir(), "jdtls", "lombok.jar"),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

/**
 * Estimate JVM heap for jdtls by counting .java files (capped). Heuristic only.
 * Falls back to 1g on any error.
 */
function estimateJdtlsHeapSize(root: string): string {
  const SKIP_DIRS = new Set(["node_modules", "target", "build", ".git", ".gradle", ".idea", "bin", "out"]);
  try {
    let count = 0;
    const max = 2000;
    const countWalk = (dir: string, depth: number): void => {
      if (depth > 15 || count >= max) return;
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (count >= max) return;
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) countWalk(join(dir, entry.name), depth + 1);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".java")) {
          count++;
        }
      }
    };
    countWalk(root, 0);
    if (count < 100) return "1g";
    if (count < 1000) return "2g";
    if (count < 2000) return "3g";
    return "4g";
  } catch {
    return "1g";
  }
}

export function buildJdtlsWorkspaceDataDir(root: string, config: LspWorkspaceDataConfig | undefined): string | null {
  const mode = config?.mode ?? "stable";
  if (mode === "disabled") return null;
  const hash = createHash("md5").update(root).digest("hex");
  const suffix = mode === "process" ? `${hash}-${process.pid}` : hash;
  return join(config?.baseDir ?? join(homedir(), ".cache", "jdtls-workspace"), suffix);
}

function enhanceJdtlsCommand(command: string[], root: string, workspaceData?: LspWorkspaceDataConfig): string[] {
  if (!isJdtlsCommand(command)) return command;
  const updated = [...command];
  const lombok = findLombokJar();
  if (lombok && !updated.some((arg) => arg.includes("lombok.jar"))) {
    updated.push(`--jvm-arg=-javaagent:${lombok}`);
  }
  if (!updated.includes("-data")) {
    const dataDir = buildJdtlsWorkspaceDataDir(root, workspaceData);
    if (dataDir) updated.push("-data", dataDir);
  }
  if (!updated.some((arg) => arg.startsWith("--jvm-arg=-Xmx") || arg.startsWith("-Xmx"))) {
    updated.push(`--jvm-arg=-Xmx${estimateJdtlsHeapSize(root)}`);
  }
  return updated;
}

function enhanceJdtlsEnv(command: string[], baseEnv: NodeJS.ProcessEnv | undefined): Record<string, string> {
  if (!isJdtlsCommand(command)) return {};
  const javaHome = findBestJavaHome();
  if (!javaHome) return {};
  const pathSep = process.platform === "win32" ? ";" : ":";
  return {
    JAVA_HOME: javaHome,
    PATH: `${join(javaHome, "bin")}${pathSep}${baseEnv?.PATH ?? ""}`,
  };
}

type PendingHandler = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

function abortError(): Error {
  return new Error("Operation aborted");
}

function waitForShared<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function serverConfigFingerprint(server: LspServerConfig): string {
  return createHash("sha256").update(JSON.stringify({
    command: server.command,
    extensions: server.extensions,
    rootMarkers: server.rootMarkers,
    firstMatchMarkers: server.firstMatchMarkers,
    requestTimeoutMs: server.requestTimeoutMs,
    workspaceData: server.workspaceData,
  })).digest("hex");
}

async function waitForGracefulShutdown(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function waitForProcessExit(proc: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null) return true;
  if (timeoutMs <= 0) return false;
  const eventProc = proc as ChildProcessWithoutNullStreams & {
    once?: (event: "exit" | "error", listener: () => void) => unknown;
    removeListener?: (event: "exit" | "error", listener: () => void) => unknown;
  };
  if (typeof eventProc.once !== "function") return false;

  return new Promise<boolean>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (exited: boolean) => {
      if (timer) clearTimeout(timer);
      eventProc.removeListener?.("exit", onExit);
      eventProc.removeListener?.("error", onError);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const onError = () => finish(proc.exitCode !== null);
    eventProc.once?.("exit", onExit);
    eventProc.once?.("error", onError);
    if (proc.exitCode !== null) {
      finish(true);
      return;
    }
    timer = setTimeout(() => finish(proc.exitCode !== null), timeoutMs);
  });
}

async function forceTerminateProcess(proc: ChildProcessWithoutNullStreams): Promise<void> {
  if (proc.exitCode !== null) return;
  const eventProc = proc as ChildProcessWithoutNullStreams & {
    once?: (event: "exit" | "error", listener: () => void) => unknown;
    removeListener?: (event: "exit" | "error", listener: () => void) => unknown;
  };
  if (typeof eventProc.once !== "function") {
    try { proc.kill("SIGKILL"); } catch { /* ignore */ }
    return;
  }

  await new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      eventProc.removeListener?.("exit", finish);
      eventProc.removeListener?.("error", finish);
      resolve();
    };
    eventProc.once?.("exit", finish);
    eventProc.once?.("error", finish);
    if (proc.exitCode !== null) {
      finish();
      return;
    }
    timer = setTimeout(finish, FORCE_KILL_WAIT_MS);
    try {
      proc.kill("SIGKILL");
    } catch {
      finish();
    }
  });
}

export class LspClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private terminator: GracefulTerminator | null = null;
  private transportFailure: Error | null = null;
  private buffer = Buffer.alloc(0);
  private pending = new Map<number, PendingHandler>();
  private requestId = 0;
  private openedFiles = new Set<string>();
  private fileVersions = new Map<string, number>();
  private fileFingerprints = new Map<string, string | undefined>();
  private fileContents = new Map<string, string>();
  private positionEncoding: "utf-8" | "utf-16" | "utf-32" = "utf-16";
  private serverCapabilities: Record<string, unknown> = {};
  private requestTimeoutMs: number;
  private readonly onActivity: () => void;
  private stopping = false;
  private stopPromise: Promise<void> | undefined;
  private retryDelayWake: (() => void) | null = null;

  constructor(private readonly root: string, private readonly server: LspServerConfig, options: { onActivity?: () => void } = {}) {
    this.requestTimeoutMs = server.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.onActivity = options.onActivity ?? NOOP;
  }

  async start(): Promise<void> {
    if (this.stopping) throw new Error("LSP client stopped");
    this.transportFailure = null;
    const jdtlsEnhancedCommand = isJdtlsCommand(this.server.command) ? enhanceJdtlsCommand(this.server.command, this.root, this.server.workspaceData) : this.server.command;
    const jdtlsEnv = enhanceJdtlsEnv(jdtlsEnhancedCommand, process.env);
    const invocation = buildLspSpawnInvocation(jdtlsEnhancedCommand);
    this.proc = spawn(invocation.command, invocation.args, {
      cwd: this.root,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...jdtlsEnv },
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.terminator = createGracefulTerminator(this.proc, { killTree: true });
    this.proc.on("error", (err) => {
      this.recordTransportFailure(`LSP server failed to start: ${err.message}`);
    });
    this.proc.on("exit", (code) => {
      this.recordTransportFailure(`LSP server exited (code: ${code ?? "null"})`);
    });
    this.proc.stdout.on("data", (chunk) => this.onData(chunk as Buffer));
    this.proc.stdin.on("error", (err) => this.recordTransportFailure(`LSP stdin error: ${err.message}`));
    this.proc.stdout.on("error", (err) => this.recordTransportFailure(`LSP stdout error: ${err.message}`));
    this.proc.stderr.on("data", () => undefined);
    this.proc.stderr.on("error", (err) => this.recordTransportFailure(`LSP stderr error: ${err.message}`));
    // Wait briefly for the process to either die (e.g. missing binary) or survive.
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (this.stopping || !this.proc) throw new Error("LSP client stopped");
    if (this.proc.exitCode !== null || this.proc.killed) {
      const detail = this.proc.exitCode === null ? "killed before start" : `exited with code ${this.proc.exitCode}`;
      throw new Error(`LSP server '${this.server.command.join(" ")}' ${detail} for ${this.root}.`);
    }
    const transportFailure = this.transportFailure as Error | null;
    if (transportFailure) throw new Error(transportFailure.message);
  }

  async initialize(): Promise<void> {
    const rootUri = pathToFileURL(this.root).href;
    const workspaceFolders = this.workspaceFolders();
    const initParams: Record<string, unknown> = {
      processId: process.pid,
      rootUri,
      rootPath: this.root,
      workspaceFolders,
      capabilities: {
        general: { positionEncodings: ["utf-32", "utf-16", "utf-8"] },
        textDocument: {
          hover: { contentFormat: ["markdown", "plaintext"] },
        },
        workspace: { workspaceFolders: true },
      },
    };
    if (isJdtlsCommand(this.server.command)) {
      initParams.initializationOptions = {
        extendedClientCapabilities: {
          classFileContentsSupport: true,
          generateToStringPromptSupport: true,
          hashCodeEqualsPromptSupport: true,
          advancedExtractRefactoringSupport: true,
          advancedOrganizeImportsSupport: true,
        },
      };
    }
    let result: any = null;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < MAX_INIT_RETRIES; attempt++) {
      if (this.stopping) throw new Error("LSP client stopped");
      if (this.isDeadOrStopped()) {
        lastError = this.transportFailure ?? new Error("LSP client not alive");
        break;
      }
      try {
        result = await this.send("initialize", initParams);
        lastError = null;
        break;
      } catch (error) {
        if (this.stopping) throw error;
        lastError = error as Error;
        if (this.isDeadOrStopped() || attempt + 1 >= MAX_INIT_RETRIES) break;
        await this.waitForInitRetryDelay();
        if (this.stopping) throw new Error("LSP client stopped");
        if (this.isDeadOrStopped()) break;
      }
    }
    if (lastError) throw new Error(`LSP initialize failed for ${this.server.command.join(" ")}: ${lastError.message}`);
    if (result?.capabilities?.positionEncoding) this.positionEncoding = result.capabilities.positionEncoding;
    this.serverCapabilities = (result?.capabilities ?? {}) as Record<string, unknown>;
    this.notify("initialized", {});
  }

  isJdtls(): boolean {
    return isJdtlsCommand(this.server.command);
  }

  /** Server id from the discovery config (e.g. "jdtls", "typescript-language-server"). */
  serverId(): string {
    return this.server.id;
  }

  /**
   * Check whether the LSP server advertised support for a given JSON-RPC method.
   * Used to short-circuit unsupported capabilities with a clear error message
   * instead of letting the server return a generic `-32601 Method Not Found`.
   */
  supportsMethod(method: string): boolean {
    const cap = this.serverCapabilities;
    switch (method) {
      case "workspace/symbol":
        return cap.workspaceSymbolProvider === true || typeof cap.workspaceSymbolProvider === "object";
      case "textDocument/definition":
        return cap.definitionProvider === true || typeof cap.definitionProvider === "object";
      case "java/classFileContents":
        // jdtls-specific extension; only valid when running jdtls and it advertised support.
        return this.isJdtls();
      default:
        return true;
    }
  }

  isOpen(filePath: string): boolean {
    return this.openedFiles.has(resolve(filePath));
  }

  isAlive(): boolean {
    return this.transportFailure === null && this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  syncExternalChanges(focusPath?: string): void {
    const focus = focusPath === undefined ? undefined : resolve(focusPath);
    for (const filePath of this.openedFiles) {
      try {
        // The lookup target needs fresh text even when coarse timestamps hide an edit.
        if (filePath !== focus) {
          const current = fileFingerprint(statSync(filePath, { bigint: true }));
          if (this.fileFingerprints.get(filePath) === current) continue;
        }
        const { text, fingerprint } = readLspTextFile(filePath);
        this.fileFingerprints.set(filePath, fingerprint);
        if (this.fileContents.get(filePath) !== text) this.notifyFileChange(filePath, text);
      } catch {
        this.closeFile(filePath);
      }
    }
  }

  async openFile(filePath: string): Promise<void> {
    const absPath = resolve(filePath);
    if (this.openedFiles.has(absPath)) return;
    const { text, fingerprint } = readLspTextFile(absPath);
    const languageId = EXT_TO_LANG[extname(absPath).toLowerCase()] || "plaintext";
    this.fileVersions.set(absPath, 1);
    this.fileFingerprints.set(absPath, fingerprint);
    this.fileContents.set(absPath, text);
    this.notify("textDocument/didOpen", {
      textDocument: {
        uri: pathToFileURL(absPath).href,
        languageId,
        version: 1,
        text,
      },
    });
    this.openedFiles.add(absPath);
  }

  syncFile(filePath: string): void {
    const absPath = resolve(filePath);
    if (!this.openedFiles.has(absPath)) return;
    const { text, fingerprint } = readLspTextFile(absPath);
    this.fileFingerprints.set(absPath, fingerprint);
    this.notifyFileChange(absPath, text);
  }

  private notifyFileChange(filePath: string, text: string): void {
    const version = (this.fileVersions.get(filePath) || 1) + 1;
    this.fileVersions.set(filePath, version);
    this.fileContents.set(filePath, text);
    const uri = pathToFileURL(filePath).href;
    this.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
    this.notify("textDocument/didSave", { textDocument: { uri } });
  }

  closeFile(filePath: string): void {
    const absPath = resolve(filePath);
    const uri = pathToFileURL(absPath).href;
    try {
      if (this.openedFiles.has(absPath)) {
        this.notify("textDocument/didClose", { textDocument: { uri } });
      }
    } finally {
      this.openedFiles.delete(absPath);
      this.fileVersions.delete(absPath);
      this.fileFingerprints.delete(absPath);
      this.fileContents.delete(absPath);
    }
  }

  async definition(filePath: string, line: number, character: number, signal?: AbortSignal): Promise<unknown> {
    const absPath = resolve(filePath);
    await this.openFile(absPath);
    return this.send("textDocument/definition", { textDocument: { uri: pathToFileURL(absPath).href }, position: { line: line - 1, character: this.toEncodedCharacter(absPath, line - 1, character) } }, signal);
  }

  async workspaceSymbols(query: string, signal?: AbortSignal): Promise<unknown> {
    return this.send("workspace/symbol", { query }, signal);
  }

  async classFileContents(uri: string, signal?: AbortSignal): Promise<string | null> {
    const result = await this.send("java/classFileContents", { uri }, signal);
    return typeof result === "string" ? result : null;
  }

  async decompileClass(uri: string, signal?: AbortSignal): Promise<string | null> {
    const result = await this.send("workspace/executeCommand", { command: "java.decompile", arguments: [uri] }, signal);
    return typeof result === "string" ? result : null;
  }

  stop(options: { shutdownGraceMs?: number } = {}): Promise<void> {
    if (!this.stopPromise) {
      this.stopPromise = this.stopImpl(options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
    }
    return this.stopPromise;
  }

  private async stopImpl(shutdownGraceMs: number): Promise<void> {
    const proc = this.proc;
    const terminator = this.terminator;
    const gracefulDeadline = Date.now() + Math.max(0, shutdownGraceMs);
    this.stopping = true;
    this.wakeInitRetryDelay();
    this.rejectAllPending("LSP client stopped");

    if (proc && proc.exitCode === null && !proc.killed) {
      try {
        await waitForGracefulShutdown(this.send("shutdown", null), Math.max(0, gracefulDeadline - Date.now()));
      } catch {
        // Best-effort graceful shutdown. The process is force-killed below.
      }
      try {
        this.notify("exit", {});
      } catch {
        // best-effort
      }
      await waitForProcessExit(proc, Math.max(0, gracefulDeadline - Date.now()));
    }

    if (proc && terminator) {
      terminator.forceTerminate();
      await waitForProcessExit(proc, FORCE_KILL_WAIT_MS);
      terminator.cleanup();
    } else if (proc) {
      await forceTerminateProcess(proc);
    }
    this.proc = null;
    this.terminator = null;
    this.openedFiles.clear();
    this.fileVersions.clear();
    this.fileFingerprints.clear();
    this.fileContents.clear();
    this.rejectAllPending("LSP client stopped");
  }

  private toEncodedCharacter(filePath: string, line: number, codePointOffset: number): number {
    const content = this.fileContents.get(filePath);
    if (!content || this.positionEncoding === "utf-32") return codePointOffset;
    const lineText = content.split("\n")[line] ?? "";
    const prefix = Array.from(lineText).slice(0, codePointOffset).join("");
    if (this.positionEncoding === "utf-8") return Buffer.byteLength(prefix, "utf8");
    let utf16 = 0;
    for (const char of prefix) utf16 += (char.codePointAt(0) || 0) > 0xffff ? 2 : 1;
    return utf16;
  }

  private notify(method: string, params: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private send(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.stopping && method !== "shutdown") throw new Error("LSP client stopped");
    if (this.transportFailure) throw new Error(this.transportFailure.message);
    if (!this.proc || this.proc.exitCode !== null || this.proc.killed) throw new Error("LSP client not started");
    if (signal?.aborted) throw abortError();
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        try {
          this.notify("$/cancelRequest", { id });
        } catch {
          // The caller cancellation still wins if the transport is already unavailable.
        }
        reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        try {
          this.notify("$/cancelRequest", { id });
        } catch {
          // Preserve the actionable timeout when the cancellation notification cannot be sent.
        }
        reject(new Error(`LSP request timeout (${method}) after ${this.requestTimeoutMs}ms. Server: ${this.server.id}.`));
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          this.onActivity();
          resolve(value);
        },
        reject: (error) => {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          this.onActivity();
          reject(error);
        },
        timer,
      });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
        this.onActivity();
      } catch (error) {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private workspaceFolders(): Array<{ uri: string; name: string }> {
    return [{ uri: pathToFileURL(this.root).href, name: "workspace" }];
  }

  private writeMessage(payload: unknown): void {
    if (this.transportFailure) throw new Error(this.transportFailure.message);
    if (!this.proc || this.proc.exitCode !== null || this.proc.killed) return;
    const message = JSON.stringify(payload);
    try {
      this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason = `LSP stdin error: ${message}`;
      this.recordTransportFailure(reason);
      throw new Error(reason);
    }
  }

  private isDeadOrStopped(): boolean {
    return this.stopping
      || this.transportFailure !== null
      || (this.proc !== null && (this.proc.exitCode !== null || this.proc.killed));
  }

  private wakeInitRetryDelay(): void {
    const wake = this.retryDelayWake;
    this.retryDelayWake = null;
    wake?.();
  }

  private waitForInitRetryDelay(): Promise<void> {
    if (this.isDeadOrStopped()) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.retryDelayWake === finish) this.retryDelayWake = null;
        resolve();
      };
      const timer = setTimeout(finish, INIT_RETRY_DELAY_MS);
      timer.unref?.();
      this.retryDelayWake = finish;
    });
  }

  private recordTransportFailure(reason: string): void {
    if (!this.transportFailure) this.transportFailure = new Error(reason);
    this.wakeInitRetryDelay();
    this.rejectAllPending(this.transportFailure.message);
  }

  private respondToServerRequest(id: unknown, method: string): void {
    if (method === "workspace/workspaceFolders") {
      this.writeMessage({ jsonrpc: "2.0", id, result: this.workspaceFolders() });
      return;
    }
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  private onData(chunk: Buffer): void {
    this.onActivity();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = this.buffer.subarray(0, headerEnd).toString("utf8");
      const lengthMatch = header.match(/Content-Length:\s*(\d+)/i);
      if (!lengthMatch) {
        // Discard one malformed header block so stray server stdout cannot pin the parser forever.
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(lengthMatch[1]);
      const start = headerEnd + 4;
      const end = start + length;
      if (this.buffer.length < end) return;
      const payload = this.buffer.subarray(start, end).toString("utf8");
      this.buffer = this.buffer.subarray(end);
      try {
        const message = JSON.parse(payload);
        if (typeof message.method === "string" && typeof message.id !== "undefined") {
          this.respondToServerRequest(message.id, message.method);
          continue;
        }
        if (typeof message.id !== "undefined") {
          const pending = this.pending.get(message.id);
          if (!pending) continue;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) {
            const err = new Error(message.error.message);
            if (typeof message.error.code === "number") (err as Error & { code?: number }).code = message.error.code;
            pending.reject(err);
          } else {
            pending.resolve(message.result);
          }
        }
      } catch {
        // ignore malformed server messages
      }
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [id, handler] of this.pending) {
      clearTimeout(handler.timer);
      handler.reject(new Error(reason));
      this.pending.delete(id);
    }
  }
}

interface PendingLspClient {
  client: LspClient;
  promise: Promise<LspClient>;
}

export class LspManager {
  private clients = new Map<string, LspClient>();
  private pendingClients = new Map<string, PendingLspClient>();
  // Prevent a same-workspace replacement from starting before idle eviction finishes shutdown.
  private retiringClients = new Map<string, Promise<void>>();
  private generation = 0;
  /**
   * Per-key timestamp of the last observed activity. "Activity" means:
   *   - `getClient` returned a live client for this key;
   *   - the client called its `onActivity` callback (i.e. it sent or
   *     received a JSON-RPC message, or saw server-side traffic).
   * Used to evict clients that have been idle for `idleTimeoutMs`.
   */
  private lastUsedAt = new Map<string, number>();
  /**
   * Single-shot timer for the next idle-eviction check. We deliberately do
   * not use `setInterval`: activity updates `lastUsedAt`, and the pending check
   * either evicts an idle client or re-arms itself for the updated deadline.
   * Tests using `vi.useFakeTimers()` only ever have to clear one handle. A
   * quiet manager (no LSP calls) never arms the timer, so the cost is zero.
   */
  private idleCheckTimer: NodeJS.Timeout | null = null;
  private readonly idleTimeoutMs: number;
  private readonly shutdownGraceMs: number;

  constructor(options: { idleTimeoutMs?: number; shutdownGraceMs?: number } = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  }

  /**
   * Get or create a client for `filePath` using the supplied resolver.
   *
   * The resolver is the only source of truth for which server to launch and
   * which workspace root to use. Callers should pass a resolver built from
   * the current request's `ctx.cwd` so that switching projects never reuses
   * a previous project's server table.
   */
  async getClient(filePath: string, resolver: LspDiscoveryResolver, signal?: AbortSignal): Promise<LspClient> {
    if (signal?.aborted) throw abortError();
    const server = resolver.findServerForFile(filePath);
    const root = resolver.findWorkspaceRoot(filePath, server);
    const key = `${root}::${server.id}::${serverConfigFingerprint(server)}`;
    const generation = this.generation;
    const retirement = this.retiringClients.get(key);
    if (retirement) await waitForShared(retirement, signal);
    if (signal?.aborted) throw abortError();
    this.noteActivity(key);
    let client = this.clients.get(key);
    if (!client || !client.isAlive()) {
      const pending = this.pendingClients.get(key);
      if (pending) {
        client = await waitForShared(pending.promise, signal);
      } else {
        const staleClient = client;
        const nextClient = new LspClient(root, server, {
          onActivity: () => this.noteActivity(key),
        });
        let boot!: Promise<LspClient>;
        boot = (async () => {
          if (staleClient) {
            // Drop the dead/being-replaced client from the maps BEFORE
            // we attempt the new boot, so a failed new boot does not
            // leave a stale entry that the next idle check would
            // otherwise have to clean up.
            this.clients.delete(key);
            this.lastUsedAt.delete(key);
            await staleClient.stop({ shutdownGraceMs: this.shutdownGraceMs }).catch(() => undefined);
          }
          try {
            if (generation !== this.generation) throw new Error("LSP client startup cancelled");
            await nextClient.start();
            await nextClient.initialize();
            if (generation !== this.generation) throw new Error("LSP client startup cancelled");
            this.clients.set(key, nextClient);
            return nextClient;
          } catch (error) {
            await nextClient.stop({ shutdownGraceMs: this.shutdownGraceMs }).catch(() => undefined);
            throw error;
          } finally {
            if (this.pendingClients.get(key)?.promise === boot) this.pendingClients.delete(key);
            this.noteActivity(key);
            if (this.clients.size === 0) this.clearIdleTimer();
          }
        })();
        // Prevent unhandled rejections if every waiter aborts before a shared boot fails.
        void boot.catch(() => undefined);
        this.pendingClients.set(key, { client: nextClient, promise: boot });
        client = await waitForShared(boot, signal);
      }
    }
    if (signal?.aborted) throw abortError();
    client.syncExternalChanges(filePath);
    return client;
  }

  /**
   * Mark `key` as just-used and (if no check is pending) arm the timer.
   *
   * Guards on `this.clients.has(key)` so that:
   *   - a late response from a killed client (the response wrapper calls
   *     `onActivity` after we already evicted the entry) does not leave
   *     a stale timestamp in `lastUsedAt` that would skew the next
   *     re-arm;
   *   - a `getClient` call whose boot has not yet completed cannot
   *     promote a "phantom" timestamp that would let the idle check
   *     see the key before `clients.set` is reached.
   * The boot's `finally` block is the one place that legitimately
   * records activity for a freshly-added client.
   */
  private noteActivity(key: string): void {
    if (!this.clients.has(key)) return;
    this.lastUsedAt.set(key, Date.now());
    this.scheduleIdleCheck();
  }

  private armIdleTimer(delayMs: number): void {
    this.idleCheckTimer = setTimeout(() => this.runIdleCheck(), delayMs);
    this.idleCheckTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleCheckTimer) {
      clearTimeout(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
  }

  /**
   * Arm the eviction timer if it isn't already. Activity does not replace an
   * existing timer; when that check fires, it uses the latest timestamps and
   * re-arms for the earliest remaining deadline.
   */
  private scheduleIdleCheck(): void {
    if (this.idleCheckTimer) return;
    this.armIdleTimer(this.idleTimeoutMs);
  }

  /**
   * Walk the client pool, evict anything past its deadline, and re-arm
   * the timer for whatever is still alive. Called exactly once per timer
   * fire; the timer is nulled out at the top so concurrent activity can
   * immediately schedule a fresh check.
   */
  private runIdleCheck(): void {
    this.idleCheckTimer = null;
    const now = Date.now();
    for (const [key, client] of this.clients) {
      // Don't kill a client whose boot is still in flight; the boot's
      // `finally` block will re-arm the timer once it lands.
      if (this.pendingClients.has(key)) continue;
      const lastUsed = this.lastUsedAt.get(key);
      // `lastUsedAt` may be momentarily missing for a freshly-added
      // client: `clients.set(key, nextClient)` runs *before* the
      // boot's `finally` calls `noteActivity`. Treating that as
      // "dead since time 0" would kill a client that just booted,
      // so we skip it and let the `finally` re-arm the timer.
      if (lastUsed === undefined) continue;
      if (now - lastUsed >= this.idleTimeoutMs) {
        const retirement = client.stop({ shutdownGraceMs: this.shutdownGraceMs }).catch(() => undefined);
        this.retiringClients.set(key, retirement);
        void retirement.finally(() => {
          if (this.retiringClients.get(key) === retirement) this.retiringClients.delete(key);
        });
        this.clients.delete(key);
        this.lastUsedAt.delete(key);
      }
    }
    // Re-arm based on the *remaining* clients' `lastUsedAt`. Iterating
    // `this.clients.keys()` (rather than `lastUsedAt.values()`) keeps a
    // stale timestamp from a key that was already evicted from
    // influencing the next deadline.
    if (this.clients.size > 0) {
      let earliest = Number.POSITIVE_INFINITY;
      for (const key of this.clients.keys()) {
        const t = this.lastUsedAt.get(key);
        if (t !== undefined && t < earliest) earliest = t;
      }
      if (earliest !== Number.POSITIVE_INFINITY) {
        const delay = Math.max(0, earliest + this.idleTimeoutMs - now);
        this.armIdleTimer(delay);
      }
    }
  }

  async syncFileIfOpen(filePath: string): Promise<void> {
    for (const client of this.clients.values()) {
      if (client.isAlive() && client.isOpen(filePath)) client.syncFile(filePath);
    }
  }

  async shutdownAll(): Promise<void> {
    this.generation++;
    this.clearIdleTimer();

    const clients = new Set<LspClient>([
      ...this.clients.values(),
      ...Array.from(this.pendingClients.values(), (pending) => pending.client),
    ]);
    const retirements = [...this.retiringClients.values()];
    this.clients.clear();
    this.pendingClients.clear();
    this.retiringClients.clear();
    this.lastUsedAt.clear();
    await Promise.all([
      ...Array.from(clients, (client) => client.stop({ shutdownGraceMs: this.shutdownGraceMs }).catch(() => undefined)),
      ...retirements,
    ]);
  }
}

export const lspManager = new LspManager();
