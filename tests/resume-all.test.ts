import { mkdir, symlink, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession, SessionManager, SessionSelectorComponent } from "@earendil-works/pi-coding-agent";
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
