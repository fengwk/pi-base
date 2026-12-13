import fs from "node:fs/promises";
import path from "node:path";

function isPermissionErrno(error: unknown): error is NodeJS.ErrnoException {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

function buildAncestryPermissionError(
  searchPath: string,
  blockedPath: string,
  relation: "resolving" | "accessing" | "accessing ancestor directory",
  cause: NodeJS.ErrnoException,
): NodeJS.ErrnoException {
  const code = cause.code ?? "EACCES";
  const error = new Error(
    `Cannot determine Git repository ancestry for ${searchPath}: permission denied ${relation} ${blockedPath} (${code}).`,
    { cause },
  ) as NodeJS.ErrnoException;
  error.code = code;
  error.path = blockedPath;
  return error;
}

export async function isInsideGitRepository(searchPath: string, signal?: AbortSignal): Promise<boolean> {
  let resolvedPath = searchPath;
  try {
    // The tools follow a symlink used as the search root; check the target's Git ancestry.
    resolvedPath = await fs.realpath(searchPath);
  } catch (error) {
    if (isPermissionErrno(error)) {
      const blocked = typeof error.path === "string" && error.path.length > 0 ? error.path : searchPath;
      throw buildAncestryPermissionError(searchPath, blocked, "resolving", error);
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
  }
  for (let current = resolvedPath; ; current = path.dirname(current)) {
    if (signal?.aborted) throw new Error("Operation aborted");
    try {
      // .git may be a directory or a file (worktrees and submodules).
      await fs.access(path.join(current, ".git"));
      return true;
    } catch (error) {
      if (isPermissionErrno(error)) {
        const relation = current === resolvedPath ? "accessing" : "accessing ancestor directory";
        throw buildAncestryPermissionError(searchPath, current, relation, error);
      }
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
    if (path.dirname(current) === current) return false;
  }
}
