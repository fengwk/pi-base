import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadGlobalAgentsFileSetting } from "./config.js";
import type { ContextFilePolicy } from "./pi-session.js";
import { reportRuntimeWarning } from "./runtime-diagnostics.js";

// Match the names Pi tries in its agent directory; leave project discovery to Pi.
const NATIVE_CONTEXT_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

async function fileIdentity(path: string): Promise<string> {
  return pathKey(await realpath(path).catch(() => path));
}

export function registerGlobalAgentsFile(
  pi: Pick<ExtensionAPI, "on">,
  getPolicy: (ctx: ExtensionContext) => ContextFilePolicy | undefined,
): void {
  let lastWarning: string | undefined;
  pi.on("before_agent_start", async (event, ctx) => {
    const policy = getPolicy(ctx);
    // A custom loader may supply its own context. Without provenance, don't replace or inject anything.
    if (!policy || policy.noContextFiles) return;

    const options = event.systemPromptOptions;
    const cwd = resolve(options.cwd);
    const agentDir = resolve(policy.agentDir);
    const fromAgentDir = relative(agentDir, cwd);
    const alsoProjectScope = !isAbsolute(fromAgentDir) && fromAgentDir !== ".." && !fromAgentDir.startsWith(`..${sep}`);
    const legacyPaths = new Set(NATIVE_CONTEXT_NAMES.map((name) => pathKey(join(agentDir, name))));
    const projectFiles = alsoProjectScope ? options.contextFiles : options.contextFiles.filter(
      (file) => !legacyPaths.has(pathKey(resolve(cwd, file.path))),
    );
    options.contextFiles = projectFiles;

    let path: string | undefined;
    let optional = false;
    try {
      const configured = loadGlobalAgentsFileSetting();
      if (configured === null) return;
      optional = configured === undefined;
      path = configured ?? join(homedir(), ".agents", "AGENTS.md");
      if (!(await stat(path)).isFile()) throw new Error("expected a regular file");
      const content = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
      const globalIdentity = await fileIdentity(path);
      const projectIdentities = await Promise.all(projectFiles.map((file) => fileIdentity(resolve(cwd, file.path))));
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
