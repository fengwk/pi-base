// Intent: prompt, schema, and description lookup expose shell as the model-visible tool name.
import { describe, expect, it } from "vitest";
import { describeShellFor, loadBashDescription, loadBashPromptSnippet } from "../src/bash-renderer-core.js";
import { editSchema } from "../src/schemas/edit.js";
import { findSchema } from "../src/schemas/find.js";
import { grepSchema } from "../src/schemas/grep.js";
import { lspGotoDefinitionSchema, lspJavaDecompileSchema, lspWorkspaceSymbolsSchema } from "../src/schemas/lsp.js";
import { readSchema } from "../src/schemas/read.js";
import { writeSchema } from "../src/schemas/write.js";
import { taskSchema } from "../src/subagent/schema.js";
import { loadToolDescription, renderBaseToolGuide } from "../src/tool-prompt.js";

function descriptionOf(schema: unknown): string | undefined {
  return (schema as { description?: string }).description;
}

describe("tool prompt loading", () => {
  it("renders one purpose per available guide tool and no guide for unrelated tools", () => {
    const guide = renderBaseToolGuide(["read", "find", "grep", "edit", "write", "task"]);
    expect(guide.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      expect.stringMatching(/`read`.*files and directories/),
      expect.stringMatching(/`find`.*path pattern/),
      expect.stringMatching(/`grep`.*file contents/),
      expect.stringMatching(/`edit`.*localized changes/),
      expect.stringMatching(/`write`.*new files.*whole-file replacements/),
    ]);
    expect(guide).not.toMatch(/\$\{[^}]*\}/);
    expect(renderBaseToolGuide(["task"])).toBe("");
  });

  it.each([["grep", "write"], ["read", "edit"]])("names only available tools (%s, %s)", (first, second) => {
    const guide = renderBaseToolGuide([first, second]);
    expect(Array.from(guide.matchAll(/`([^`]+)`/g), ([, name]) => name)).toEqual([first, second]);
  });

  it("substitutes every shell placeholder in both the description and the snippet", () => {
    // Intent: loadToolDescription wraps each key as `${key}`, so callers must pass bare names.
    // Passing pre-wrapped `${shell}` keys silently leaves raw placeholders in model-visible text.
    const description = loadBashDescription();
    const shell = describeShellFor({ platform: process.platform, shellPath: process.env.SHELL });
    expect(description).not.toMatch(/\$\{[^}]*\}/);
    expect(description).toContain(`Shell: ${shell}`);
    expect(description).not.toContain("- OS:");
    expect(description).not.toContain("- Note:");
    expect(description).not.toContain("WSL environment.");
    expect(description).not.toContain("Windows files may be accessible under /mnt/<drive>");
    expect(description).not.toContain("Windows commands may be invocable from WSL");
    expect(loadBashPromptSnippet()).not.toMatch(/\$\{[^}]*\}/);
  });

  it("replaces named placeholders in tool descriptions", () => {
    // Intent: prompt snippets use `${name}` placeholders; replacement must use
    // the actual key, not the literal word "placeholder".
    const description = loadToolDescription("shell", {
      shell: "TestShell",
    });

    expect(description).toContain("Shell: TestShell");
    expect(description).not.toContain("${shell}");
  });

  it("uses one workdir contract for every path-based tool schema", () => {
    // Intent: a stable shared description lets the model transfer one workdir concept across tools.
    const expected = "Working directory for resolving relative paths. Defaults to the agent's current working directory. If provided, relative paths resolve from that directory.";
    const schemas = [
      readSchema,
      editSchema,
      writeSchema,
      findSchema,
      grepSchema,
      lspGotoDefinitionSchema,
      lspWorkspaceSymbolsSchema,
      lspJavaDecompileSchema,
    ];

    for (const schema of schemas) {
      expect(descriptionOf(schema.properties.workdir)).toBe(expected);
    }
  });

  it("keeps edit and task parameter guidance in their schemas", () => {
    // Intent: schema descriptions must match the current edit and async task contracts.
    const replacement = editSchema.properties.edits.items;
    expect(descriptionOf(replacement.properties.old_string)).toContain("non-empty");
    expect(descriptionOf(replacement.properties.old_string)).toContain("exactly once");
    expect(descriptionOf(replacement.properties.new_string)).toContain("may be empty");

    expect(descriptionOf(taskSchema.properties.subagent_type)).toBe(
      "A name from <available_subagents>. Required for a new session; with session_id, omit it to keep the current role.",
    );
    expect(descriptionOf(taskSchema.properties.prompt)).toBe(
      "Self-contained instructions for a new session, or new input for the session identified by session_id.",
    );
    expect(descriptionOf(taskSchema.properties.max_turns)).toBe(
      "Soft turn budget for requesting a phase report; omit to use the configured default on dispatch or resume, or to keep the current budget when steering. A delivered steer restarts the count.",
    );
    expect(descriptionOf(taskSchema.properties.session_id)).toBe(
      "Full subagent session ID (se_…) from the dispatch confirmation or <subagent_result>. Steers a running job or resumes an idle session.",
    );
  });

  it("clarifies the turn budget in the task description without hardcoding its default", () => {
    expect(loadToolDescription("task")).toMatch(/turn budget[^.]*neither stops execution nor guarantees a report/i);
    expect(taskSchema.properties.max_turns).not.toHaveProperty("default");
  });

  it("explains snapshot edits and ordering without introducing another calling convention", () => {
    // Intent: the approved prompt must reach the model with batching, snapshot matching and cross-call boundaries intact.
    const description = loadToolDescription("edit");
    expect(description).toMatch(/batch independent replacements in one call/i);
    expect(description).toMatch(/original snapshot[^.]*not another entry's output/);
    expect(description).toMatch(/overlaps or validation failures[^.]*reject the whole batch before writing/i);
    expect(description).toMatch(/separate calls are not atomic together[^.]*wait[^.]*dependent edit/i);
  });

  it("describes the shared replacement-decoded text workflow", () => {
    // Intent: model-visible prompts must match read output without a path header and
    // the approved shared decoding semantics for read, edit, and grep.
    const read = loadToolDescription("read");
    expect(read).toMatch(/header \(`ends_with_newline`, `lsp`, and `encoding` for non-UTF-8\)/);
    expect(read).toMatch(/byte order mark or standard encoding declaration[^.]*otherwise as UTF-8/);
    expect(read).toMatch(/U\+FFFD[^.]*`read` and `edit` use the same decoded text/);
    expect(read).toMatch(/exact next `offset`[^.]*`column_offset`/);

    const edit = loadToolDescription("edit");
    expect(edit).toMatch(/exclud(?:e|ing) headers and line prefixes[^.]*final newline/);

    const grep = loadToolDescription("grep");
    expect(grep).toMatch(/same decoded text as `read`[^.]*U\+FFFD/);
    expect(grep).toMatch(/`Not searched` notice[^.]*were not checked/);
  });

  it("keeps structured parameters out of ordinary tool prose", () => {
    // Intent: schemas own structured parameter documentation for every registered tool.
    const schemaOwnedTools = [
      "read",
      "shell",
      "edit",
      "write",
      "find",
      "grep",
      "lsp_goto_definition",
      "lsp_workspace_symbols",
      "lsp_java_decompile",
      "task",
    ];

    for (const name of schemaOwnedTools) {
      expect(loadToolDescription(name)).not.toContain("\nParameters:");
    }
  });
});
