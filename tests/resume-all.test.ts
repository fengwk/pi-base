import fs from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rmdir, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentSessionRuntime,
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SessionSelectorComponent,
  type AgentSession,
  type CreateAgentSessionRuntimeFactory,
  type ExtensionFactory,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import piBaseExtension from "../index.js";
import { formatResumeAllChoice, registerResumeAllCommand } from "../src/resume-all.js";
import { createTempWorkspace, createToolRegistry } from "./helpers.js";

const ORIGINAL_LIST_ALL = SessionManager.listAll;
const originalOpen = SessionManager.open;
const originalFork = SessionManager.forkFrom;
const originalSwitch = AgentSessionRuntime.prototype.switchSession;

function expectHostRestored() {
  expect(SessionManager.open).toBe(originalOpen);
  expect(SessionManager.forkFrom).toBe(originalFork);
  expect(AgentSessionRuntime.prototype.switchSession).toBe(originalSwitch);
}

afterEach(() => {
  (SessionManager as unknown as { listAll: typeof ORIGINAL_LIST_ALL }).listAll = ORIGINAL_LIST_ALL;
});

async function withTempAgentDir<T>(run: (agentDir: string) => Promise<T> | T): Promise<T> {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await createTempWorkspace();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await run(agentDir);
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
  }
}

async function waitFor(check: () => boolean, timeoutMs: number = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for session selector state");
}

function appendConversation(session: SessionManager, name: string, userText: string, timestamp = Date.now()): string {
  session.appendMessage({
    role: "user",
    timestamp,
    content: [{ type: "text", text: userText }],
  } as any);
  session.appendMessage({
    role: "assistant",
    timestamp,
    content: [{ type: "text", text: `reply to ${userText}` }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  } as any);
  session.appendSessionInfo(name);
  return session.getSessionFile()!;
}

function runtimeFactory(modelRuntime: ModelRuntime, hooks: ExtensionFactory): CreateAgentSessionRuntimeFactory {
  return async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd, agentDir, modelRuntime,
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: [piBaseExtension, hooks] },
    });
    const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
    return { ...result, services, diagnostics: services.diagnostics };
  };
}

describe("resume-all command", () => {
  it("formats picker labels with title fallback, whitespace folding, and bounded titles", () => {
    // Intent: labels are map keys in the non-TUI picker, so their title fallback and length must
    // remain predictable even when persisted session metadata is blank or contains noisy spacing.
    const makeChoice = (overrides: Record<string, unknown>) => formatResumeAllChoice({
      path: "/tmp/session.jsonl",
      cwd: "/tmp/project",
      ...overrides,
    } as any);
    const titleOf = (label: string) => label.split(" — ", 1)[0]!;

    expect(makeChoice({ name: "  Named\n\tSession  ", firstMessage: "ignored" }))
      .toBe("Named Session — /tmp/project — /tmp/session.jsonl");
    expect(titleOf(makeChoice({ name: " ", firstMessage: "first message" }))).toBe("first message");
    expect(titleOf(makeChoice({ name: " ", firstMessage: "" }))).toBe("(no messages)");

    const longTitle = titleOf(makeChoice({ name: "x".repeat(80) }));
    expect(longTitle).toHaveLength(60);
    expect(longTitle.endsWith("…")).toBe(true);
  });

  it("uses the built-in session selector UI in TUI mode and switches to the selected session", async () => {
    await withTempAgentDir(async () => {
      const rootA = await createTempWorkspace();
      const rootB = await createTempWorkspace();
      await mkdir(rootA, { recursive: true });
      await mkdir(rootB, { recursive: true });

      appendConversation(SessionManager.create(rootA), "Current project", "work on alpha");
      const sessionB = appendConversation(SessionManager.create(rootB), "Other project", "work on beta");

      let selectCalled = false;
      let renderedLines: readonly string[] = [];
      const switched: string[] = [];
      const registry = createToolRegistry({ hasUI: true, cwd: rootA });
      registry.setUI({
        select: async () => {
          selectCalled = true;
          return undefined;
        },
        custom: async (factory) =>
          new Promise(async (finish) => {
            const component = await factory(
              { requestRender() {} },
              {},
              { matches: () => false },
              finish,
            );
            expect(component).toBeInstanceOf(SessionSelectorComponent);

            const selector = component as SessionSelectorComponent;
            const selectorState = selector as unknown as { scope?: string; sortMode?: string };
            // The session loader can publish either project first while scanning.
            await waitFor(() => {
              renderedLines = selector.render(160);
              return (
                selectorState.scope === "all" &&
                selectorState.sortMode === "recent" &&
                renderedLines.some((line) => line.includes("Resume Session (All)")) &&
                renderedLines.some((line) => line.includes("Current project")) &&
                renderedLines.some((line) => line.includes("Other project"))
              );
            });

            expect(renderedLines.length).toBeLessThanOrEqual(20);
            expect(renderedLines.some((line) => line.includes("Current project"))).toBe(true);
            expect(renderedLines.some((line) => line.includes("Other project"))).toBe(true);
            expect(selectorState.scope).toBe("all");
            expect(selectorState.sortMode).toBe("recent");

            selector.getSessionList().onSelect?.(sessionB);
          }),
      });

      piBaseExtension(registry.pi as any);
      await registry.runCommand("resume-all", "", {
        cwd: rootA,
        mode: "tui",
        switchSession: async (sessionPath: string, options?: { withSession?: (ctx: any) => Promise<void> }) => {
          switched.push(sessionPath);
          if (options?.withSession) {
            await options.withSession({
              ui: {
                notify() {},
              },
            });
          }
          return { cancelled: false };
        },
      });

      expect(selectCalled).toBe(false);
      expect(switched).toEqual([sessionB]);
    });
  });

  it("lists saved default-profile history from a real --no-session manager", async () => {
    // Native default-profile discovery also finds history in nonstandard subdirectories.
    await withTempAgentDir(async (agentDir) => {
      const cwd = await createTempWorkspace();
      const otherCwd = await createTempWorkspace();
      const historyDir = join(agentDir, "sessions", "archive");
      await mkdir(historyDir, { recursive: true });
      const saved = appendConversation(SessionManager.create(otherCwd, historyDir), "Saved project", "saved history");
      const sessionManager = SessionManager.inMemory(cwd);
      expect(sessionManager.getSessionDir()).toBe("");
      const registry = createToolRegistry({ hasUI: true, cwd });
      const labels: string[] = [];
      registry.setUI({ select: async (_title, items) => {
        labels.push(...items);
        return undefined;
      } });
      piBaseExtension(registry.pi as any);

      await registry.runCommand("resume-all", "", { mode: "rpc", sessionManager });

      expect(labels).toEqual([`Saved project — ${otherCwd} — ${saved}`]);
    });
  });

  it.each([true, false])("uses the SDK profile in both TUI scopes (has current history: %s)", async (hasCurrent) => {
    // Bind a real SDK profile with a real in-memory manager. The command cwd is deliberately
    // different, and the process-default profile must neither leak into the picker nor be created.
    await withTempAgentDir(async (defaultAgentDir) => {
      const agentDir = await createTempWorkspace();
      const cwd = join(agentDir, "current");
      const otherCwd = join(agentDir, "other");
      await Promise.all([mkdir(cwd), mkdir(otherCwd)]);
      const { session: other } = await createAgentSession({ cwd: otherCwd, agentDir });
      const otherFile = appendConversation(other.sessionManager, "SDK other", "other history");
      other.dispose();
      if (hasCurrent) {
        const { session: current } = await createAgentSession({ cwd, agentDir });
        appendConversation(current.sessionManager, "SDK current", "current history");
        current.dispose();
        const outside = appendConversation(SessionManager.create(cwd), "Process default", "outside profile");
        await symlink(dirname(outside), join(agentDir, "sessions", "--outside--"), "junction");
      }

      const sessionManager = SessionManager.inMemory(cwd);
      expect(sessionManager.getSessionDir()).toBe("");
      const registry = createToolRegistry({ hasUI: true, cwd: otherCwd });
      registry.setUI({ custom: async (factory) => {
        const selector = await factory(
          { requestRender() {} }, {}, { matches: () => false }, () => {},
        ) as SessionSelectorComponent;
        const renderLoaded = async (scope: string) => {
          let lines: readonly string[] = [];
          await waitFor(() => {
            lines = selector.render(160);
            return lines.some((line) => line.includes(`Resume Session (${scope})`) && !line.includes("Loading"));
          });
          return lines.join("\n");
        };
        const all = await renderLoaded("All");
        expect(all).toContain("SDK other");
        expect(all.includes("SDK current")).toBe(hasCurrent);
        expect(all).not.toContain("Process default");

        selector.getSessionList().onToggleScope?.();
        const current = await renderLoaded("Current Folder");
        expect(current).toContain(hasCurrent ? "SDK current" : "No sessions in current folder");
        expect(current).not.toContain("SDK other");
        expect(current).not.toContain("Process default");
        expect(current).not.toContain("Failed to load sessions");
        return undefined;
      } });
      piBaseExtension(registry.pi as any);
      const { session: sdk } = await createAgentSession({ cwd, agentDir, sessionManager });
      try {
        await sdk.bindExtensions({});
        await registry.runCommand("resume-all", "", { mode: "tui", sessionManager });
        if (!hasCurrent) {
          await expect(lstat(join(defaultAgentDir, "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
          expect(await readdir(join(agentDir, "sessions"))).toEqual([basename(dirname(otherFile))]);
        }
      } finally {
        sdk.dispose();
      }
    });
  });

  it("lists only the SDK agent's projects in host activity order in RPC mode", async () => {
    // The real Pi writer puts A and B in sibling directories, with B active more recently despite being written first.
    const agentDir = await createTempWorkspace();
    const rootA = join(agentDir, "a");
    const rootB = join(agentDir, "b");
    await Promise.all([mkdir(rootA), mkdir(rootB)]);
    const { session: sdkB } = await createAgentSession({ cwd: rootB, agentDir });
    const sessionB = appendConversation(sdkB.sessionManager, "SDK B", "beta", 2000);
    sdkB.dispose();
    const registry = createToolRegistry({ hasUI: true, cwd: rootA });
    piBaseExtension(registry.pi as any);
    const { session: sdkA } = await createAgentSession({ cwd: rootA, agentDir });
    await sdkA.bindExtensions({});
    const sessionA = sdkA.sessionManager;
    const fileA = appendConversation(sessionA, "SDK A", "alpha", 1000);
    await Promise.all([utimes(fileA, 20, 20), utimes(sessionB, 10, 10)]);
    const defaultFile = appendConversation(SessionManager.create(rootA), "Process default", "not SDK", 3000);
    await symlink(dirname(defaultFile), join(agentDir, "sessions", "--outside--"), "junction");
    const labels: string[] = [];
    const switched: string[] = [];
    registry.setUI({ select: async (_title, items) => {
      labels.push(...items);
      return items[0];
    } });
    try {
      await registry.runCommand("resume-all", "", {
        mode: "rpc",
        sessionManager: sessionA,
        switchSession: async (path: string) => {
          switched.push(path);
          return { cancelled: false };
        },
      });
    } finally {
      sdkA.dispose();
    }

    expect(labels).toEqual([
      `SDK B — ${rootB} — ${sessionB}`,
      `SDK A — ${rootA} — ${fileA}`,
    ]);
    expect(switched).toEqual([sessionB]);
  });

  it.each<{
    name: string;
    inMemory?: boolean;
    recovery?: "continue" | "fork";
    format?: "file URL" | "home shorthand" | "relative path";
    restoreInHook?: boolean;
  }>([
    { name: "an in-memory resume", inMemory: true },
    { name: "a persisted resume" },
    { name: "continuing in the current cwd", recovery: "continue" },
    { name: "forking into the current cwd", recovery: "fork" },
    { name: "a file URL import", format: "file URL" },
    { name: "a home shorthand import", format: "home shorthand" },
    { name: "a relative path import", format: "relative path" },
    { name: "a hook reads storage before restoring the target cwd", restoreInHook: true },
  ])("keeps SDK history and new writes after $name", async ({ inMemory, recovery, format, restoreInHook }) => {
    // Intent: the effective cwd at the native open, not the picker or a hook, determines future storage.
    await withTempAgentDir(async (defaultAgentDir) => {
      const agentDir = await createTempWorkspace();
      const cwd = join(agentDir, "a");
      const otherCwd = format === "home shorthand" ? await mkdtemp(join(homedir(), "sdk-resume-")) : join(agentDir, "project b");
      await Promise.all([mkdir(cwd), mkdir(otherCwd, { recursive: true })]);
      const rawCwd = format ? {
        "file URL": pathToFileURL(otherCwd).href,
        "home shorthand": `~/${basename(otherCwd)}`,
        "relative path": ".",
      }[format] : otherCwd;
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false,
      });
      const { session: sdkA } = await createAgentSession({ cwd, agentDir, modelRuntime });
      const fileA = appendConversation(sdkA.sessionManager, "SDK A", "offline alpha");
      const outgoing = inMemory ? SessionManager.inMemory(cwd) : sdkA.sessionManager;
      const originalDir = outgoing.getCustomSessionDir();
      sdkA.dispose();
      const outside = appendConversation(SessionManager.create(otherCwd), "Default profile", "unrelated");
      const resumedDirs: string[] = [];
      const probeDir = join(agentDir, "independent");
      let startupDir: string | undefined;
      let beforeResume = async () => ({ cancel: false });
      const createRuntime = runtimeFactory(modelRuntime, (pi) => {
        pi.on("session_before_switch", (event) => event.reason === "resume" ? beforeResume() : undefined);
        pi.on("session_start", (event, ctx) => {
          if (event.reason !== "resume") return;
          resumedDirs.push(ctx.sessionManager.getSessionDir());
          if (restoreInHook) startupDir = SessionManager.open(fileB, probeDir).getSessionDir();
        });
      });
      let fileB: string;
      if (!format) {
        const { session: sdkB } = await createAgentSession({ cwd: otherCwd, agentDir, modelRuntime });
        fileB = appendConversation(sdkB.sessionManager, "SDK B", "offline beta");
        sdkB.dispose();
      } else {
        // The actual importer accepts these cwd encodings and preserves them in the stored JSONL.
        const portable = SessionManager.inMemory(otherCwd);
        portable.appendMessage({ role: "user", content: [{ type: "text", text: "offline imported beta" }], timestamp: Date.now() });
        portable.appendSessionInfo("SDK B");
        const source = join(agentDir, "portable.jsonl");
        const entries = [{ ...portable.getHeader(), cwd: rawCwd }, ...portable.getEntries()];
        await writeFile(source, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
        // Import into A so the selected file's parent cannot stand in for B's write directory.
        const importer = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: outgoing });
        try {
          expect(await importer.importFromJsonl(source, format === "relative path" ? otherCwd : undefined)).toEqual({ cancelled: false });
          expect(importer.cwd).toBe(otherCwd);
          expect(importer.session.sessionManager.getHeader()?.cwd).toBe(rawCwd);
          fileB = importer.session.sessionManager.getSessionFile()!;
          expect(dirname(fileB)).toBe(dirname(fileA));
        } finally {
          await importer.dispose();
        }
      }
      if (recovery || restoreInHook) await rmdir(otherCwd);
      // Use Pi's project directory name without creating B's storage just to calculate a path.
      const expectedDir = recovery ? dirname(fileA) : join(agentDir, "sessions", basename(dirname(outside)));
      beforeResume = async () => ({ cancel: true });
      const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: outgoing });
      const useTui = Boolean(recovery || format === "file URL");
      const seen: string[][] = [];
      let choose = true;
      // Use Pi's actual recovery code; only the terminal rendering and user choice are supplied here.
      const interactive = InteractiveMode.prototype as unknown as {
        handleResumeSession: typeof runtime.switchSession;
        switchToForkedSession: unknown;
      };
      const recoveryChoices: string[] = [];
      const interactiveHost = {
        runtimeHost: runtime,
        get sessionManager() { return runtime.session.sessionManager; },
        clearStatusIndicator() {},
        showStatus() {},
        createProjectTrustContext() {},
        handleFatalRuntimeError(_message: string, error: unknown) { throw error; },
        async promptForMissingSessionCwd(error: { issue: { fallbackCwd: string } }) {
          recoveryChoices.push(error.issue.fallbackCwd);
          // Pi already chose A. Restoring B while the prompt is open must not redirect
          // either the continue retry or the fork's first write.
          await mkdir(otherCwd);
          return recovery;
        },
        switchToForkedSession: interactive.switchToForkedSession,
      };
      const custom: ExtensionUIContext["custom"] = (factory) => new Promise((done, reject) => {
        void (async () => {
          const component = await factory({ requestRender() {} } as never, {} as never, { matches: () => false } as never, done);
          expect(component).toBeInstanceOf(SessionSelectorComponent);
          const selector = component as SessionSelectorComponent;
          let lines: readonly string[] = [];
          await waitFor(() => {
            lines = selector.render(160);
            return lines.some((line) => line.includes("Resume Session (All)") && !line.includes("Loading"));
          });
          seen.push([...lines]);
          if (choose) {
            expect(lines.join("\n")).toContain("SDK B");
            selector.getSessionList().onSelect!(fileB);
          } else {
            selector.getSessionList().onCancel!();
          }
        })().catch(reject);
      });
      const bind = async (session: AgentSession) => session.bindExtensions({
        mode: useTui ? "tui" : "rpc",
        uiContext: { ...session.extensionRunner.getUIContext(), custom, select: async (_title, items) => {
          seen.push([...items]);
          return choose ? items.find((item) => item.startsWith("SDK B —")) : undefined;
        } },
        commandContextActions: {
          waitForIdle: () => session.waitForIdle(),
          newSession: (options) => runtime.newSession(options),
          fork: (entryId, options) => runtime.fork(entryId, options),
          navigateTree: (entryId, options) => session.navigateTree(entryId, options),
          switchSession: (path, options) => recovery
            ? interactive.handleResumeSession.call(interactiveHost, path, options)
            : runtime.switchSession(path, options),
          reload: () => session.reload(),
        },
      });
      const resume = async () => {
        const runner = runtime.session.extensionRunner;
        await runner.getCommand("resume-all")!.handler("", runner.createCommandContext());
      };
      runtime.setRebindSession(bind);
      const processCwd = format === "relative path" ? vi.spyOn(process, "cwd").mockReturnValue(cwd) : undefined;
      try {
        await bind(runtime.session);
        // Cancellation must leave the outgoing storage policy untouched.
        await resume();
        expect(runtime.session.sessionManager).toBe(outgoing);
        expect(outgoing.getCustomSessionDir()).toBe(originalDir);
        expect(Object.hasOwn(outgoing, "getCustomSessionDir")).toBe(false);

        let hookDir: string | undefined;
        beforeResume = async () => {
          if (restoreInHook) {
            runtime.session.sessionManager.getCustomSessionDir();
            await mkdir(otherCwd);
            // Intent: another extension may inspect the same file inside a before-switch hook.
            hookDir = SessionManager.open(fileB, probeDir).getSessionDir();
          }
          // Pi opens the file after this hook: "." now means B, not A as it did during the preview.
          processCwd?.mockReturnValue(otherCwd);
          return { cancel: false };
        };
        await resume();
        if (restoreInHook) expect([hookDir, startupDir]).toEqual([probeDir, probeDir]);
        expectHostRestored();
        expect(runtime.cwd).toBe(recovery ? cwd : otherCwd);
        expect(recoveryChoices).toEqual(recovery ? [cwd] : []);
        const resumedFile = runtime.session.sessionManager.getSessionFile()!;
        if (recovery === "fork") {
          expect(resumedFile).not.toBe(fileB);
          expect(dirname(resumedFile)).toBe(expectedDir);
          expect(runtime.session.sessionManager.getHeader()?.parentSession).toBe(fileB);
        } else {
          expect(resumedFile).toBe(fileB);
        }
        expect(outgoing.getCustomSessionDir()).toBe(originalDir);
        expect(Object.hasOwn(outgoing, "getCustomSessionDir")).toBe(false);
        expect(resumedDirs).toEqual([expectedDir]);
        expect(runtime.session.sessionManager.getCustomSessionDir()).toBe(expectedDir);

        choose = false;
        await resume();
        expect(seen).toHaveLength(3);
        if (format) await expect(lstat(expectedDir)).rejects.toMatchObject({ code: "ENOENT" });
        const history = seen[2].join("\n");
        if (useTui) {
          expect(history).toContain("SDK A");
          expect(history).toContain("SDK B");
        } else {
          expect(seen[2]).toHaveLength(2);
          expect(seen[2]).toEqual(expect.arrayContaining([
            `SDK A — ${cwd} — ${fileA}`,
            `SDK B — ${rawCwd} — ${fileB}`,
          ]));
        }
        expect(history).not.toContain("Default profile");
        expect(history).not.toContain(defaultAgentDir);

        await runtime.newSession();
        const newFile = appendConversation(runtime.session.sessionManager, "SDK new", "offline new history");
        expect(dirname(newFile)).toBe(expectedDir);
        expect((await lstat(newFile)).isFile()).toBe(true);
        if (recovery) expect(await readdir(dirname(fileB))).toEqual([basename(fileB)]);
        expect(await readdir(dirname(outside))).toEqual([basename(outside)]);
      } finally {
        processCwd?.mockRestore();
        await runtime.dispose();
      }
    });
  });

  it.each(["moved", "replaced", "new cwd", "linked directory", "fork prompt"] as const)("rechecks a selected file: %s", async (change) => {
    // Intent: a stale selection must not replace the current session or modify a different file.
    await withTempAgentDir(async () => {
      const agentDir = await createTempWorkspace();
      const [a, b, c] = ["a", "b", "c"].map(name => join(agentDir, name));
      await Promise.all([a, b, c].map(dir => mkdir(dir)));
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false,
      });
      const sdkManager = async (cwd: string) => {
        const { session } = await createAgentSession({ cwd, agentDir, modelRuntime });
        const manager = session.sessionManager;
        session.dispose();
        return manager;
      };
      const current = await sdkManager(a);
      const target = await sdkManager(b);
      const currentPath = appendConversation(current, "Current", "stay here");
      const path = appendConversation(target, "Target", "keep this history");
      if (change === "fork prompt") await rmdir(b);
      const original = await readFile(path, "utf8");
      const [header, ...entries] = original.split("\n");
      const changed = [
        JSON.stringify({ ...JSON.parse(header), ...(change === "new cwd" ? { cwd: c } : { id: current.getSessionId() }) }),
        ...entries,
      ].join("\n").trimEnd(); // Opening the replacement merely to check its ID would append a newline.
      let hookDir: string | undefined;
      const runtime = await createAgentSessionRuntime(runtimeFactory(modelRuntime, pi => {
        pi.on("session_before_switch", async (event) => {
          if (event.reason !== "resume" || change === "moved" || change === "fork prompt") return;
          if (change === "new cwd") hookDir = SessionManager.open(path, a).getSessionDir();
          if (change === "linked directory") {
            const outside = join(agentDir, "outside");
            await rename(dirname(path), outside);
            await symlink(outside, dirname(path), "junction");
          } else await writeFile(path, changed);
        });
      }), { cwd: a, agentDir, sessionManager: current });
      try {
        await runtime.session.bindExtensions({});
        const registry = createToolRegistry({ cwd: a, hasUI: true });
        registerResumeAllCommand(registry.pi, () => agentDir);
        registry.setUI({ select: async (_title, items) => {
          const choice = items.find(item => item.startsWith("Target —"));
          expect(choice).toBeDefined();
          if (change === "moved") await rename(path, path + ".moved");
          return choice;
        } });
        // Intent: stale files cancel even behind the TUI's fatal-error handler; SDKs can pre-bind the runtime.
        const fatal = vi.fn((_message: string, error: unknown) => { throw error; });
        const interactive = InteractiveMode.prototype as unknown as {
          handleResumeSession: typeof runtime.switchSession;
          switchToForkedSession: unknown;
        };
        const useRecovery = change === "replaced" || change === "fork prompt";
        const switchSession = vi.fn(useRecovery ? interactive.handleResumeSession.bind({
          runtimeHost: runtime, sessionManager: current, clearStatusIndicator() {}, handleFatalRuntimeError: fatal,
          switchToForkedSession: interactive.switchToForkedSession,
          // Intent: recheck after a prompt so Pi cannot fork a session the user never picked.
          async promptForMissingSessionCwd() { await writeFile(path, changed); return "fork"; },
        }) : runtime.switchSession.bind(runtime));
        const runner = runtime.session.extensionRunner;
        const emit = runner.emit;
        await registry.runCommand("resume-all", "", { cwd: a, mode: "rpc", sessionManager: current, switchSession });
        expect(fatal).not.toHaveBeenCalled();
        expect(runner.emit).toBe(emit);
        expectHostRestored();

        if (change === "new cwd") {
          expect(hookDir).toBe(a);
          expect(runtime.cwd).toBe(c);
          expect(runtime.session.sessionManager.getSessionId()).toBe(target.getSessionId());
          await runtime.newSession();
          const next = appendConversation(runtime.session.sessionManager, "Next", "saved in C");
          expect(dirname(next)).toBe((await sdkManager(c)).getSessionDir());
          expect((await lstat(next)).isFile()).toBe(true);
        } else {
          expect(runtime.session.sessionManager).toBe(current);
          expect(runtime.cwd).toBe(a);
          expect(registry.getNotifications()).toEqual([{ variant: "warning", message: expect.stringContaining(path) }]);
          if (change === "moved") {
            expect(switchSession).not.toHaveBeenCalled();
            await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
          } else {
            expect(switchSession).toHaveBeenCalledOnce();
            expect(await readFile(path, "utf8")).toBe(change === "linked directory" ? original : changed);
            if (change === "fork prompt") expect(await readdir(dirname(currentPath))).toEqual([basename(currentPath)]);
          }
        }
      } finally {
        await runtime.dispose();
      }
    });
  });

  it("limits switch guards to overlapping commands and restores them even on errors", async () => {
    // Intent: commands on distinct managers can overlap, but a stale row cannot slip through after one exits.
    const cwd = await createTempWorkspace();
    const flat = join(cwd, "sessions");
    const current = SessionManager.create(cwd, flat);
    const other = SessionManager.create(cwd, flat);
    const path = appendConversation(current, "Picked", "offline");
    const registry = createToolRegistry({ cwd, hasUI: true, ui: { select: (_title, items) => items[0] } });
    registerResumeAllCommand(registry.pi);
    expectHostRestored();
    const run = (sessionManager: SessionManager, switchSession: () => Promise<{ cancelled: boolean }>) =>
      registry.runCommand("resume-all", "", { mode: "rpc", sessionManager, switchSession });
    const failure = new Error("host failure");
    const broken = async () => { throw failure; };
    await run(current, async () => {
      await expect(run(current, broken)).rejects.toThrow("already in progress");
      await expect(run(other, broken)).rejects.toBe(failure);
      await rename(path, `${path}.moved`);
      SessionManager.open(path);
      throw new Error("stale selection was accepted");
    });
    expect(registry.getNotifications()).toEqual([{ variant: "warning", message: expect.stringContaining(path) }]);
    expectHostRestored();
    await rename(`${path}.moved`, path);
    await expect(run(current, broken)).rejects.toBe(failure);
    expectHostRestored();
  });

  it("bounds read-only header checks without breaking UTF-8 or malformed prefixes", async () => {
    // Intent: a changed file can have an arbitrarily long line, but a split character in a real header is valid.
    const cwd = await createTempWorkspace();
    const current = SessionManager.create(cwd, join(cwd, "sessions"));
    const path = appendConversation(current, "Picked", "offline");
    const original = await readFile(path, "utf8");
    const prefix = "bad\n\n";
    const padded = JSON.stringify({ padding: "x".repeat(4095 - Buffer.byteLength(prefix + '{"padding":"')) + "界", ...current.getHeader() });
    const registry = createToolRegistry({ cwd, hasUI: true });
    registerResumeAllCommand(registry.pi);
    const switchSession = vi.fn(async () => ({ cancelled: true }));
    for (const padding of [prefix, " ".repeat(1024 * 1024)]) {
      registry.setUI({ select: async (_title, items) => {
        await writeFile(path, padding + padded);
        return items[0];
      } });
      await registry.runCommand("resume-all", "", { mode: "rpc", sessionManager: current, switchSession });
      expect(await readFile(path, "utf8")).toBe(padding + padded);
      await writeFile(path, original);
    }
    expect(switchSession).toHaveBeenCalledOnce();
    expect(registry.getNotifications().at(-1)).toMatchObject({ variant: "warning", message: expect.stringContaining(path) });
  });

  it.each([true, false])("keeps a flat directory isolated (known agentDir: %s)", async (knownAgentDir) => {
    // Even a default-looking directory name must not widen an unverified layout.
    const agentDir = await createTempWorkspace();
    const root = join(agentDir, "project");
    const flatDir = join(agentDir, "explicit", "sessions", "--project--");
    await mkdir(flatDir, { recursive: true });
    const current = SessionManager.create(root, flatDir);
    const flat = appendConversation(current, "Flat", "current");
    const otherCwd = join(agentDir, "other");
    const flatOther = appendConversation(SessionManager.create(otherCwd, flatDir), "Flat other cwd", "also here");
    const siblingDir = join(agentDir, "explicit", "sessions", "--other--");
    await mkdir(siblingDir);
    appendConversation(SessionManager.create(otherCwd, siblingDir), "Sibling", "outside flat");

    const registry = createToolRegistry({ hasUI: true, cwd: root });
    const labels: string[] = [];
    registry.setUI({ select: async (_title, items) => {
      labels.push(...items);
      return undefined;
    } });
    piBaseExtension(registry.pi as any, knownAgentDir ? { contextFilePolicy: { agentDir } } : undefined);
    await registry.runCommand("resume-all", "", { mode: "rpc", sessionManager: current });

    expect(labels.sort()).toEqual([
      `Flat — ${root} — ${flat}`,
      `Flat other cwd — ${otherCwd} — ${flatOther}`,
    ].sort());
  });

  it("requires bare /resume-all without arguments", async () => {
    const registry = createToolRegistry({ hasUI: true });
    piBaseExtension(registry.pi as any);

    await registry.runCommand("resume-all", "extra", {});

    expect(registry.getNotifications()).toContainEqual({ message: "Usage: /resume-all", variant: "warning" });
  });

  it("uses a picker outside TUI mode and reports cancelled switches", async () => {
    // Intent: non-TUI interactive contexts use a plain select picker; selected
    // labels must resolve back to the underlying session path.
    const root = await createTempWorkspace();
    const flat = join(root, "sessions");
    const current = SessionManager.create(root, flat);
    appendConversation(current, "Alpha Session", "alpha");
    const selectedPath = appendConversation(SessionManager.create(join(root, "other"), flat), "Beta Session", "beta");

    const selectedLabels: string[] = [];
    const switched: string[] = [];
    const registry = createToolRegistry({ hasUI: true, cwd: root });
    registry.setUI({
      select: async (_title, items) => {
        selectedLabels.push(...items);
        return items.find((item) => item.includes("Beta Session"));
      },
    });
    piBaseExtension(registry.pi as any);

    await registry.runCommand("resume-all", "", {
      cwd: root,
      mode: "cli",
      sessionManager: current,
      switchSession: async (sessionPath: string) => {
        switched.push(sessionPath);
        return { cancelled: true };
      },
    });

    expect(selectedLabels.some((label) => label.includes("Alpha Session"))).toBe(true);
    expect(selectedLabels.some((label) => label.includes("Beta Session"))).toBe(true);
    expect(switched).toEqual([selectedPath]);
    expect(registry.getNotifications()).toContainEqual({ message: "Resume cancelled.", variant: "info" });
  });

  it("reports missing UI and empty session lists", async () => {
    // Intent: /resume-all should fail safely when it cannot present a picker or
    // when there are no sessions to resume.
    const root = await createTempWorkspace();
    const noUiRegistry = createToolRegistry({ hasUI: false, cwd: root });
    piBaseExtension(noUiRegistry.pi as any);

    await noUiRegistry.runCommand("resume-all", "", { cwd: root, hasUI: false });
    expect(noUiRegistry.getNotifications()).toContainEqual({ message: "/resume-all requires interactive UI.", variant: "warning" });

    (SessionManager as unknown as { listAll: typeof ORIGINAL_LIST_ALL }).listAll = (async () => []) as any;
    const emptyRegistry = createToolRegistry({ hasUI: true, cwd: root });
    piBaseExtension(emptyRegistry.pi as any);

    await emptyRegistry.runCommand("resume-all", "", { cwd: root, mode: "cli" });
    expect(emptyRegistry.getNotifications()).toContainEqual({ message: "No sessions found.", variant: "info" });
  });

  it("accepts a normal header without trailing newline and conservatively refuses mid-read shortening", async () => {
    // Intent: valid files without a trailing newline must still verify, whereas a file truncated
    // mid-read (premature EOF or post-read size drop) must be conservatively refused before open.
    const cwd = await createTempWorkspace();
    const flat = join(cwd, "sessions");
    const current = SessionManager.create(cwd, flat);
    const path = appendConversation(current, "Picked", "offline");
    const headerLine = JSON.stringify(current.getHeader());
    const registry = createToolRegistry({ cwd, hasUI: true });
    registerResumeAllCommand(registry.pi);

    // 1. Valid single-line header without trailing newline still passes verification.
    await writeFile(path, headerLine, "utf8");
    const switchOk = vi.fn(async () => ({ cancelled: true }));
    registry.setUI({ select: async (_title, items) => items[0] });
    await registry.runCommand("resume-all", "", { mode: "rpc", sessionManager: current, switchSession: switchOk });
    expect(switchOk).toHaveBeenCalledOnce();

    // 2. File truncated mid-read causing premature EOF before reaching initial fstat size.
    const padded = `${headerLine}\n${" ".repeat(8192)}`;
    await writeFile(path, padded, "utf8");
    const originalReadSync = fs.readSync;
    let firstRead = true;
    const readSpy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: fs.ReadPosition | null) => {
      if (firstRead) {
        firstRead = false;
        // Simulate concurrent truncation: file shrank to a shorter header-only snapshot without newline,
        // so the first chunk returns fewer bytes and the next read hits premature EOF.
        fs.truncateSync(path, headerLine.length);
        return originalReadSync(fd, buffer, offset, Math.min(length, headerLine.length), position);
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof fs.readSync);
    const switchShortened = vi.fn(async () => ({ cancelled: false }));
    try {
      await registry.runCommand("resume-all", "", { mode: "rpc", sessionManager: current, switchSession: switchShortened });
    } finally {
      readSpy.mockRestore();
    }
    expect(switchShortened).not.toHaveBeenCalled();
    expect(registry.getNotifications().at(-1)).toMatchObject({
      variant: "warning",
      message: expect.stringContaining("changed while it was being verified"),
    });

    // 3. File truncated mid-read after line 1 already had a newline: post-line fstat catches size drop.
    await writeFile(path, padded, "utf8");
    let shrinkAfterLine = true;
    const readSpy2 = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: fs.ReadPosition | null) => {
      const bytes = originalReadSync(fd, buffer, offset, length, position);
      if (shrinkAfterLine && bytes > headerLine.length) {
        shrinkAfterLine = false;
        fs.truncateSync(path, headerLine.length);
      }
      return bytes;
    }) as typeof fs.readSync);
    const switchShrunkAfterLine = vi.fn(async () => ({ cancelled: false }));
    try {
      await registry.runCommand("resume-all", "", { mode: "rpc", sessionManager: current, switchSession: switchShrunkAfterLine });
    } finally {
      readSpy2.mockRestore();
      await truncate(path, headerLine.length);
    }
    expect(switchShrunkAfterLine).not.toHaveBeenCalled();
    expect(registry.getNotifications().at(-1)).toMatchObject({
      variant: "warning",
      message: expect.stringContaining("changed while it was being verified"),
    });
  });
});
