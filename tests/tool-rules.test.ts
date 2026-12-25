import { describe, expect, it } from "vitest";
import {
  renderBuiltInToolRules,
  renderFileToolsOverShellRule,
  SHELL_BACKGROUND_GUIDANCE,
  sortToolNamesDeterministically,
} from "../src/tool-rules.js";

describe("built-in tool rules", () => {
  it("loads the shell background rule with calibrated 60s/300s thresholds and unified terminology", () => {
    expect(SHELL_BACKGROUND_GUIDANCE).toBe(
      "Run long-running `shell` commands with `background: true`: over ~60s, prefer background when independent work can proceed; over ~300s, use background unless there is a specific reason to run in the foreground—even if no independent work remains, end the turn so the user can interact or cancel.",
    );
  });

  it.each([
    [
      ["read", "grep", "find", "edit", "write", "shell"],
      "Use `read`, `grep`, `find`, `edit`, and `write` instead of `shell` commands, scripts, or redirection for reading, searching, creating, and editing files, except for bulk changes across many files.",
    ],
    [
      ["edit", "write", "shell"],
      "Use `edit` and `write` instead of `shell` commands, scripts, or redirection for creating and editing text files, except for bulk changes across many files.",
    ],
    [
      ["edit", "shell"],
      "Use `edit` instead of `shell` commands, scripts, or redirection for editing text files, except for bulk changes across many files.",
    ],
    [
      ["write", "shell"],
      "Use `write` instead of `shell` commands, scripts, or redirection for creating or overwriting text files, except for bulk changes across many files.",
    ],
    [
      ["read", "edit", "shell"],
      "Use `read` and `edit` instead of `shell` commands, scripts, or redirection for reading and editing files, except for bulk changes across many files.",
    ],
    [
      ["read", "write", "shell"],
      "Use `read` and `write` instead of `shell` commands, scripts, or redirection for reading and writing files, except for bulk changes across many files.",
    ],
    [
      ["read", "grep", "find", "shell"],
      "Use `read`, `grep`, and `find` instead of `shell` commands for reading and searching files.",
    ],
    [
      ["read", "shell"],
      "Use `read` instead of `shell` commands for reading files.",
    ],
    [
      ["grep", "shell"],
      "Use `grep` instead of `shell` commands for searching files.",
    ],
    [
      ["find", "shell"],
      "Use `find` instead of `shell` commands for finding files.",
    ],
    [
      ["grep", "find", "shell"],
      "Use `grep` and `find` instead of `shell` commands for searching files.",
    ],
    [
      ["read", "find", "shell"],
      "Use `read` and `find` instead of `shell` commands for reading and finding files.",
    ],
  ])("renders the exact file-tools rule for subset %j", (tools, expected) => {
    expect(renderFileToolsOverShellRule(new Set(tools))).toBe(expected);
  });

  it("omits file-tools and shell-background rules when prerequisites are absent", () => {
    expect(renderFileToolsOverShellRule(new Set(["shell"]))).toBeUndefined();
    expect(renderFileToolsOverShellRule(new Set(["read", "grep", "find", "edit", "write"]))).toBeUndefined();
    expect(renderBuiltInToolRules([])).toEqual([]);
    expect(renderBuiltInToolRules(["read", "grep", "find", "edit", "write"])).toEqual([]);
    expect(renderBuiltInToolRules(["shell"])).toEqual([SHELL_BACKGROUND_GUIDANCE]);
  });

  it("produces byte-identical rules regardless of declared tool ordering", () => {
    // Intent: tool list permutations must not perturb <rules> and invalidate prompt prefix caches.
    const first = renderBuiltInToolRules(["write", "shell", "find", "edit", "read", "grep"]);
    const second = renderBuiltInToolRules(["read", "grep", "find", "edit", "write", "shell"]);
    expect(first).toEqual(second);
    expect(first).toEqual([
      "Use `read`, `grep`, `find`, `edit`, and `write` instead of `shell` commands, scripts, or redirection for reading, searching, creating, and editing files, except for bulk changes across many files.",
      SHELL_BACKGROUND_GUIDANCE,
    ]);
  });

  it("sorts built-in tools in canonical order and external tools in ASCII code-point order", () => {
    expect(
      sortToolNamesDeterministically([
        "mcp_z",
        "shell",
        "mcp_A",
        "write",
        "mcp_a",
        "read",
        "job_cancel",
        "edit",
        "read",
        "task",
        "lsp_workspace_symbols",
        "grep",
        "find",
        "job_list",
      ]),
    ).toEqual([
      "read",
      "grep",
      "find",
      "edit",
      "write",
      "shell",
      "lsp_workspace_symbols",
      "task",
      "job_list",
      "job_cancel",
      "mcp_A",
      "mcp_a",
      "mcp_z",
    ]);
  });
});
