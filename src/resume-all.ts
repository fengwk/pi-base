import {
  SessionManager,
  SessionSelectorComponent,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type SessionInfo,
} from "@earendil-works/pi-coding-agent";
import { existsSync, lstatSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { withSdkResumeDir } from "./pi-session.js";
import { shortenHomePath } from "./render.js";

type SessionLoader = ConstructorParameters<typeof SessionSelectorComponent>[1];
type SessionSelection = { path: string; cwd?: string };
type ResolveAgentDir = (ctx: ExtensionCommandContext) => string | undefined;

function truncateLabel(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function buildSessionLabel(session: SessionInfo): string {
  const title = truncateLabel((session.name?.trim() || session.firstMessage || "(no messages)").replace(/\s+/g, " "), 60);
  const cwd = session.cwd ? shortenHomePath(session.cwd) : "<unknown cwd>";
  const path = shortenHomePath(session.path);
  return `${title} — ${cwd} — ${path}`;
}

// Pi's internal getDefaultSessionDir also creates directories, so compare the layout without calling it.
function getDefaultSessionDirPath(cwd: string, sessionsDir: string): string {
  const resolvedCwd = resolve(cwd);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(sessionsDir, safePath);
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function getProjectSessionDirs(sessionsDir: string): Promise<string[]> {
  if (!(await isRealDirectory(sessionsDir))) return [];
  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("--") && entry.name.endsWith("--"))
      .map((entry) => join(sessionsDir, entry.name));
  } catch {
    return [];
  }
}

function sortByRecentActivity(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

function createSessionLoaders(ctx: ExtensionCommandContext, agentDir?: string) {
  const { sessionManager } = ctx;
  const cwd = sessionManager.getCwd();
  const storedDir = sessionManager.getSessionDir();
  const defaultAgentDir = resolve(getAgentDir());
  const root = agentDir ? resolve(agentDir) : defaultAgentDir;
  const sessionsDir = join(root, "sessions");
  const projectDir = getDefaultSessionDirPath(cwd, sessionsDir);
  const sessionDir = storedDir || projectDir;
  const resolvedSessionDir = resolve(sessionDir);
  const sdkSessionsDir = root !== defaultAgentDir && resolvedSessionDir === projectDir ? sessionsDir : undefined;
  const listCurrent: SessionLoader = async (onProgress, signal) => {
    if (!storedDir && root !== defaultAgentDir) {
      // Do not let a derived SDK path escape its profile through directory symlinks.
      signal?.throwIfAborted();
      const inProfile = await isRealDirectory(sessionsDir) && await isRealDirectory(sessionDir);
      signal?.throwIfAborted();
      if (!inProfile) return [];
    }
    return SessionManager.list(cwd, sessionDir, onProgress, signal);
  };
  const listFlat: SessionLoader = (onProgress, signal) => SessionManager.listAll(resolvedSessionDir, onProgress, signal);
  const listAll: SessionLoader = async (onProgress, signal) => {
    if (resolvedSessionDir !== projectDir) return listFlat(onProgress, signal);
    if (root === defaultAgentDir) return SessionManager.listAll(onProgress, signal);

    signal?.throwIfAborted();
    const dirs = await getProjectSessionDirs(sessionsDir);
    signal?.throwIfAborted();
    if (storedDir && !dirs.includes(resolvedSessionDir)) return listFlat(onProgress, signal);

    // Progress is measured in project directories; Pi still parses files and publishes partial lists.
    const sessions: SessionInfo[] = [];
    onProgress?.(0, dirs.length);
    for (const [index, dir] of dirs.entries()) {
      const projectSessions = await SessionManager.listAll(dir, onProgress && ((loaded, total, partial) => {
        if (partial && loaded < total) onProgress(index, dirs.length, sortByRecentActivity([...sessions, ...partial]));
      }), signal);
      signal?.throwIfAborted();
      for (const session of projectSessions) sessions.push(session);
      onProgress?.(index + 1, dirs.length, sortByRecentActivity([...sessions]));
    }
    return sortByRecentActivity(sessions);
  };
  return { listCurrent, listAll, sdkSessionsDir };
}

async function selectSessionWithPicker(ctx: ExtensionCommandContext, listAllSessions: SessionLoader): Promise<SessionSelection | undefined> {
  const sessions = await listAllSessions();
  if (sessions.length === 0) {
    ctx.ui.notify("No sessions found.", "info");
    return undefined;
  }

  const choiceByLabel = new Map<string, SessionInfo>();
  const labels = sessions.map((session) => {
    const label = formatResumeAllChoice(session);
    choiceByLabel.set(label, session);
    return label;
  });

  const selected = await ctx.ui.select("Resume session from any project", labels);
  return selected ? choiceByLabel.get(selected) : undefined;
}

async function selectSessionWithSelector(ctx: ExtensionCommandContext, { listCurrent, listAll, sdkSessionsDir }: ReturnType<typeof createSessionLoaders>): Promise<SessionSelection | undefined> {
  // Pi's selector returns only a path and can select a row from a partial result.
  const cwds = new Map<string, string>();
  const remember = (sessions?: readonly SessionInfo[]) => {
    for (const { path, cwd } of sessions ?? []) cwds.set(path, cwd);
  };
  const trackCwds = (load: SessionLoader): SessionLoader => !sdkSessionsDir ? load : async (progress, signal) => {
    const sessions = await load(progress && ((loaded, total, partial) => {
      remember(partial);
      progress(loaded, total, partial);
    }), signal);
    remember(sessions);
    return sessions;
  };
  return ctx.ui.custom<SessionSelection | undefined>((tui, _theme, keybindings, done) => {
    const selector = new SessionSelectorComponent(
      trackCwds(listCurrent),
      trackCwds(listAll),
      (path) => done({ path, cwd: cwds.get(path) }),
      () => done(undefined),
      () => done(undefined),
      () => tui.requestRender(),
      { keybindings },
      ctx.sessionManager.getSessionFile(),
    );

    queueMicrotask(() => {
      const privateApi = selector as unknown as {
        toggleScope?: () => void;
        toggleSortMode?: () => void;
      };
      privateApi.toggleSortMode?.call(selector);
      privateApi.toggleScope?.call(selector);
    });

    return selector;
  });
}

function getSdkResumeDir(sessionsDir: string | undefined, session: SessionSelection, currentCwd: string): ((preview?: boolean) => string) | undefined {
  const selectedDir = dirname(resolve(session.path));
  if (!sessionsDir || dirname(selectedDir) !== sessionsDir) return undefined;
  // Resolve imported cwd values exactly as SessionManager.open does, without opening or writing the file.
  // An empty header cwd means the process cwd; undefined means the selector supplied no metadata.
  const storedCwd = session.cwd === undefined ? undefined : SessionManager.inMemory(session.cwd).getCwd();
  let missingCwd = false;
  return (preview) => {
    // Once the native switch sees a missing cwd, its recovery uses the current cwd
    // even if the old directory returns while the prompt is open.
    const useFallback = missingCwd || (storedCwd !== undefined && !existsSync(storedCwd));
    if (!preview) missingCwd = useFallback;
    const cwd = useFallback ? currentCwd : storedCwd;
    const directory = cwd ? getDefaultSessionDirPath(cwd, sessionsDir) : selectedDir;
    // A synthesized project directory (not the one from the picker) must not redirect writes.
    if (directory !== selectedDir && lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === false) {
      throw new Error(`SDK session directory is not a real directory: ${directory}`);
    }
    return directory;
  };
}

export function formatResumeAllChoice(session: SessionInfo): string {
  return buildSessionLabel(session);
}

export function registerResumeAllCommand(pi: Pick<ExtensionAPI, "registerCommand">, resolveAgentDir?: ResolveAgentDir): void {
  pi.registerCommand("resume-all", {
    description: "Resume a session from any project directory",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (args.trim().length > 0) {
        ctx.ui.notify("Usage: /resume-all", "warning");
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify("/resume-all requires interactive UI.", "warning");
        return;
      }

      const mode = (ctx as ExtensionCommandContext & { mode?: string }).mode;
      const loaders = createSessionLoaders(ctx, resolveAgentDir?.(ctx));
      const selected = mode === "tui"
        ? await selectSessionWithSelector(ctx, loaders)
        : await selectSessionWithPicker(ctx, loaders.listAll);
      if (!selected) return;

      const sdkResumeDir = getSdkResumeDir(loaders.sdkSessionsDir, selected, ctx.cwd);
      const result = await withSdkResumeDir(ctx.sessionManager, sdkResumeDir, () => ctx.switchSession(selected.path, {
        withSession: async (nextCtx) => {
          nextCtx.ui.notify("Resumed session", "info");
        },
      }));
      if (result.cancelled) {
        ctx.ui.notify("Resume cancelled.", "info");
      }
    },
  });
}
