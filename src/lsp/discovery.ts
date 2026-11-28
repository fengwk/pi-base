import { execFileSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { expandHomePath, isHomeShortcutPath } from "../path-utils.js";

export interface LspServerConfig {
  id: string;
  command: string[];
  extensions: string[];
  rootMarkers?: string[];
  firstMatchMarkers?: string[];
  requestTimeoutMs?: number;
  workspaceData?: LspWorkspaceDataConfig;
}

export type LspWorkspaceDataMode = "stable" | "process" | "disabled";

export interface LspWorkspaceDataConfig {
  /** Controls auto-injected jdtls `-data`. Default is "stable". */
  mode?: LspWorkspaceDataMode;
  /** Base directory for generated jdtls workspace data paths. Defaults to ~/.cache/jdtls-workspace. */
  baseDir?: string;
}

/**
 * One LSP server entry, fully user-defined. `pi-base` ships no built-in
 * server table; the only source of truth is the user's `lsp.servers` map.
 */
export interface LspServerEntry {
  /** Executable + args. The first element must be available on PATH or be an absolute executable path; `~/...`, `$HOME/...`, and `${HOME}/...` are expanded. */
  command: string[];
  /** File extensions this server handles, e.g. `[".ts", ".tsx"]`. */
  extensions: string[];
  /** Optional workspace root markers (multi-module projects: topmost wins). */
  rootMarkers?: string[];
  /** Optional workspace root markers (first match wins). */
  firstMatchMarkers?: string[];
  /**
   * Optional per-request timeout in milliseconds. Applies to every JSON-RPC
   * request sent to the server and to the diagnostics wait. Defaults to 60000.
   * Increase for slow servers like `gopls` on large workspaces.
   */
  requestTimeoutMs?: number;
  /**
   * jdtls-only workspace data policy for auto-injected `-data`.
   * Existing explicit `-data` command args always win.
   */
  workspaceData?: LspWorkspaceDataConfig;
}

export interface LspDiscoveryConfig {
  /** All LSP servers that `pi-base` may launch. To "disable" a server, omit it. */
  servers?: Record<string, LspServerEntry>;
}

export type LspSupportInfo =
  | { supported: false }
  | { supported: true; language: string; available: true }
  | { supported: true; language: string; available: false; reason: "not-installed" };

function buildServerEntryExample(command: string[]): LspServerEntry {
  if (command.length === 0) return { command: ["/absolute/path/to/lsp-server"], extensions: [] };
  const [binary, ...rest] = command;
  const basename = binary.split(/[\\/]/).filter(Boolean).pop() ?? binary;
  return { command: [`/absolute/path/to/${basename}`, ...rest], extensions: [] };
}

function isRunnableCommandFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (process.platform === "win32") {
      const extension = extname(filePath).toUpperCase();
      return windowsExecutableSuffixes().some((suffix) => suffix.length > 0 && suffix.toUpperCase() === extension);
    }
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsExecutableSuffixes(): string[] {
  if (process.platform !== "win32") return [""];
  const fromEnv = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.startsWith(".") ? entry : `.${entry}`);
  return ["", ...fromEnv];
}

function isPathLikeCommand(value: string): boolean {
  return isHomeShortcutPath(value) || value.includes("/") || value.includes("\\");
}

/**
 * Resolves LSP server configuration and command paths for a specific
 * `LspDiscoveryConfig` snapshot. Each instance owns its own caches, so two
 * resolvers with different configs cannot leak state into each other.
 *
 * The extension creates a resolver per request (keyed by `ctx.cwd` to avoid
 * re-reading `pi-base.json` on every tool call) and passes it down to
 * `LspManager.getClient(filePath, resolver)`. This matches the opencode
 * `lsp-tools` plugin: there is no module-level mutable state, and switching
 * projects does not carry over a previous project's servers.
 */
export class LspDiscoveryResolver {
  private commandPathCache = new Map<string, string | null>();
  private resolveOnPathCache = new Map<string, string | null>();
  private serverInstalledCache = new Map<string, boolean>();

  constructor(private readonly config: LspDiscoveryConfig) {}

  /** Read-only view of the config this resolver was built from. */
  getConfig(): LspDiscoveryConfig {
    return this.config;
  }

  private discoveryCacheKey(cmd: string): string {
    return JSON.stringify({
      platform: process.platform,
      cmd,
      path: process.env.PATH ?? "",
    });
  }

  private serverInstallCacheKey(command: string[]): string {
    return JSON.stringify({
      platform: process.platform,
      command,
      path: process.env.PATH ?? "",
    });
  }

  /**
   * Probe command resolution order:
   *   1. path-like command -> expanded absolute executable check
   *   2. bare command name -> PATH lookup (with executable extension on win32)
   */
  findCommandPath(cmd: string): string | null {
    if (isPathLikeCommand(cmd)) {
      const expanded = expandHomePath(cmd);
      return isAbsolute(expanded) && isRunnableCommandFile(expanded) ? expanded : null;
    }
    const cacheKey = this.discoveryCacheKey(cmd);
    if (this.commandPathCache.has(cacheKey)) return this.commandPathCache.get(cacheKey) ?? null;
    const pathEnv = process.env.PATH || "";
    const pathSep = process.platform === "win32" ? ";" : ":";
    const suffixes = windowsExecutableSuffixes();
    const candidates: string[] = [];
    for (const base of pathEnv.split(pathSep)) {
      if (!base) continue;
      for (const suffix of suffixes) candidates.push(`${join(base, cmd)}${suffix}`);
    }
    for (const candidate of candidates) {
      if (isRunnableCommandFile(candidate)) {
        this.commandPathCache.set(cacheKey, candidate);
        return candidate;
      }
    }
    this.commandPathCache.set(cacheKey, null);
    return null;
  }

  /** Try `which`-style resolution using the OS. Falls back to our own scan. */
  private resolveOnPath(cmd: string): string | null {
    const cacheKey = this.discoveryCacheKey(cmd);
    if (this.resolveOnPathCache.has(cacheKey)) return this.resolveOnPathCache.get(cacheKey) ?? null;
    try {
      const which = process.platform === "win32" ? "where" : "which";
      const output = execFileSync(which, [cmd], { stdio: ["ignore", "pipe", "ignore"] });
      const first = output.toString().split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
      if (first && isRunnableCommandFile(first)) {
        this.resolveOnPathCache.set(cacheKey, first);
        return first;
      }
    } catch {
      // fall through
    }
    const resolved = this.findCommandPath(cmd);
    this.resolveOnPathCache.set(cacheKey, resolved);
    return resolved;
  }

  /** Check if an LSP server command is reachable. Honors explicit overrides. */
  isServerInstalled(command: string[]): boolean {
    if (command.length === 0) return false;
    const cacheKey = this.serverInstallCacheKey(command);
    if (this.serverInstalledCache.has(cacheKey)) return this.serverInstalledCache.get(cacheKey) ?? false;
    const command0 = command[0];
    const expanded = expandHomePath(command0);
    const installed = isPathLikeCommand(command0)
      ? isAbsolute(expanded) && isRunnableCommandFile(expanded)
      : this.resolveOnPath(command0) !== null;
    this.serverInstalledCache.set(cacheKey, installed);
    return installed;
  }

  private resolveCommand(command: string[]): string[] {
    if (command.length === 0) return command;
    if (isPathLikeCommand(command[0])) {
      const expanded = expandHomePath(command[0]);
      return [expanded, ...command.slice(1)];
    }
    const resolved = this.resolveOnPath(command[0]);
    return resolved ? [resolved, ...command.slice(1)] : command;
  }

  supportsLsp(filePath: string): LspSupportInfo {
    const ext = extname(filePath);
    for (const [id, config] of Object.entries(this.config.servers ?? {})) {
      if (!config.extensions.includes(ext)) continue;
      const command = this.resolveCommand(config.command);
      if (!this.isServerInstalled(command)) {
        return { supported: true, language: id, available: false, reason: "not-installed" };
      }
      return { supported: true, language: id, available: true };
    }
    return { supported: false };
  }

  /**
   * Find the workspace root for a file.
   *
   * Two-phase walk up from the file:
   * 1. Locate the nearest `.git` (file or directory) and use it as a hard
   *    boundary — prevents git worktree leak into the main repository.
   * 2. Within that boundary, collect:
   *    - `rootMarkers`:  topmost / shallowest hit.
   *    - `firstMatchMarkers`: first hit (closest to the file).
   *
   * Return: topmostRoot > firstRoot > dirname(filePath)
   *
   * `.git` is only a boundary, never a fallback root (a bare .git means
   * nothing to a build-aware LSP).  Users who want .git as the root
   * should list it in firstMatchMarkers.
   *
   * Non-git projects skip the boundary and behave identically to the
   * previous implementation.
   */
  findWorkspaceRoot(filePath: string, server: LspServerConfig): string {
    const resolvedFile = resolve(filePath);
    let dir = dirname(resolvedFile);
    let prev = "";

    // Walk up and look for .git first — it is the strongest project-boundary
    // signal and the only way to correctly stop inside a git worktree.
    let gitRoot: string | null = null;
    let probe = dir;
    let probePrev = "";
    while (probe !== probePrev) {
      if (existsSync(join(probe, ".git"))) {
        gitRoot = probe;
        break;
      }
      probePrev = probe;
      probe = dirname(probe);
    }

    let topmostRoot: string | null = null;
    let firstRoot: string | null = null;
    while (dir !== prev) {
      // Stop at the .git boundary if one was found above the current
      // directory, so that rootMarkers in ancestor repos do not hijack a
      // worktree's project root.
      if (gitRoot !== null && dir === dirname(gitRoot)) break;

      for (const marker of server.rootMarkers ?? []) {
        if (existsSync(join(dir, marker))) topmostRoot = dir;
      }
      if (firstRoot === null) {
        for (const marker of server.firstMatchMarkers ?? []) {
          if (existsSync(join(dir, marker))) {
            firstRoot = dir;
            break;
          }
        }
      }
      prev = dir;
      dir = dirname(dir);
    }

    // Build markers take priority.  The .git boundary only prevents
    // worktree leak — it is not a project root by itself (a bare .git
    // directory means nothing to a build-aware LSP like jdtls).  Users
    // who want .git as a project root should add it to firstMatchMarkers.
    return topmostRoot || firstRoot || dirname(resolvedFile);
  }

  findServerForFile(filePath: string): LspServerConfig {
    const ext = extname(filePath);
    for (const [id, config] of Object.entries(this.config.servers ?? {})) {
      if (config.extensions.includes(ext)) {
        const command = this.resolveCommand(config.command);
        if (!this.isServerInstalled(command)) {
          const hint = `Hint: Add to .pi/pi-base.json or your global pi-base settings:\n${JSON.stringify({ lsp: { servers: { [id]: buildServerEntryExample(config.command) } } }, null, 2)}`;
          throw new Error(`LSP server '${id}' is not installed for ${filePath}. Command '${config.command[0]}' must be available on PATH or be an absolute executable path (~/..., $HOME/..., and \${HOME}/... are supported). Update lsp.servers.${id} in pi-base settings.\n${hint}`);
        }
        return { id, command, extensions: config.extensions, rootMarkers: config.rootMarkers, firstMatchMarkers: config.firstMatchMarkers, requestTimeoutMs: config.requestTimeoutMs, workspaceData: config.workspaceData };
      }
    }
    throw new Error(`No LSP server configured for ${filePath}.`);
  }
}

/** Helper: discover `JAVA_HOME_<version>` and `JAVA_HOME`, preferring the highest declared version. */
export function findBestJavaHome(): string | null {
  const versioned: Array<{ version: number; path: string }> = [];
  for (const [key, path] of Object.entries(process.env)) {
    const match = key.match(/^JAVA_HOME_(\d+)$/i);
    if (!match?.[1] || !path) continue;
    const version = Number(match[1]);
    if (Number.isSafeInteger(version)) versioned.push({ version, path });
  }
  versioned.sort((left, right) => right.version - left.version);
  const candidates = [...versioned.map((entry) => entry.path), process.env.JAVA_HOME];
  return candidates.find((path) => typeof path === "string" && path.length > 0 && existsSync(path)) ?? null;
}
