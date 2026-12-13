import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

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
export function resolveToolPath(input: string, cwd: string): { rawPath: string; absolutePath: string } {
  const rawPath = stripAtPrefix(input);
  const expanded = expandHomePath(normalizeSlashes(rawPath));
  return { rawPath, absolutePath: resolvePath(cwd, expanded) };
}

/** Only LSP accepts a file URL in place of a local path. Keep both spellings for permission rules. */
export function resolveLspToolPath(input: string, cwd: string): { rawPath: string; absolutePath: string } {
  if (input.startsWith("file://")) return { rawPath: input, absolutePath: fileURLToPath(input) };
  return resolveToolPath(input, cwd);
}

export function resolveToCwd(filePath: string, cwd: string): string {
  return resolveToolPath(filePath, cwd).absolutePath;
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

export function resolveToolWorkdir(workdir: unknown, cwd: string): ResolvedToolWorkdir {
  if (workdir === undefined || workdir === null) return { rawWorkdir: ".", cwd, usedDefault: true };
  const { rawPath: rawWorkdir, absolutePath } = resolveToolPath(String(workdir), cwd);
  if (rawWorkdir.trim().length === 0) throw new Error("workdir must be a non-empty string when provided.");
  return { rawWorkdir, cwd: absolutePath, usedDefault: false };
}
