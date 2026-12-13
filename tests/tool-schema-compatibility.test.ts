// Intent: the public shell tool keeps the command/workdir/timeout_seconds schema contract.
import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import piBaseExtension from "../index.js";
import { createToolRegistry } from "./helpers.js";

const registry = createToolRegistry();
piBaseExtension(registry.pi as never);

function validate(name: string, args: Record<string, unknown>) {
  const tool = registry.getTool(name);
  const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
  return validateToolArguments(tool, {
    type: "toolCall", id: `schema-${name}`, name, arguments: prepared,
  }) as Record<string, unknown>;
}

describe("tool schemas with Pi's argument validator", () => {
  // Pi 1.5 replaces TypeBox validation with pi-schema. Validate each registered schema
  // through the public host API, rather than calling execute() and bypassing validation.
  it.each<[string, Record<string, unknown>]>([
    ["read", { path: "example.ts" }],
    ["write", { path: "example.ts", content: "text" }],
    ["edit", { path: "example.ts", edits: [{ old_string: "old", new_string: "new" }] }],
    ["shell", { command: "pwd" }],
    ["grep", { pattern: "text", path: "." }],
    ["find", { pattern: "*.ts", path: "." }],
    ["lsp_goto_definition", { path: "example.ts", line: 1 }],
    ["lsp_workspace_symbols", { path: "example.ts", query: "Example" }],
    ["lsp_java_decompile", { path: "Example.java", target: "jdt://example" }],
    ["task", { subagent_type: "coder", title: "Inspect a file", prompt: "Inspect the file." }],
    ["job_list", {}],
    ["job_cancel", { ids: ["jb_01a26fa3-11a2-7afb-8e6c-c35942e655fb"] }],
    ["job_wait", { ids: ["jb_01a26fa3-11a2-7afb-8e6c-c35942e655fb"] }],
  ])("accepts the registered %s JSON Schema", (name, args) => {
    // Intent: the shell schema is validated through Pi's public host API like every registered tool.
    expect(validate(name, args)).toEqual(args);
  });

  it("accepts task titles beyond the display limit without changing the input", () => {
    // Intent: a display constraint must never require a second tool call with a shorter title.
    const title = "核对🔧".repeat(100);
    expect(validate("task", { subagent_type: "coder", prompt: "Inspect.", title }).title).toBe(title);
  });

  it("preserves aliases, numeric coercion and optional-null handling", () => {
    // Intent: prepareArguments still precedes validation, and parsers must receive usable
    // values regardless of whether Pi preserves a numeric string in a number|string union.
    const input = { file_path: "example.ts", offset: "2", limit: null };
    const read = validate("read", input);
    expect(read.path).toBe("example.ts");
    expect(Number(read.offset)).toBe(2);
    expect(read.limit).toBeUndefined();
    expect(input).toEqual({ file_path: "example.ts", offset: "2", limit: null });
    expect(validate("lsp_goto_definition", { path: "example.ts", line: "3" }).line).toBe(3);
    expect(validate("task", { subagent_type: "coder", prompt: "Inspect.", max_turns: "2" }).max_turns).toBe(2);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["find", { pattern: "*.ts" }, "path"],
    ["task", { subagent_type: "coder", prompt: "Inspect.", max_turns: 0 }, "max_turns"],
  ])("rejects invalid %s arguments without depending on TypeBox error wording", (name, args, field) => {
    // Intent: required, numeric-bound and additionalProperties constraints must survive the
    // validator migration; only the stable error prefix and field matter, not legacy messages.
    expect(() => validate(name, args)).toThrow(/Validation failed for tool/);
    expect(() => validate(name, args)).toThrow(field);
  });

  it("enforces strict job tool registration, raw shape validation, and duplicate deduplication (T1)", () => {
    // Intent: only job_list, job_cancel, and job_wait are registered; scalar/null/number/whitespace/extra-key
    // shapes are rejected before pi-schema coercion without mutating raw arguments, and duplicates preserve first-seen order.
    expect(() => registry.getTool("jobs")).toThrow();
    expect(() => registry.getTool("job")).toThrow();
    expect(() => registry.getTool("wait")).toThrow();
    expect(() => registry.getTool("job_cancal")).toThrow();
    expect(registry.getTool("job_wait").exposure).toBe("model-only");

    expect(() => validate("job_list", { action: "list" })).toThrow(/job_list/);
    expect(() => validate("job_list", { ids: ["jb_1"] })).toThrow(/job_list/);

    const duplicateInput = { ids: ["jb_b", "jb_a", "jb_b", "jb_c", "jb_a"] };
    expect(validate("job_cancel", duplicateInput)).toEqual({ ids: ["jb_b", "jb_a", "jb_c"] });
    expect(validate("job_wait", duplicateInput)).toEqual({ ids: ["jb_b", "jb_a", "jb_c"] });
    expect(duplicateInput).toEqual({ ids: ["jb_b", "jb_a", "jb_b", "jb_c", "jb_a"] });

    for (const toolName of ["job_cancel", "job_wait"] as const) {
      for (const bad of [
        {},
        { ids: [] },
        { ids: "jb_1" },
        { ids: null },
        { ids: { a: "jb_1" } },
        { ids: [null] },
        { ids: [123] },
        { ids: [""] },
        { ids: ["   "] },
        { ids: [" jb_1"] },
        { ids: ["jb_1 "] },
        { ids: ["jb_1"], action: "cancel" },
        { ids: ["jb_1"], timeout_seconds: 10 },
        { ids: ["jb_1"], mode: "all" },
      ] as Record<string, unknown>[]) {
        expect(() => validate(toolName, bad)).toThrow();
      }
    }
  });
});
