// Intent: delegated permission prompts name the public shell tool consistently.
import { describe, expect, it, vi } from "vitest";
import { DEPTH_ENTRY, ROOT_DEPTH, ROOT_SESSION_ENTRY, isRootSession, readDepth, readRootSessionId, rootSessionEntryData } from "../src/subagent/depth.js";
import {
  askSubagentPermissionHost,
  clearSubagentPermissionHost,
  hasSubagentPermissionHost,
  setSubagentPermissionHost,
} from "../src/subagent/permission-host.js";

interface Entry {
  type: string;
  customType?: string;
  data?: unknown;
}

function ctxWithEntries(entries: Entry[], sessionId = "root-session"): { sessionManager: { getEntries: () => Entry[]; getSessionId: () => string } } {
  return { sessionManager: { getEntries: () => entries, getSessionId: () => sessionId } };
}

describe("subagent depth", () => {
  it("defaults to root depth when no depth entry exists", () => {
    // Intent: a plain user session has no depth entry and must be treated as the root (1).
    const ctx = ctxWithEntries([{ type: "message" }, { type: "custom", customType: "other", data: {} }]);
    expect(readDepth(ctx as never)).toBe(ROOT_DEPTH);
    expect(isRootSession(ctx as never)).toBe(true);
  });

  it("reads the latest depth entry and treats deeper sessions as non-root", () => {
    // Intent: the most recent depth entry wins (mirrors agent-state's last-entry semantics).
    const ctx = ctxWithEntries([
      { type: "custom", customType: DEPTH_ENTRY, data: { depth: 2 } },
      { type: "custom", customType: DEPTH_ENTRY, data: { depth: 3 } },
    ]);
    expect(readDepth(ctx as never)).toBe(3);
    expect(isRootSession(ctx as never)).toBe(false);
  });

  it("ignores malformed depth values", () => {
    // Intent: corrupt/hand-edited entries must not crash or yield an impossible depth.
    const ctx = ctxWithEntries([{ type: "custom", customType: DEPTH_ENTRY, data: { depth: "nope" } }]);
    expect(readDepth(ctx as never)).toBe(ROOT_DEPTH);
  });

  it("defaults the root session id to the current session and restores persisted child roots", () => {
    const rootCtx = ctxWithEntries([], "root-1");
    expect(readRootSessionId(rootCtx as never)).toBe("root-1");

    const childCtx = ctxWithEntries([
      { type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData("root-2") },
      { type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData("root-3") },
    ], "child-1");
    expect(readRootSessionId(childCtx as never)).toBe("root-3");
  });

  it("ignores malformed root-session entries", () => {
    const ctx = ctxWithEntries([{ type: "custom", customType: ROOT_SESSION_ENTRY, data: { rootSessionId: 42 } }], "root-4");
    expect(readRootSessionId(ctx as never)).toBe("root-4");
  });
});

describe("subagent permission host", () => {
  it("returns null when no host is registered", async () => {
    // Intent: headless top-level (no UI host) must return null so the guard can safely block, not allow.
    clearSubagentPermissionHost();
    expect(hasSubagentPermissionHost()).toBe(false);
    await expect(askSubagentPermissionHost({ agentType: "w", depth: 2, rootSessionId: "root-a", prompt: "shell: rm -rf" })).resolves.toBeNull();
  });

  it("forwards to the registered root host and clears by identity", async () => {
    // Intent: subagent asks must reach only their owning root host; a stale root must not unregister a newer host.
    const hostA = vi.fn(async () => true);
    const hostB = vi.fn(async () => false);
    setSubagentPermissionHost("root-a", hostA);
    await expect(askSubagentPermissionHost({ agentType: "w", depth: 2, rootSessionId: "root-a", prompt: "shell: rm -rf" })).resolves.toBe(true);
    await expect(askSubagentPermissionHost({ agentType: "w", depth: 2, rootSessionId: "root-b", prompt: "shell: rm -rf" })).resolves.toBeNull();

    setSubagentPermissionHost("root-a", hostB);
    clearSubagentPermissionHost("root-a", hostA); // hostA is stale; must be a no-op
    expect(hasSubagentPermissionHost("root-a")).toBe(true);
    await expect(askSubagentPermissionHost({ agentType: "w", depth: 2, rootSessionId: "root-a", prompt: "shell: rm -rf" })).resolves.toBe(false);

    clearSubagentPermissionHost("root-a", hostB);
    expect(hasSubagentPermissionHost("root-a")).toBe(false);
  });
});
