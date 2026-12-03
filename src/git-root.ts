import { access, realpath } from "node:fs/promises";
import path from "node:path";

export async function isInsideGitRepository(searchPath: string, signal?: AbortSignal): Promise<boolean> {
  let resolvedPath = searchPath;
  try {
    // The tools follow a symlink used as the search root; check the target's Git ancestry.
    resolvedPath = await realpath(searchPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
  }
  for (let current = resolvedPath; ; current = path.dirname(current)) {
    if (signal?.aborted) throw new Error("Operation aborted");
    try {
      // .git may be a directory or a file (worktrees and submodules).
      await access(path.join(current, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
    if (path.dirname(current) === current) return false;
  }
}
