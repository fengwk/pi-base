import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AgentSessionRuntime, SessionManager, type ExtensionCommandContext, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { getSessionRunner } from "./pi-session.js";

export interface ResumeSelection {
  path: string;
  id: string | undefined;
}

interface ResumeAttempt {
  manager: ExtensionCommandContext["sessionManager"];
  selected: ResumeSelection;
  sdkSessionsDir?: string;
  fork?: ResumeSelection;
  refusal?: Error;
}

// Pi's getDefaultSessionDir creates directories. Discovery and cancelled switches must not.
export function projectSessionDir(cwd: string, sessionsDir: string): string {
  return join(sessionsDir, `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

function storageDir(attempt: ResumeAttempt, cwd: string, hostDir?: string): string | undefined {
  if (!attempt.sdkSessionsDir) return hostDir;
  // Delegate file URLs, ~ and relative path normalization to the installed Pi version.
  const dir = projectSessionDir(SessionManager.inMemory(cwd).getCwd(), attempt.sdkSessionsDir);
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) {
    throw new Error(`SDK session directory is not a real directory: ${dir}`);
  }
  return dir;
}

// Match Pi's 1 MiB discovery budget. Opening a manager just to check the ID can repair or migrate a file.
const HEADER_LIMIT = 1024 * 1024;
const MID_READ_CHANGE_ERROR = "The session file changed while it was being verified. Reopen /resume-all.";

function assertNotShortened(fd: number, initialSize: number): void {
  const current = fs.fstatSync(fd);
  if (!current.isFile() || current.size < initialSize) {
    throw new Error(MID_READ_CHANGE_ERROR);
  }
}

function readHeader(path: string): SessionHeader | undefined {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) return undefined;
    const buffer = Buffer.allocUnsafe(Math.min(info.size, HEADER_LIMIT));
    let start = 0, end = 0;
    while (end < buffer.length) {
      const bytes = fs.readSync(fd, buffer, end, Math.min(4096, buffer.length - end), null);
      if (!bytes) throw new Error(MID_READ_CHANGE_ERROR);
      const chunk = buffer.subarray(end, end + bytes);
      for (let lf = chunk.indexOf(10); lf !== -1; lf = chunk.indexOf(10, lf + 1)) {
        // Decode only complete lines: a UTF-8 character may straddle two reads.
        const entry = parseLine(buffer.toString("utf8", start, end + lf));
        if (entry) {
          assertNotShortened(fd, info.size);
          return entry;
        }
        start = end + lf + 1;
      }
      end += bytes;
    }
    if (info.size > HEADER_LIMIT) throw new Error("Session header exceeds the 1 MiB scan limit.");
    assertNotShortened(fd, info.size);
    return parseLine(buffer.toString("utf8", start, end));
  } finally { fs.closeSync(fd); }
}

function parseLine(line: string): SessionHeader | undefined {
  // Like Pi, skip malformed lines, not a valid non-header entry.
  if (!line.trim()) return undefined;
  let entry: SessionHeader | null;
  try { entry = JSON.parse(line); } catch { return undefined; }
  if (!entry) return undefined;
  if (entry.type !== "session" || typeof entry.id !== "string") throw new Error("Invalid session header.");
  return entry;
}

function headerCwd(header: SessionHeader | null): string {
  return typeof header?.cwd === "string" ? header.cwd : "";
}

function verified<T>(attempt: ResumeAttempt, target: ResumeSelection, use: (storedCwd: string) => T): T {
  try {
    if (!target.id) throw new Error("Could not identify the selected row. Reopen /resume-all.");
    const root = attempt.sdkSessionsDir;
    if (root) {
      const dir = dirname(resolve(target.path));
      if (dirname(dir) !== root || !fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory() || !fs.lstatSync(target.path).isFile()) {
        throw new Error("The selected session is no longer a regular file in this SDK profile.");
      }
    }
    const header = readHeader(target.path);
    if (!header) throw new Error("The file no longer has a valid session header.");
    if (header.id !== target.id) throw new Error("The file now contains a different session.");
    return use(headerCwd(header));
  } catch (error) {
    const io = error as NodeJS.ErrnoException;
    const message = (io.code === "ENOENT" || io.code === "ENOTDIR") && io.path === target.path
      ? "The session file is no longer at this location."
      : error instanceof Error ? error.message : String(error);
    attempt.refusal = new Error(`Cannot resume ${target.path}: ${message}`, { cause: error });
    throw attempt.refusal;
  }
}

// Pi accepts only a path, runs asynchronous veto hooks, then opens (or creates!) the file before
// invalidating the outgoing context. Share these guards only while /resume-all switches overlap.
const GUARDS = Symbol.for("pi-base.resume-all.active");
const host = AgentSessionRuntime.prototype as AgentSessionRuntime & { [GUARDS]?: ReturnType<typeof installGuards> };

function installGuards() {
  const active = new Map<object, ResumeAttempt>();
  const scope = new AsyncLocalStorage<ResumeAttempt | undefined>();
  const current = () => {
    const attempt = scope.getStore();
    return attempt && active.get(attempt.manager) === attempt ? attempt : undefined;
  };
  const { open, forkFrom } = SessionManager;
  const { switchSession } = host;
  const checkedOpen: typeof open = function (this: typeof SessionManager, ...args) {
    const attempt = current();
    const [path, hostDir, override] = args;
    const target = attempt?.selected.path === path ? attempt.selected : attempt?.fork;
    if (!attempt || target?.path !== path) return open.apply(this, args);
    // The native open runs in the continuation after Pi's async veto hooks. End its scope here,
    // before teardown and session_start. A missing-cwd retry runs in the caller's separate scope.
    scope.enterWith(undefined);
    return verified(attempt, target, storedCwd => {
      const cwd = override ?? storedCwd;
      const dir = storageDir(attempt, cwd, hostDir);
      const manager = open.call(this, path, dir, cwd);
      if (manager.getSessionId() !== target.id || headerCwd(manager.getHeader()) !== storedCwd) {
        throw new Error("The session changed while it was being opened. Reopen /resume-all.");
      }
      return manager;
    });
  };
  const checkedFork: typeof forkFrom = function (this: typeof SessionManager, ...args) {
    const attempt = current();
    const [path, cwd, hostDir, options] = args;
    if (!attempt || attempt.selected.path !== path) return forkFrom.apply(this, args);
    // The user may have waited at Pi's missing-cwd prompt. Verify again before the first fork write.
    return verified(attempt, attempt.selected, () => {
      const dir = storageDir(attempt, cwd, hostDir);
      const fork = forkFrom.call(this, path, cwd, dir, options);
      const forkPath = fork.getSessionFile();
      if (forkPath) attempt.fork = { path: forkPath, id: fork.getSessionId() };
      return fork;
    });
  };
  const checkedSwitch: typeof switchSession = async function (this: AgentSessionRuntime, ...args) {
    const attempt = current();
    if (!attempt) return switchSession.apply(this, args);
    const [path] = args;
    if (this.session.sessionManager !== attempt.manager || (path !== attempt.selected.path && path !== attempt.fork?.path)) {
      return scope.exit(() => switchSession.apply(this, args));
    }
    try {
      return await switchSession.apply(this, args);
    } catch (error) {
      // Pi treats an initial TUI switch failure as fatal. A fork retry already propagates errors
      // to the command; cancelling it would make Pi delete a possibly replaced fork file.
      if (path === attempt.selected.path && attempt.refusal && error === attempt.refusal) return { cancelled: true };
      throw error;
    }
  };
  SessionManager.open = checkedOpen;
  SessionManager.forkFrom = checkedFork;
  host.switchSession = checkedSwitch;
  return {
    active, scope,
    restore() {
      if (SessionManager.open === checkedOpen) SessionManager.open = open;
      if (SessionManager.forkFrom === checkedFork) SessionManager.forkFrom = forkFrom;
      if (host.switchSession === checkedSwitch) host.switchSession = switchSession;
      delete host[GUARDS];
      scope.disable();
    },
  };
}

// Other extensions can read the same path in session_before_switch. Isolate them on this runner
// even when an SDK bound its runtime's switchSession before the command was invoked.
function isolateHooks(ctx: ExtensionCommandContext, scope: AsyncLocalStorage<ResumeAttempt | undefined>) {
  const runner = getSessionRunner(ctx);
  if (!runner) return;
  const own = Object.getOwnPropertyDescriptor(runner, "emit");
  const emit = runner.emit.bind(runner);
  const outside: typeof emit = event => event.type === "session_before_switch" ? scope.exit(() => emit(event)) : emit(event);
  runner.emit = outside;
  return () => {
    if (runner.emit !== outside) return;
    if (own) Object.defineProperty(runner, "emit", own);
    else Reflect.deleteProperty(runner, "emit");
  };
}

export async function resumeSession(ctx: ExtensionCommandContext, selected: ResumeSelection, sdkSessionsDir?: string): Promise<void> {
  const manager = ctx.sessionManager;
  const guards = host[GUARDS] ??= installGuards();
  if (guards.active.has(manager)) throw new Error("A session switch is already in progress");
  const attempt: ResumeAttempt = { manager, selected, sdkSessionsDir };
  guards.active.set(manager, attempt);
  let restoreHooks: (() => void) | undefined;
  try {
    verified(attempt, selected, () => {});
    restoreHooks = isolateHooks(ctx, guards.scope);
    const result = await guards.scope.run(attempt, () => ctx.switchSession(selected.path, {
      withSession: async next => { next.ui.notify("Resumed session", "info"); },
    }));
    if (result.cancelled) {
      if (attempt.refusal) throw attempt.refusal;
      ctx.ui.notify("Resume cancelled.", "info");
    }
  } catch (error) {
    if (!attempt.refusal || error !== attempt.refusal) throw error;
    ctx.ui.notify(attempt.refusal.message, "warning");
  } finally {
    guards.active.delete(manager);
    if (!guards.active.size) guards.restore();
    restoreHooks?.();
  }
}
