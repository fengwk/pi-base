/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2025 Mario Zechner
 * Portions modified by pi-base contributors in 2026.
 * See LICENSES/pi-coding-agent-MIT.txt.
 */

/**
 * Internal copies of selected helpers from `@earendil-works/pi-coding-agent`.
 *
 * These are vendored here to keep `pi-base` self-contained at runtime. The
 * upstream package places its tools (fd/rg) and child-process bookkeeping in
 * files that are not exposed via the package's `exports` field, and the
 * `pi` package manager installs git extensions with `npm install --omit=dev`,
 * so we cannot reliably reach the upstream sources from inside the extension.
 *
 * Only public-API or behaviorally trivial helpers are duplicated. Anything
 * that ships as a stable export of `@earendil-works/pi-coding-agent` should
 * continue to be imported from there.
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { Socket } from "node:net";
import { delimiter, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// =============================================================================
// Process / child bookkeeping
// =============================================================================

/**
 * Wait for a child process to terminate without hanging on inherited stdio handles.
 *
 * A short-lived child can `exit` while a detached descendant keeps its stdout/stderr
 * pipe open. We must not resolve and destroy the streams on a fixed deadline measured
 * from `exit`, or output still being written past that deadline is silently lost
 * (earendil-works/pi#5303). Instead, after `exit` we wait for the pipes to fall idle:
 * the grace timer is re-armed on every chunk, so an actively writing descendant keeps
 * us reading, while a quiet inherited handle (e.g. a Windows daemonized descendant
 * that never lets `close` fire) still releases us after the grace elapses.
 * Cancellation stops extending that window so inherited output cannot delay
 * an abort or timeout indefinitely. Foreground shell calls opt into a hard
 * post-exit cap and leave inherited pipes draining without keeping Node alive.
 */
export function waitForChildProcess(
  child: import("node:child_process").ChildProcess,
  signal?: AbortSignal,
  maxPostExitWaitMs?: number,
): Promise<number | null> {
  const EXIT_STDIO_GRACE_MS = 100;
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let postExitCap: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    const cleanup = () => {
      if (postExitTimer) {
        clearTimeout(postExitTimer);
        postExitTimer = undefined;
      }
      clearTimeout(postExitCap);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    };
    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      for (const stream of [child.stdout, child.stderr]) {
        if (maxPostExitWaitMs !== undefined && !signal?.aborted && !stream?.readableEnded) {
          // Do not send SIGPIPE to a descendant still using the inherited pipe.
          if (stream instanceof Socket) stream.unref();
          stream?.resume();
        } else {
          stream?.destroy();
        }
      }
      resolve(code);
    };
    const maybeFinalizeAfterExit = () => {
      if (!exited || settled) return;
      if (stdoutEnded && stderrEnded) finalize(exitCode);
    };
    const armIdleTimer = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
    };
    const onData = () => {
      // Output is still arriving after exit; defer finalizing so we don't
      // destroy the stream mid-write and truncate the tail.
      if (exited && !settled && !signal?.aborted) armIdleTimer();
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      maybeFinalizeAfterExit();
      if (!settled) {
        armIdleTimer();
        if (maxPostExitWaitMs !== undefined) postExitCap = setTimeout(() => finalize(exitCode), maxPostExitWaitMs);
      }
    };
    const onClose = (code: number | null) => {
      finalize(code);
    };

    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}

// =============================================================================
// Shell environment
// =============================================================================

function getBinDir(): string {
  return join(getAgentDir(), "bin");
}

/**
 * Return a copy of `process.env` with the binary directory (`~/.pi/agent/bin`)
 * prepended to `PATH` so spawned shells can find downloaded `fd` / `rg`.
 */
export function getShellEnv(): NodeJS.ProcessEnv {
  const binDir = getBinDir();
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const hasBinDir = pathEntries.includes(binDir);
  const updatedPath = hasBinDir
    ? currentPath
    : [binDir, currentPath].filter(Boolean).join(delimiter);
  return {
    ...process.env,
    [pathKey]: updatedPath,
  };
}

// =============================================================================
// Tool manager (fd / rg)
// =============================================================================

type SupportedTool = "fd" | "rg";

interface ToolConfig {
  name: string;
  repo: string;
  binaryName: string;
  systemBinaryNames: string[];
  tagPrefix: string;
  getAssetName: (version: string, plat: NodeJS.Platform, architecture: string) => string | null;
}

function rustTargetArchitecture(architecture: string): "aarch64" | "x86_64" | null {
  if (architecture === "arm64") return "aarch64";
  if (architecture === "x64") return "x86_64";
  return null;
}

const TOOLS: Record<SupportedTool, ToolConfig> = {
  fd: {
    name: "fd",
    repo: "sharkdp/fd",
    binaryName: "fd",
    systemBinaryNames: ["fd", "fdfind"],
    tagPrefix: "v",
    getAssetName: (version, plat, architecture) => {
      const archStr = rustTargetArchitecture(architecture);
      if (!archStr) return null;
      if (plat === "darwin") {
        return `fd-v${version}-${archStr}-apple-darwin.tar.gz`;
      }
      if (plat === "linux") {
        return `fd-v${version}-${archStr}-unknown-linux-musl.tar.gz`;
      }
      if (plat === "win32") {
        return `fd-v${version}-${archStr}-pc-windows-msvc.zip`;
      }
      return null;
    },
  },
  rg: {
    name: "ripgrep",
    repo: "BurntSushi/ripgrep",
    binaryName: "rg",
    systemBinaryNames: ["rg"],
    tagPrefix: "",
    getAssetName: (version, plat, architecture) => {
      const archStr = rustTargetArchitecture(architecture);
      if (!archStr) return null;
      if (plat === "darwin") {
        return `ripgrep-${version}-${archStr}-apple-darwin.tar.gz`;
      }
      if (plat === "linux") {
        return `ripgrep-${version}-${archStr}-unknown-linux-musl.tar.gz`;
      }
      if (plat === "win32") {
        return `ripgrep-${version}-${archStr}-pc-windows-msvc.zip`;
      }
      return null;
    },
  },
};

const NETWORK_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const toolInstallPromises = new Map<string, Promise<string | undefined>>();

export function resolveManagedToolAssetName(
  tool: SupportedTool,
  version: string,
  platform: NodeJS.Platform,
  architecture: string,
): string | null {
  return TOOLS[tool].getAssetName(version, platform, architecture);
}

function waitForInstall<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("Operation aborted"));

  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(new Error("Operation aborted"));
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

function isOfflineModeEnabled(): boolean {
  const value = process.env.PI_OFFLINE;
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function logInfo(silent: boolean, msg: string): void {
  if (!silent) console.log(msg);
}

function logWarn(silent: boolean, msg: string): void {
  if (!silent) console.warn(msg);
}

function commandExists(cmd: string): boolean {
  try {
    const result = spawnSync(cmd, ["--version"], { stdio: "pipe" });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

function isUsableManagedBinary(filePath: string): boolean {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size === 0) return false;
    if (process.platform !== "win32") accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Get the path to a tool (system-wide or in the managed bin dir). */
export function getToolPath(tool: SupportedTool): string | null {
  const config = TOOLS[tool];
  if (!config) return null;
  const localPath = join(getBinDir(), config.binaryName + (process.platform === "win32" ? ".exe" : ""));
  if (isUsableManagedBinary(localPath)) return localPath;
  for (const systemBinaryName of config.systemBinaryNames) {
    if (commandExists(systemBinaryName)) return systemBinaryName;
  }
  return null;
}

async function getLatestVersion(repo: string): Promise<string> {
  const response = await fetch(`https://github.com/${repo}/releases/latest`, {
    headers: { "User-Agent": "pi-base" },
    redirect: "manual",
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  try {
    await response.body?.cancel();
  } catch {
    // Discarding the body is best-effort.
  }
  const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
  if (!location) {
    throw new Error(`Failed to resolve latest ${repo} release: HTTP ${response.status} without redirect`);
  }
  const tag = new URL(location, "https://github.com").pathname.split("/").pop();
  if (!tag || !location.includes("/releases/tag/")) {
    throw new Error(`Failed to resolve latest ${repo} release: unexpected redirect to ${location}`);
  }
  return decodeURIComponent(tag).replace(/^v/, "");
}

async function downloadFile(url: string, dest: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Failed to download: ${response.status}`);
  if (!response.body) throw new Error("No response body");
  const fileStream = createWriteStream(dest);
  await pipeline(Readable.fromWeb(response.body), fileStream);
}

function findBinaryRecursively(rootDir: string, binaryFileName: string): string | null {
  const stack = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isFile() && entry.name === binaryFileName) return fullPath;
      if (entry.isDirectory()) stack.push(fullPath);
    }
  }
  return null;
}

function formatSpawnFailure(result: ReturnType<typeof spawnSync>): string {
  if (result.error?.message) return result.error.message;
  const stderr = result.stderr?.toString().trim();
  if (stderr) return stderr;
  const stdout = result.stdout?.toString().trim();
  if (stdout) return stdout;
  return `exit status ${result.status ?? "unknown"}`;
}

function runExtractionCommand(command: string, args: string[]): string | null {
  const result = spawnSync(command, args, { stdio: "pipe" });
  if (!result.error && result.status === 0) return null;
  return `${command}: ${formatSpawnFailure(result)}`;
}

function extractTarGzArchive(archivePath: string, extractDir: string, assetName: string): void {
  const failure = runExtractionCommand("tar", ["xzf", archivePath, "-C", extractDir]);
  if (failure) throw new Error(`Failed to extract ${assetName}: ${failure}`);
}

function getWindowsTarCommand(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (systemRoot) {
    const systemTar = join(systemRoot, "System32", "tar.exe");
    if (existsSync(systemTar)) return systemTar;
  }
  return "tar.exe";
}

function extractZipArchive(archivePath: string, extractDir: string, assetName: string): void {
  const failures: string[] = [];
  if (process.platform === "win32") {
    const tarFailure = runExtractionCommand(getWindowsTarCommand(), ["xf", archivePath, "-C", extractDir]);
    if (!tarFailure) return;
    failures.push(tarFailure);
    const script = "& { param($archive, $destination) $ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $archive -DestinationPath $destination -Force }";
    const powershellFailure = runExtractionCommand("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      script,
      archivePath,
      extractDir,
    ]);
    if (!powershellFailure) return;
    failures.push(powershellFailure);
  } else {
    const unzipFailure = runExtractionCommand("unzip", ["-q", archivePath, "-d", extractDir]);
    if (!unzipFailure) return;
    failures.push(unzipFailure);
    const tarFailure = runExtractionCommand("tar", ["xf", archivePath, "-C", extractDir]);
    if (!tarFailure) return;
    failures.push(tarFailure);
  }
  throw new Error(`Failed to extract ${assetName}: ${failures.join("; ")}`);
}

async function downloadTool(tool: SupportedTool, destination?: string, toolsDir: string = getBinDir()): Promise<string> {
  const config = TOOLS[tool];
  if (!config) throw new Error(`Unknown tool: ${tool}`);
  const plat = process.platform;
  const architecture = process.arch;

  const version = tool === "fd" && plat === "darwin" && architecture === "x64"
    ? "10.3.0"
    : await getLatestVersion(config.repo);

  const assetName = resolveManagedToolAssetName(tool, version, plat, architecture);
  if (!assetName) throw new Error(`Unsupported platform: ${plat}/${architecture}`);

  mkdirSync(toolsDir, { recursive: true });
  const downloadUrl = `https://github.com/${config.repo}/releases/download/${config.tagPrefix}${version}/${assetName}`;
  const installNonce = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const archivePath = join(toolsDir, `download_tmp_${config.binaryName}_${installNonce}_${assetName}`);
  const extractDir = join(toolsDir, `extract_tmp_${config.binaryName}_${installNonce}`);
  const binaryExt = plat === "win32" ? ".exe" : "";
  const binaryPath = destination ?? join(toolsDir, config.binaryName + binaryExt);

  try {
    await downloadFile(downloadUrl, archivePath);
    mkdirSync(extractDir, { recursive: true });
    if (assetName.endsWith(".tar.gz")) {
      extractTarGzArchive(archivePath, extractDir, assetName);
    } else if (assetName.endsWith(".zip")) {
      extractZipArchive(archivePath, extractDir, assetName);
    } else {
      throw new Error(`Unsupported archive format: ${assetName}`);
    }

    const binaryFileName = config.binaryName + binaryExt;
    const extractedDir = join(extractDir, assetName.replace(/\.(tar\.gz|zip)$/, ""));
    const extractedBinaryCandidates = [join(extractedDir, binaryFileName), join(extractDir, binaryFileName)];
    let extractedBinary = extractedBinaryCandidates.find((candidate) => existsSync(candidate));
    if (!extractedBinary) {
      extractedBinary = findBinaryRecursively(extractDir, binaryFileName) ?? undefined;
    }
    if (!extractedBinary) {
      throw new Error(`Binary not found in archive: expected ${binaryFileName} under ${extractDir}`);
    }
    if (plat !== "win32") {
      chmodSync(extractedBinary, 0o755);
    }
    try {
      renameSync(extractedBinary, binaryPath);
    } catch (error) {
      // Another process may have completed the same first-use install on platforms where rename
      // cannot replace an existing destination. Reuse only a complete executable file.
      if (!isUsableManagedBinary(binaryPath)) throw error;
    }
  } finally {
    try { rmSync(archivePath, { force: true }); } catch { /* best-effort cleanup */ }
    try { rmSync(extractDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
  return binaryPath;
}

// A legacy fd cannot honor .gitignore outside repositories. Keep a separate
// managed binary for that case rather than replacing the user's existing fd.
const compatibleFdInstalls = new Map<string, Promise<string | undefined>>();

async function supportsNoRequireGit(fdPath: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) throw new Error("Operation aborted");
  const supported = await new Promise<boolean>((resolve) => {
    execFile(fdPath, ["--no-require-git", "--version"], { timeout: 2000, signal }, (error) => resolve(!error));
  });
  if (signal?.aborted) throw new Error("Operation aborted");
  return supported;
}

/** Find or install an fd able to respect .gitignore outside Git repositories. */
export async function ensureFdNoRequireGit(fdPath: string, signal?: AbortSignal): Promise<string | undefined> {
  const toolsDir = getBinDir();
  const compatiblePath = join(toolsDir, `fd-pi-base-compat${process.platform === "win32" ? ".exe" : ""}`);
  const candidates = [fdPath, ...(isUsableManagedBinary(compatiblePath) ? [compatiblePath] : []), "fd", "fdfind"];
  for (const candidate of new Set(candidates)) {
    if (await supportsNoRequireGit(candidate, signal)) return candidate;
  }
  if (isOfflineModeEnabled() || process.platform === "android") return undefined;

  let install = compatibleFdInstalls.get(compatiblePath);
  if (!install) {
    install = (async () => {
      try {
        const installed = await downloadTool("fd", compatiblePath, toolsDir);
        return await supportsNoRequireGit(installed) ? installed : undefined;
      } catch {
        return undefined;
      }
    })();
    compatibleFdInstalls.set(compatiblePath, install);
    void install.finally(() => {
      if (compatibleFdInstalls.get(compatiblePath) === install) compatibleFdInstalls.delete(compatiblePath);
    });
  }
  return waitForInstall(install, signal);
}

const TERMUX_PACKAGES: Record<SupportedTool, string> = {
  fd: "fd",
  rg: "ripgrep",
};

/**
 * Ensure a tool is available, downloading it from GitHub if necessary.
 *
 * Returns the path to the tool, or `undefined` if it could not be obtained
 * (e.g. unsupported platform, offline mode, or download failure).
 */
export async function ensureTool(tool: SupportedTool, silent = false, signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted) throw new Error("Operation aborted");
  const existingPath = getToolPath(tool);
  if (existingPath) return existingPath;

  const config = TOOLS[tool];
  if (!config) return undefined;

  if (isOfflineModeEnabled()) {
    logWarn(silent, `${config.name} not found. Offline mode enabled, skipping download.`);
    return undefined;
  }

  // Termux ships fd/rg via `pkg`; prebuilt Linux binaries will not run.
  if (process.platform === "android") {
    const pkgName = TERMUX_PACKAGES[tool] ?? tool;
    logWarn(silent, `${config.name} not found. Install with: pkg install ${pkgName}`);
    return undefined;
  }

  const toolsDir = getBinDir();
  const installKey = `${toolsDir}::${tool}`;
  let installPromise = toolInstallPromises.get(installKey);
  if (!installPromise) {
    installPromise = (async () => {
      logInfo(silent, `${config.name} not found. Downloading...`);
      try {
        const path = await downloadTool(tool, undefined, toolsDir);
        logInfo(silent, `${config.name} installed to ${path}`);
        return path;
      } catch (e) {
        logWarn(silent, `Failed to download ${config.name}: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    })();
    toolInstallPromises.set(installKey, installPromise);
    void installPromise.then(
      () => {
        if (toolInstallPromises.get(installKey) === installPromise) toolInstallPromises.delete(installKey);
      },
      () => {
        if (toolInstallPromises.get(installKey) === installPromise) toolInstallPromises.delete(installKey);
      },
    );
  }
  return waitForInstall(installPromise, signal);
}
