import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadGlobalAgentsFileSetting } from "./config.js";
import { isSessionDisposed, type ContextFilePolicy } from "./pi-session.js";
import { reportRuntimeWarning } from "./runtime-diagnostics.js";

// Match the names Pi tries in its agent directory; leave project discovery to Pi.
const NATIVE_CONTEXT_NAMES = new Set(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"].map(pathKey));

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

async function canonicalPathKey(path: string): Promise<string> {
  return pathKey(await realpath(path).catch(() => path));
}

export function registerGlobalAgentsFile(
  pi: Pick<ExtensionAPI, "on">,
  getPolicy: (ctx: ExtensionContext) => ContextFilePolicy | undefined,
): void {
  let lastWarning: string | undefined;
  pi.on("before_agent_start", async (event, ctx) => {
    if (isSessionDisposed(pi)) return;
    const policy = getPolicy(ctx);
    // A custom loader may supply its own context. Without provenance, don't replace or inject anything.
    if (!policy) return;

    const options = event.systemPromptOptions;
    if (policy.noContextFiles) {
      options.contextFiles = [];
      return;
    }

    const cwd = resolve(options.cwd);
    const agentDir = resolve(policy.agentDir);
    if (options.contextFiles.length) {
      const profile = await canonicalPathKey(agentDir);
      // Compare directories, not file targets: a project may intentionally link its own AGENTS.md.
      const files = await Promise.all(options.contextFiles.map(async (file) => {
        const path = resolve(cwd, file.path);
        if (NATIVE_CONTEXT_NAMES.has(pathKey(basename(path))) && await canonicalPathKey(dirname(path)) === profile) return undefined;
        return file;
      }));
      options.contextFiles = files.filter((file) => file !== undefined);
    }
    const projectFiles = options.contextFiles;

    let path: string | undefined;
    let optional = false;
    try {
      const configured = loadGlobalAgentsFileSetting(agentDir);
      if (configured === null) return;
      optional = configured === undefined;
      path = configured ?? join(homedir(), ".agents", "AGENTS.md");
      if (!(await stat(path)).isFile()) throw new Error("expected a regular file");
      const content = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
      const globalIdentity = await canonicalPathKey(path);
      const projectIdentities = await Promise.all(projectFiles.map((file) => canonicalPathKey(resolve(cwd, file.path))));
      options.contextFiles = [{ path, content }, ...projectFiles.filter((_, index) => projectIdentities[index] !== globalIdentity)];
      lastWarning = undefined;
    } catch (error) {
      if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      const message = `Cannot load global agent instructions${path ? ` from ${path}` : ""}: ${(error as Error).message}`;
      if (message !== lastWarning) reportRuntimeWarning(ctx, message);
      lastWarning = message;
    }
  });
}
