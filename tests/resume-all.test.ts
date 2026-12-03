import { lstat, mkdir, mkdtemp, readdir, rmdir, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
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
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import piBaseExtension from "../index.js";
import { formatResumeAllChoice } from "../src/resume-all.js";
import { createTempWorkspace, createToolRegistry } from "./helpers.js";

const ORIGINAL_LIST_ALL = SessionManager.listAll;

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

  it.each([
    { mode: "in-memory", recovery: undefined, format: undefined },
    { mode: "persisted", recovery: undefined, format: undefined },
    { mode: "persisted", recovery: "continue", format: undefined },
    { mode: "persisted", recovery: "fork", format: undefined },
    { mode: "persisted", recovery: undefined, format: "file URL" },
    { mode: "persisted", recovery: undefined, format: "home shorthand" },
  ])("keeps SDK history and new writes after $mode resume (recovery: $recovery, import: $format)", async ({ mode, recovery, format }) => {
    await withTempAgentDir(async (defaultAgentDir) => {
      const agentDir = await createTempWorkspace();
      const cwd = join(agentDir, "a");
      const otherCwd = format === "home shorthand" ? await mkdtemp(join(homedir(), "sdk-resume-")) : join(agentDir, "project b");
      await Promise.all([mkdir(cwd), mkdir(otherCwd, { recursive: true })]);
      const rawCwd = format === "home shorthand" ? `~/${basename(otherCwd)}` : format ? pathToFileURL(otherCwd).href : otherCwd;
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false,
      });
      const { session: sdkA } = await createAgentSession({ cwd, agentDir, modelRuntime });
      const { session: sdkB } = await createAgentSession({ cwd: otherCwd, agentDir, modelRuntime });
      const fileA = appendConversation(sdkA.sessionManager, "SDK A", "offline alpha");
      const outgoing = mode === "in-memory" ? SessionManager.inMemory(cwd) : sdkA.sessionManager;
      const originalDir = outgoing.getCustomSessionDir();
      sdkA.dispose();
      const target = sdkB.sessionManager;
      sdkB.dispose();
      const outside = appendConversation(SessionManager.create(otherCwd), "Default profile", "unrelated");
      const resumedDirs: string[] = [];
      let rejectSwitch = false;
      const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
        const services = await createAgentSessionServices({
          cwd, agentDir, modelRuntime,
          resourceLoaderOptions: { noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: [
            piBaseExtension,
            (pi) => {
              pi.on("session_before_switch", (event) => ({ cancel: event.reason === "resume" && rejectSwitch }));
              pi.on("session_start", (event, ctx) => {
                if (event.reason === "resume") resumedDirs.push(ctx.sessionManager.getSessionDir());
              });
            },
          ] },
        });
        const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
        return { ...result, services, diagnostics: services.diagnostics };
      };
      let fileB: string;
      if (!format) {
        fileB = appendConversation(target, "SDK B", "offline beta");
      } else {
        // The actual importer accepts these cwd encodings and preserves them in the stored JSONL.
        const portable = SessionManager.inMemory(otherCwd);
        portable.appendMessage({ role: "user", content: [{ type: "text", text: "offline imported beta" }], timestamp: Date.now() });
        portable.appendSessionInfo("SDK B");
        const source = join(agentDir, "portable.jsonl");
        const entries = [{ ...portable.getHeader(), cwd: rawCwd }, ...portable.getEntries()];
        await writeFile(source, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
        const importer = await createAgentSessionRuntime(createRuntime, { cwd: otherCwd, agentDir, sessionManager: target });
        try {
          expect(await importer.importFromJsonl(source)).toEqual({ cancelled: false });
          expect(importer.cwd).toBe(otherCwd);
          expect(importer.session.sessionManager.getHeader()?.cwd).toBe(rawCwd);
          fileB = importer.session.sessionManager.getSessionFile()!;
          expect(dirname(fileB)).toBe(target.getSessionDir());
        } finally {
          await importer.dispose();
        }
      }
      if (recovery) await rmdir(otherCwd);
      const expectedDir = dirname(recovery ? fileA : fileB);
      rejectSwitch = true;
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
          // The host already selected the fallback. Recreating B while the prompt is open
          // must not change where its explicit continue-in-A retry writes.
          if (recovery === "continue") await mkdir(otherCwd);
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
      try {
        await bind(runtime.session);
        // Cancellation must leave the outgoing storage policy untouched.
        await resume();
        expect(runtime.session.sessionManager).toBe(outgoing);
        expect(outgoing.getCustomSessionDir()).toBe(originalDir);
        expect(Object.hasOwn(outgoing, "getCustomSessionDir")).toBe(false);

        rejectSwitch = false;
        await resume();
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
        if (recovery) expect(await readdir(dirname(fileB))).toEqual([basename(fileB)]);
        expect(await readdir(dirname(outside))).toEqual([basename(outside)]);
      } finally {
        await runtime.dispose();
      }
    });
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
    const selectedPath = join(root, "sessions", "b.jsonl");
    (SessionManager as unknown as { listAll: typeof ORIGINAL_LIST_ALL }).listAll = (async () => [
      { path: join(root, "sessions", "a.jsonl"), cwd: root, name: "Alpha Session", firstMessage: "alpha" },
      { path: selectedPath, cwd: join(root, "other"), name: "Beta Session", firstMessage: "beta" },
    ]) as any;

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
});
