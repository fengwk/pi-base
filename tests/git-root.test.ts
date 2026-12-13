import fs from "node:fs/promises";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isInsideGitRepository } from "../src/git-root.js";
import { createTempWorkspace } from "./helpers.js";

describe("isInsideGitRepository", () => {
  it("detects git directories and worktree .git files, and respects abort signals", async () => {
    // Intent: both regular .git directories and worktree .git files count as repositories,
    // while aborted searches exit immediately.
    const root = await createTempWorkspace();
    const plain = join(root, "plain");
    const repo = join(root, "repo");
    const nested = join(repo, "sub", "dir");
    const worktree = join(root, "worktree");
    await Promise.all([
      mkdir(plain, { recursive: true }),
      mkdir(join(repo, ".git"), { recursive: true }),
      mkdir(nested, { recursive: true }),
      mkdir(worktree, { recursive: true }),
    ]);
    await writeFile(join(worktree, ".git"), "gitdir: ../repo/.git/worktrees/wt\n", "utf8");

    expect(await isInsideGitRepository(nested)).toBe(true);
    expect(await isInsideGitRepository(worktree)).toBe(true);
    expect(await isInsideGitRepository(plain)).toBe(false);

    const aborted = new AbortController();
    aborted.abort();
    await expect(isInsideGitRepository(plain, aborted.signal)).rejects.toThrow("Operation aborted");
  });

  it("reports an accurate diagnostic when an ancestor directory returns EACCES instead of quietly relaxing ignore rules", async () => {
    // Intent: EACCES while checking ancestor .git entries must surface the blocked ancestor directory
    // and search path with the original errno code/cause rather than falling back to false or raw .git access text.
    const root = await createTempWorkspace();
    const outer = join(root, "outer");
    const inner = join(outer, "inner");
    await mkdir(inner, { recursive: true });

    const originalAccess = fs.access;
    const blockedGitPath = join(outer, ".git");
    const accessSpy = vi.spyOn(fs, "access").mockImplementation(async (targetPath, mode) => {
      if (String(targetPath) === blockedGitPath) {
        const err = Object.assign(new Error(`EACCES: permission denied, access '${blockedGitPath}'`), {
          code: "EACCES",
          path: blockedGitPath,
        });
        throw err;
      }
      return originalAccess(targetPath, mode);
    });

    try {
      await expect(isInsideGitRepository(inner)).rejects.toMatchObject({
        code: "EACCES",
        path: outer,
        message: expect.stringMatching(new RegExp(`Git repository ancestry.*${inner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*ancestor directory.*${outer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*EACCES`)),
      });
    } finally {
      accessSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports an accurate diagnostic when realpath hits an inaccessible ancestor directory",
    async () => {
      // Intent: real POSIX EACCES on a parent directory must produce a clear ancestry diagnostic without losing errno.
      const root = await createTempWorkspace();
      const parent = join(root, "locked");
      const child = join(parent, "child");
      await mkdir(child, { recursive: true });
      await chmod(parent, 0o000);
      try {
        await expect(isInsideGitRepository(child)).rejects.toMatchObject({
          code: "EACCES",
          message: expect.stringContaining(`Cannot determine Git repository ancestry for ${child}`),
        });
      } finally {
        await chmod(parent, 0o755);
      }
    },
  );
});
