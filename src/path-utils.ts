import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export function pathApiForPlatform(platform: NodeJS.Platform = process.platform): typeof posix | typeof win32 {
  return platform === "win32" ? win32 : posix;
}

export function stripAtPrefix(value: string): string {
  return value.startsWith("@") ? value.slice(1) : value;
}

export function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

export function expandHomePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  if (value === "$HOME") return homedir();
  if (value.startsWith("$HOME/") || value.startsWith("$HOME\\")) return join(homedir(), value.slice(6));
  if (value === "${HOME}") return homedir();
  if (value.startsWith("${HOME}/") || value.startsWith("${HOME}\\")) return join(homedir(), value.slice(8));
  return value;
}

export function isHomeShortcutPath(value: string): boolean {
  return value === "~"
    || value.startsWith("~/")
    || value.startsWith("~\\")
    || value === "$HOME"
    || value.startsWith("$HOME/")
    || value.startsWith("$HOME\\")
    || value === "${HOME}"
    || value.startsWith("${HOME}/")
    || value.startsWith("${HOME}\\");
}

/** Consume one optional @ marker. Keep the unprefixed spelling for messages, and use the absolute path for I/O. */
export function resolveToolPath(
  input: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): { rawPath: string; absolutePath: string } {
  const rawPath = stripAtPrefix(input);
  const expanded = expandHomePath(normalizeSlashes(rawPath));
  return { rawPath, absolutePath: pathApiForPlatform(platform).resolve(cwd, expanded) };
}

/** Only LSP accepts a file URL in place of a local path. Keep both spellings for permission rules. */
export function resolveLspToolPath(
  input: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): { rawPath: string; absolutePath: string } {
  if (input.startsWith("file://")) {
    const localPath = fileURLToPath(input, { windows: platform === "win32" });
    return { rawPath: input, absolutePath: pathApiForPlatform(platform).resolve(localPath) };
  }
  return resolveToolPath(input, cwd, platform);
}

export function resolveToCwd(filePath: string, cwd: string, platform: NodeJS.Platform = process.platform): string {
  return resolveToolPath(filePath, cwd, platform).absolutePath;
}

/**
 * Returns the slash-normalized path of `target` relative to `root` only when `target` is contained
 * within `root` (including `root` itself as "."). Returns `undefined` for parent traversal,
 * sibling prefixes, different Windows drives, or different UNC roots.
 */
export function relativePathWithinRoot(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pathApi = pathApiForPlatform(platform);
  const rel = pathApi.relative(pathApi.resolve(root), pathApi.resolve(target));
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel)) {
    return undefined;
  }
  return normalizeSlashes(rel);
}

export interface ResolvedToolWorkdir {
  rawWorkdir: string;
  cwd: string;
  usedDefault: boolean;
}

export function describeToolWorkdirForDisplay(workdir: unknown, cwd?: string): { rawWorkdir: string; usedDefault: boolean } {
  if (workdir === undefined || workdir === null) return { rawWorkdir: cwd ?? ".", usedDefault: true };
  const rawWorkdir = stripAtPrefix(String(workdir));
  if (rawWorkdir.trim().length === 0) return { rawWorkdir: "<invalid-workdir>", usedDefault: false };
  return { rawWorkdir, usedDefault: false };
}

export function resolveToolWorkdir(
  workdir: unknown,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ResolvedToolWorkdir {
  if (workdir === undefined || workdir === null) return { rawWorkdir: ".", cwd, usedDefault: true };
  const { rawPath: rawWorkdir, absolutePath } = resolveToolPath(String(workdir), cwd, platform);
  if (rawWorkdir.trim().length === 0) throw new Error("workdir must be a non-empty string when provided.");
  return { rawWorkdir, cwd: absolutePath, usedDefault: false };
}
