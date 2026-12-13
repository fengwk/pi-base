// Intent: renderer calls and collapsed-result configuration use the public shell tool name.
import { describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import piBaseExtension from "../index.js";
import { createTempWorkspace, createToolRegistry, getText } from "./helpers.js";

function render(component: any): string {
  return component.render(200).join("\n");
}

async function withTempGlobalPiBaseConfig<T>(content: unknown, run: (root: string) => Promise<T> | T): Promise<T> {
  const previous = process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
  const root = await createTempWorkspace();
  const globalPath = join(root, "global-pi-base.json");
  process.env.PI_BASE_GLOBAL_SETTINGS_PATH = globalPath;
  try {
    await writeFile(globalPath, JSON.stringify(content), "utf8");
    return await run(root);
  } finally {
    if (previous === undefined) delete process.env.PI_BASE_GLOBAL_SETTINGS_PATH;
    else process.env.PI_BASE_GLOBAL_SETTINGS_PATH = previous;
  }
}

describe("tool renderers", () => {
  it("renders calls and results for tools that pi-base customizes", async () => {
    // Intent: the custom shell renderer is exercised alongside the other registered base tools.
    await withTempGlobalPiBaseConfig({}, async () => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);

      const cases = [
        { name: "read", args: { path: "src/example.ts", workdir: "packages/web", offset: 2, limit: 5 } },
        { name: "grep", args: { pattern: "demo", path: "src", workdir: "services/api", include: "*.ts" } },
        { name: "shell", args: { command: "pwd", workdir: "services/api", timeout_seconds: 5 } },
        {
          name: "edit",
          args: {
            workdir: "packages/app",
            path: "src/example.ts",
            edits: [{ old_string: "const a = 1;", new_string: "const a = 2;" }],
          },
        },
        { name: "write", args: { path: "src/example.ts", workdir: "services/api", content: "export const x = 1;" } },
        { name: "lsp_goto_definition", args: { path: "src/example.ts", workdir: "services/api", line: 2, character: 0 } },
        { name: "lsp_workspace_symbols", args: { path: "src/example.ts", workdir: "packages/web", query: "Example", limit: 10 } },
        { name: "lsp_java_decompile", args: { path: "src/App.java", workdir: "services/java", target: "jdt://demo" } },
      ];

      for (const testCase of cases) {
        const tool = registry.getTool(testCase.name);
        const call = render(tool.renderCall(testCase.args, {} as any, { lastComponent: undefined }));
        const result = render(tool.renderResult({ content: [{ type: "text", text: "line-1\nline-2" }] }, { expanded: true, isPartial: false }, {} as any, { lastComponent: undefined }));
        expect(call.length).toBeGreaterThan(0);
        expect(result).toContain("line-1");
      }
    });
  });

  it("keeps host-rendered tool rows within fullscreen width bounds across lifecycle transitions", async () => {
    // Intent: exercise Pi's real ToolExecutionComponent shell, component reuse, and narrow-width contract for every renderer family.
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry({ cwd: root });
      piBaseExtension(registry.pi as any);
      const longText = `错误🙂-${"界".repeat(30)}`;
      const resultText = Array.from({ length: 24 }, (_, index) => `line-${index}-${longText}`).join("\n");
      const cases = [
        { name: "read", args: { path: `src/${longText}.ts`, offset: 1, limit: 20 } },
        { name: "grep", args: { pattern: longText, path: "src", include: "**/*.ts" } },
        { name: "find", args: { pattern: `*${longText}*`, path: "src" } },
        { name: "shell", args: { command: `printf '%s\\n' ${longText}`, timeout_seconds: 5 } },
        { name: "edit", args: { path: "src/demo.ts", edits: [{ old_string: longText, new_string: `${longText}x` }] }, isError: true },
        { name: "write", args: { path: "src/demo.ts", content: `${longText}\n${resultText}` } },
        { name: "lsp_goto_definition", args: { path: "src/demo.ts", line: 3, character: 0 } },
        { name: "lsp_workspace_symbols", args: { path: "src/demo.ts", query: longText, limit: 20 } },
        { name: "lsp_java_decompile", args: { path: "src/App.java", target: `jdt://${longText}` } },
        { name: "task", args: { subagent_type: "explorer", prompt: resultText } },
      ];
      const tui = { requestRender: () => undefined } as any;
      const assertWidthBound = (name: string, component: ToolExecutionComponent) => {
        for (const width of [16, 32, 80]) {
          const lines = component.render(width);
          expect(lines.length, `${name} should render at width ${width}`).toBeGreaterThan(0);
          expect(
            lines.every((line) => visibleWidth(line) <= width),
            `${name} exceeded width ${width}`,
          ).toBe(true);
        }
      };

      for (const testCase of cases) {
        const component = new ToolExecutionComponent(
          testCase.name,
          `render-${testCase.name}`,
          testCase.args,
          { showImages: false },
          registry.getTool(testCase.name),
          tui,
          root,
        );
        assertWidthBound(`${testCase.name} streaming call`, component);
        component.setArgsComplete();
        component.markExecutionStarted();
        assertWidthBound(`${testCase.name} started call`, component);
        const result = {
          content: [{ type: "text", text: resultText }],
          isError: testCase.isError ?? false,
        };
        component.updateResult(result, true);
        assertWidthBound(`${testCase.name} partial result`, component);
        component.updateResult(result);
        assertWidthBound(`${testCase.name} collapsed result`, component);
        component.setExpanded(true);
        assertWidthBound(`${testCase.name} expanded result`, component);
      }
    });
  });

  it("honors per-tool collapsed result line overrides from pi-base.json", async () => {
    // Intent: the shell-specific override controls the public tool's collapsed preview.
    await withTempGlobalPiBaseConfig({ render: { collapsedToolResultLines: { shell: 0, find: 0, read: 1 } } }, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const output = Array.from({ length: 25 }, (_, index) => `line-${index + 1}`).join("\n");

      const shellRendered = render(registry.getTool("shell").renderResult(
        { content: [{ type: "text", text: output }] },
        { expanded: false, isPartial: false },
        {} as any,
        { lastComponent: undefined, args: { workdir: "." }, cwd: root, state: { startedAt: Date.now(), endedAt: Date.now() } },
      ));
      expect(shellRendered).not.toContain("line-1");
      expect(shellRendered).not.toContain("line-25");
      expect(shellRendered).toContain("25 earlier lines");

      const findRendered = render(registry.getTool("find").renderResult(
        { content: [{ type: "text", text: output }] },
        { expanded: false, isPartial: false },
        {} as any,
        { lastComponent: undefined, cwd: root },
      ));
      expect(findRendered).toBe("");

      const readRendered = render(registry.getTool("read").renderResult(
        { content: [{ type: "text", text: output }] },
        { expanded: false, isPartial: false },
        {} as any,
        { lastComponent: undefined, cwd: root },
      ));
      expect(readRendered).not.toContain("line-1");
      expect(readRendered).not.toContain("line-2");
      expect(readRendered).toContain("25 more lines");
    });
  });

  it("shows zero-line error diagnostics through Pi's real tool host until expanded", async () => {
    // Intent: ToolExecutionComponent must propagate isError so a zero-line success policy cannot erase failures.
    await withTempGlobalPiBaseConfig({ render: { collapsedToolResultLines: { find: 0 } } }, async (root) => {
      const registry = createToolRegistry({ cwd: root });
      piBaseExtension(registry.pi as any);
      const component = new ToolExecutionComponent(
        "find",
        "find-error",
        { pattern: "*.ts", path: "src" },
        { showImages: false },
        registry.getTool("find"),
        { requestRender: () => undefined } as any,
        root,
      );
      component.setArgsComplete();
      component.markExecutionStarted();
      const errorText = Array.from({ length: 12 }, (_, index) => `find failure ${index + 1}`).join("\n");
      component.updateResult({
        content: [{ type: "text", text: errorText }],
        isError: true,
      });

      const collapsed = component.render(120).join("\n");
      expect(collapsed).toContain("find failure 1");
      expect(collapsed).not.toContain("find failure 10");
      expect(collapsed).toContain("ctrl+o to expand");

      component.setExpanded(true);
      const expanded = component.render(120).join("\n");
      expect(expanded).toContain("find failure 12");
      expect(expanded).not.toContain("ctrl+o to expand");
    });
  });

  it("uses pi-base raw renderer for find even without explicit render config", async () => {
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const output = Array.from({ length: 25 }, (_, index) => `line-${index + 1}`).join("\n");

      const rendered = render(registry.getTool("find").renderResult(
        { content: [{ type: "text", text: output }] },
        { expanded: false, isPartial: false },
        {} as any,
        { lastComponent: undefined, cwd: root },
      ));
      expect(rendered).toContain("line-19");
      expect(rendered).not.toContain("line-20");
      expect(rendered).toContain("6 more lines");
      expect(rendered).toContain("ctrl+o to expand");
    });
  });

  it("honors collapsed result line overrides for grep and edit renderers", async () => {
    await withTempGlobalPiBaseConfig({ render: { collapsedToolResultLines: { grep: 1, edit: 1 } } }, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const output = "line-1\nline-2\nline-3";

      for (const toolName of ["grep", "edit"]) {
        const rendered = render(registry.getTool(toolName).renderResult(
          { content: [{ type: "text", text: output }] },
          { expanded: false, isPartial: false },
          {} as any,
          { lastComponent: undefined, cwd: root },
        ));
        expect(rendered, toolName).not.toContain("line-1");
        expect(rendered, toolName).not.toContain("line-2");
        expect(rendered, toolName).toContain("3 more lines");
      }
    });
  });
  it("shows the final edit diff once without removing it from the tool output", async () => {
    // Pi renders both slots in the same row; use a real edit to distinguish the
    // argument preview (line 1 of the snippet) from the applied diff (line 2 of the file).
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry({ cwd: root });
      piBaseExtension(registry.pi as any);
      const tool = registry.getTool("edit");
      const args = { path: "a.ts", edits: [{ old_string: "const x = 1;", new_string: "const x = 2;" }] };
      const row = new ToolExecutionComponent(
        "edit", "edit-diff", args, { showImages: false }, tool,
        { requestRender: () => undefined } as any, root,
      );
      await writeFile(join(root, args.path), "// context\nconst x = 1;\n", "utf8");
      row.setArgsComplete();
      expect(render(row)).toContain("-1|const x = 1;");
      row.markExecutionStarted();

      const result = await tool.execute("edit-diff", args, undefined, undefined, { cwd: root });
      row.updateResult({ ...result, isError: result.isError ?? false });
      await Promise.resolve();

      const removed = "-2|const x = 1;";
      const added = "+2|const x = 2;";
      for (const expanded of [false, true]) {
        if (expanded) row.setExpanded(true);
        const rendered = render(row);
        expect(rendered).toContain("Edited a.ts successfully.");
        expect(rendered).toContain("Replacements: 1");
        expect(rendered).not.toContain("diff:");
        expect(rendered.split(removed).length - 1).toBe(1);
        expect(rendered.split(added).length - 1).toBe(1);
      }
      expect(getText(result)).toContain(`\n\ndiff:\n${result.details.diff}`);
      expect(getText(result)).toContain(`${removed}\n${added}`);
    });
  });

  it("hides short successful edit summaries in collapsed mode when the line preview is disabled", async () => {
    await withTempGlobalPiBaseConfig({ render: { collapsedToolResultLines: { edit: 0 }, collapsedToolResultMaxChars: { edit: 10 } } }, async () => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const rendered = render(registry.getTool("edit").renderResult(
        { content: [{ type: "text", text: "Edited src/a.ts successfully.\nReplacements: 1\n\ndiff:\n-1|const x = 1;\n+1|const x = 2;" }], details: { diff: "-1|const x = 1;\n+1|const x = 2;", replacements: 1, path: "/tmp/ws/src/a.ts" } },
        { expanded: false, isPartial: false },
        {} as any,
        { lastComponent: undefined, state: {}, args: { path: "src/a.ts" }, cwd: "/tmp/ws" },
      ));
      expect(rendered).toBe("");
    });
  });

  it("maps file_path aliases in edit renderResult the same way as renderCall", async () => {
    // Intent: historical or aliased edit calls using file_path/filePath must share the mapped path
    // between renderCall and renderResult (including completedKey deduplication) rather than <unknown-path>.
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const editTool = registry.getTool("edit");
      const state: Record<string, unknown> = {};
      const invalidations: number[] = [];
      const invalidate = () => invalidations.push(1);
      const aliasedArgs = { file_path: "src/aliased.ts", edits: [{ old_string: "a", new_string: "b" }] };
      const result = {
        content: [{ type: "text", text: "Edited src/aliased.ts successfully.\nReplacements: 1\n\ndiff:\n-1|a\n+1|b" }],
        details: { diff: "-1|a\n+1|b", replacements: 1, path: join(root, "src/aliased.ts") },
      };
      const rendered = render(editTool.renderResult(
        result,
        { expanded: false, isPartial: false },
        {} as any,
        { lastComponent: undefined, state, args: aliasedArgs, cwd: root, invalidate },
      ));
      await Promise.resolve();
      expect(rendered).toContain("Edited src/aliased.ts successfully.");
      expect(rendered).not.toContain("<unknown-path>");
      expect(invalidations).toHaveLength(1);

      // Re-rendering with canonical `path` hits the same completedKey and does not re-invalidate.
      editTool.renderResult(
        result,
        { expanded: false, isPartial: false },
        {} as any,
        { lastComponent: undefined, state, args: { path: "src/aliased.ts" }, cwd: root, invalidate },
      );
      await Promise.resolve();
      expect(invalidations).toHaveLength(1);

      const callRendered = render(editTool.renderCall(aliasedArgs, {} as any, { state, cwd: root }));
      expect(callRendered).toContain("src/aliased.ts");
      expect(callRendered).toContain("-1|a");
      expect(callRendered).toContain("+1|b");
    });
  });

  // Intent: write/edit renderCall should show full input for human review when expanded or already short enough.
  it("renderCall shows full edit input and write content", async () => {
    await withTempGlobalPiBaseConfig({}, async () => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const editCall = render(registry.getTool("edit").renderCall(
        { workdir: "pkg", path: "a.ts", edits: [{ old_string: "old", new_string: "new" }] },
        { fg: (_role: string, text: string) => text } as any,
        { cwd: "/tmp/ws" },
      ));
      expect(editCall).toContain("edit");
      expect(editCall).toContain("a.ts");
      expect(editCall).toContain("-1|old");
      expect(editCall).toContain("+1|new");
      const writeCall = render(registry.getTool("write").renderCall(
        { path: "b.ts", content: "line1\nline2" },
        { fg: (_role: string, text: string) => text } as any,
        { cwd: "/tmp/ws" },
      ));
      expect(writeCall).toContain("line1");
      expect(writeCall).toContain("line2");
    });
  });

  it("colors edit call previews like diff hunks", async () => {
    await withTempGlobalPiBaseConfig({}, async () => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const rendered = render(registry.getTool("edit").renderCall(
        { path: "src/example.ts", edits: [{ old_string: "old", new_string: "new" }] },
        { fg: (role: string, text: string) => `<${role}>${text}</${role}>` } as any,
        { lastComponent: undefined, argsComplete: true, cwd: "/tmp/ws" },
      ));
      expect(rendered).toContain("<toolDiffRemoved>-1|old</toolDiffRemoved>");
      expect(rendered).toContain("<toolDiffAdded>+1|new</toolDiffAdded>");
    });
  });

  it("keeps the edit preview visible while execution is in progress", async () => {
    await withTempGlobalPiBaseConfig({}, async () => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const rendered = render(registry.getTool("edit").renderCall(
        { path: "src/example.ts", edits: [{ old_string: "alpha\nbeta", new_string: "alpha\nbeta\ngamma" }] },
        {} as any,
        { lastComponent: undefined, state: {}, executionStarted: true, argsComplete: true, cwd: "/tmp/ws" },
      ));
      expect(rendered).toContain("1|alpha");
      expect(rendered).toContain("-2|beta");
      expect(rendered).toContain("+3|gamma");
      expect(rendered).not.toContain("working");
    });
  });

  it("keeps the edit preview visible after a failed result arrives", async () => {
    await withTempGlobalPiBaseConfig({}, async () => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const rendered = render(registry.getTool("edit").renderCall(
        { path: "src/example.ts", edits: [{ old_string: "old", new_string: "new" }] },
        {} as any,
        { lastComponent: undefined, state: {}, executionStarted: true, argsComplete: true, isPartial: false, cwd: "/tmp/ws" },
      ));
      expect(rendered).toContain("-1|old");
      expect(rendered).toContain("+1|new");
      expect(rendered).not.toContain("working");
    });
  });

  it("applies wildcard collapsed result line overrides", async () => {
    await withTempGlobalPiBaseConfig({ render: { collapsedToolResultLines: { "lsp_*": 1, "*_search": 2, "*": 4 } } }, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const output = "line-1\nline-2\nline-3\nline-4";

      const symbolsRendered = render(registry.getTool("lsp_workspace_symbols").renderResult(
        { content: [{ type: "text", text: output }] },
        { expanded: false, isPartial: false },
        {} as any,
        { lastComponent: undefined, cwd: root },
      ));
      expect(symbolsRendered).not.toContain("line-1");
      expect(symbolsRendered).toContain("4 more lines");
    });
  });

  it("does not apply zero-line write result preview config to write call rendering", async () => {
    await withTempGlobalPiBaseConfig({ render: { collapsedToolResultLines: { write: 0 } } }, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const rendered = render(registry.getTool("write").renderCall(
        { workdir: ".", path: "src/example.ts", content: "alpha" },
        {} as any,
        { lastComponent: undefined, executionStarted: true, argsComplete: true, isPartial: false, expanded: false, isError: false, cwd: root },
      ));
      expect(rendered).toContain("write src/example.ts");
      expect(rendered).toContain("alpha");
      expect(rendered).not.toContain("1 line prepared.");
      expect(rendered).not.toContain("Expand to inspect the original write payload.");
    });
  });

  it("renders streaming call state consistently across pi-base tools", async () => {
    // Intent: shell call rendering remains complete during argument streaming.
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);

      const streamingContext = {
        lastComponent: undefined,
        executionStarted: false,
        argsComplete: false,
        isPartial: true,
        expanded: false,
        isError: false,
        cwd: root,
        state: {},
      };

      const cases = [
        { name: "read", args: { offset: 1 } },
        { name: "grep", args: { pattern: "demo" } },
        { name: "find", args: { path: "src" } },
        { name: "shell", args: { timeout_seconds: 5 } },
        { name: "edit", args: { path: "src/example.ts", edits: [{ old_string: Array.from({ length: 14 }, (_, index) => `old-${index + 1}`).join("\n"), new_string: "new" }] } },
        { name: "write", args: { path: "src/example.ts", content: Array.from({ length: 14 }, (_, index) => `line-${index + 1}`).join("\n") } },
        { name: "lsp_goto_definition", args: { line: 3 } },
        { name: "lsp_workspace_symbols", args: { query: "Example" } },
        { name: "lsp_java_decompile", args: { target: "jdt://demo" } },
      ];

      for (const testCase of cases) {
        const rendered = render(registry.getTool(testCase.name).renderCall(
          testCase.args,
          {} as any,
          streamingContext as any,
        ));
        expect(rendered, testCase.name).not.toContain("<missing-");
        expect(rendered.trim().length, testCase.name).toBeGreaterThan(0);
      }

      // Intent: `{}` is both the initial stream state and the MiniMax-M3 quirk;
      // rendering "." only for a final call avoids claiming a path before arguments arrive.
      const emptyReadStreaming = render(registry.getTool("read").renderCall(
        {},
        {} as any,
        streamingContext as any,
      ));
      expect(emptyReadStreaming).not.toContain("Read .");
      const emptyReadComplete = render(registry.getTool("read").renderCall(
        {},
        {} as any,
        { ...streamingContext, argsComplete: true, isPartial: false } as any,
      ));
      expect(emptyReadComplete).toContain("Read .");
      const emptyReadExecuting = render(registry.getTool("read").renderCall(
        {},
        {} as any,
        { ...streamingContext, executionStarted: true } as any,
      ));
      expect(emptyReadExecuting).toContain("Read .");

      const writeRendered = render(registry.getTool("write").renderCall(
        { path: "src/example.ts", content: Array.from({ length: 14 }, (_, index) => `line-${index + 1}`).join("\n") },
        {} as any,
        streamingContext as any,
      ));
      expect(writeRendered).toContain("line-14");
      expect(writeRendered).not.toContain("line-3");
      expect(writeRendered).toContain("earlier lines");

      const editRendered = render(registry.getTool("edit").renderCall(
        { path: "src/example.ts", edits: [{ old_string: Array.from({ length: 14 }, (_, index) => `old-${index + 1}`).join("\n"), new_string: "new" }] },
        {} as any,
        streamingContext as any,
      ));
      expect(editRendered).toContain("-14|old-14");

      // A write whose path has not streamed in yet must still render the content that has
      // arrived, without filler "..." or synthetic missing-path placeholders.
      const pendingPath = render(registry.getTool("write").renderCall(
        { content: "partial" },
        {} as any,
        streamingContext as any,
      ));
      expect(pendingPath).toContain("write");
      expect(pendingPath).toContain("partial");
      expect(pendingPath).not.toContain("...");
      expect(pendingPath).not.toContain("<missing-path>");
      expect(editRendered).toContain("earlier lines");
      expect(editRendered).not.toContain("-old-3");

      expect([writeRendered, editRendered].map((text) => text.split("\n").length)).toEqual([10, 10]);
    });
  });

  it("uses one yolo state for permission bypass and compact mutation call previews", async () => {
    await withTempGlobalPiBaseConfig({ yolo: true, permission: { write: "deny" } }, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);
      const lines = Array.from({ length: 20 }, (_, index) => `line-${index + 1}`);
      const context = {
        lastComponent: undefined,
        argsComplete: true,
        executionStarted: false,
        isPartial: true,
        expanded: false,
        isError: false,
        cwd: root,
        state: {},
      };

      const write = render(registry.getTool("write").renderCall({ path: "generated.txt", content: lines.join("\n") }, {} as any, context as any));
      const expandedWrite = render(registry.getTool("write").renderCall({ path: "generated.txt", content: lines.join("\n") }, {} as any, {
        ...context,
        expanded: true,
        state: {},
      } as any));

      expect(write).toContain("line-7");
      expect(write).not.toContain("line-8");
      expect(write).toContain("13 more lines");
      expect(expandedWrite).toContain("line-20");

      const written = await registry.getTool("write").execute("yolo-write", {
        workdir: root,
        path: "written.txt",
        content: "written\n",
      }, undefined, undefined, { cwd: root });

      expect(written.isError).not.toBe(true);
      expect(await readFile(join(root, "written.txt"), "utf8")).toBe("written\n");
    });
  });

  it("expands write call to full content once args are complete", async () => {
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);

      const write = registry.getTool("write");
      const content = Array.from({ length: 90 }, (_, index) => `line-${index + 1}`).join("\n");
      const args = { path: "novel_opening.txt", content };

      // Simulate the tool-execution loop: reuse lastComponent across renders,
      // stream first (argsComplete=false) then settle (argsComplete=true).
      let lastComponent: any;
      const renderOnce = (argsComplete: boolean) => {
        const component = write.renderCall(args, {} as any, {
          lastComponent,
          executionStarted: false,
          argsComplete,
          isPartial: !argsComplete,
          expanded: false,
          isError: false,
          cwd: root,
          state: {},
        } as any);
        lastComponent = component;
        return render(component);
      };

      // Streaming: rolling window keeps the block bounded
      const streaming = renderOnce(false);
      expect(streaming).toContain("novel_opening.txt");
      expect(streaming).toContain("earlier lines");
      expect(streaming).toContain("line-90");
      expect(streaming).not.toContain("line-3");

      // Args complete and apply has settled (isPartial=false, which is also the shape
      // used by history replay). The call body collapses to a 7-line preview so the
      // chat stays scannable; the full body remains available behind `expanded: true`.
      const settled = renderOnce(true);
      expect(settled).not.toContain("earlier lines");
      expect(settled).toContain("line-1");
      expect(settled).toContain("line-7");
      expect(settled).not.toContain("line-8");
      expect(settled).not.toContain("line-90");
      expect(settled).toContain("83 more lines");
      expect(settled).toContain("90 total");
    });
  });

  it("expands write call once execution starts even if argsComplete never flips", async () => {
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);

      const write = registry.getTool("write");
      const content = Array.from({ length: 90 }, (_, index) => `line-${index + 1}`).join("\n");
      const args = { path: "novel_opening.txt", content };

      let lastComponent: any;
      const renderOnce = (ctx: any) => {
        const component = write.renderCall(args, {} as any, { ...ctx, lastComponent, cwd: root, state: {} } as any);
        lastComponent = component;
        return render(component);
      };

      // Streaming (args incomplete, not executing) → rolling window
      const streaming = renderOnce({ argsComplete: false, executionStarted: false, isPartial: true, expanded: false });
      expect(streaming).toContain("earlier lines");
      expect(streaming).not.toContain("line-3");

      // Execution started while argsComplete is still false → must expand fully
      const executing = renderOnce({ argsComplete: false, executionStarted: true, isPartial: true, expanded: false });
      expect(executing).not.toContain("earlier lines");
      expect(executing).toContain("line-1");
      expect(executing).toContain("line-3");
      expect(executing).toContain("line-90");
    });
  });

  it("expands write call when re-rendered from a stored session (isPartial=false)", async () => {
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);

      const write = registry.getTool("write");
      const content = Array.from({ length: 90 }, (_, index) => `line-${index + 1}`).join("\n");
      const args = { path: "novel_opening.txt", content };

      // History restore: the host never calls setArgsComplete/markExecutionStarted,
      // so argsComplete and executionStarted stay false, but updateResult sets
      // isPartial=false. The call must NOT render as a rolling window; once the apply
      // has settled it should collapse to a 7-line preview in the collapsed state.
      const restored = render(write.renderCall(args, {} as any, {
        lastComponent: undefined,
        argsComplete: false,
        executionStarted: false,
        isPartial: false,
        expanded: false,
        isError: false,
        cwd: root,
        state: {},
      } as any));

      expect(restored).not.toContain("earlier lines");
      expect(restored).toContain("line-1");
      expect(restored).toContain("line-7");
      expect(restored).not.toContain("line-8");
      expect(restored).not.toContain("line-90");
      expect(restored).toContain("83 more lines");
      expect(restored).toContain("90 total");
    });
  });

  // Intent: once the write tool has actually applied (isPartial=false), the call body
  // should collapse to a 7-line preview so the chat stays scannable. The preview size
  // matches the streaming rolling window's body tail (STREAMING_CALL_PREVIEW_LINES - 3)
  // so the collapsed call has the same overall height as the streaming call. The full
  // body must remain available behind `expanded: true` for users who want to read it back.
  it("collapses write call body to a 7-line preview after the tool applies", async () => {
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);

      const write = registry.getTool("write");
      const content = Array.from({ length: 40 }, (_, index) => `line-${index + 1}`).join("\n");
      const args = { path: "novel_opening.txt", content };

      const applied = render(write.renderCall(args, {} as any, {
        lastComponent: undefined,
        argsComplete: true,
        executionStarted: true,
        isPartial: false,
        expanded: false,
        isError: false,
        cwd: root,
        state: {},
      } as any));

      expect(applied).toContain("line-1");
      expect(applied).toContain("line-7");
      expect(applied).not.toContain("line-8");
      expect(applied).not.toContain("line-40");
      expect(applied).toContain("33 more lines");
      expect(applied).toContain("40 total");
    });
  });

  it("keeps write call body fully visible when expanded after the tool applies", async () => {
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);

      const write = registry.getTool("write");
      const content = Array.from({ length: 40 }, (_, index) => `line-${index + 1}`).join("\n");
      const args = { path: "novel_opening.txt", content };

      const expanded = render(write.renderCall(args, {} as any, {
        lastComponent: undefined,
        argsComplete: true,
        executionStarted: true,
        isPartial: false,
        expanded: true,
        isError: false,
        cwd: root,
        state: {},
      } as any));

      expect(expanded).toContain("line-1");
      expect(expanded).toContain("line-7");
      expect(expanded).toContain("line-40");
      expect(expanded).not.toContain("more lines");
    });
  });

  it("keeps write call body fully visible while the tool is still applying (isPartial=true)", async () => {
    await withTempGlobalPiBaseConfig({}, async (root) => {
      const registry = createToolRegistry();
      piBaseExtension(registry.pi as any);

      const write = registry.getTool("write");
      const content = Array.from({ length: 40 }, (_, index) => `line-${index + 1}`).join("\n");
      const args = { path: "novel_opening.txt", content };

      // Mirrors the in-flight state during permission + actual write: args are complete
      // and execution has started, but the result is still partial.
      const inFlight = render(write.renderCall(args, {} as any, {
        lastComponent: undefined,
        argsComplete: true,
        executionStarted: true,
        isPartial: true,
        expanded: false,
        isError: false,
        cwd: root,
        state: {},
      } as any));

      expect(inFlight).toContain("line-1");
      expect(inFlight).toContain("line-7");
      expect(inFlight).toContain("line-40");
      expect(inFlight).not.toContain("more lines");
    });
  });

  it("renders calls in concise opencode style for pi-base-wrapped tools", () => {
    // Intent: shell calls use the concise renderer presentation under the public name.
    const registry = createToolRegistry();
    piBaseExtension(registry.pi as any);
    const homeSourcePath = join(homedir(), "proj", "pi-base", "src", "edit.ts");

    const expectations = [
      { name: "read", args: { path: homeSourcePath, workdir: ".", offset: 150, limit: 110 }, expected: "Read ~/proj/pi-base/src/edit.ts in . [offset=150, limit=110]" },
      { name: "grep", args: { pattern: "demo", path: "src", workdir: "packages/web", include: "*.ts", multiline: true }, expected: "grep \"demo\" in src from packages/web [include=*.ts, multiline=true]" },
      { name: "find", args: { pattern: "*.ts", path: "src", workdir: "packages/web" }, expected: "find *.ts in src from packages/web" },
      { name: "shell", args: { command: "npm test", workdir: "packages/web", timeout_seconds: 5 }, expected: "$ npm test (timeout 5s) in packages/web" },
      { name: "edit", args: { workdir: "services/api", path: "src/example.ts", edits: [{ old_string: "alpha", new_string: "beta" }] }, expected: "edit src/example.ts in services/api [1 edit]" },
      { name: "write", args: { path: "src/example.ts", workdir: "services/api", content: "export const x = 1;" }, expected: "write src/example.ts in services/api" },
      { name: "lsp_goto_definition", args: { path: "src/example.ts", workdir: "services/api", line: 2 }, expected: "lsp_goto_definition src/example.ts in services/api [line=2, character=0]" },
      { name: "lsp_workspace_symbols", args: { path: "src/example.ts", workdir: "packages/web", query: "Example", limit: 10 }, expected: "lsp_workspace_symbols src/example.ts in packages/web Example [limit=10]" },
      { name: "lsp_java_decompile", args: { path: "src/App.java", workdir: "services/java", target: "jdt://demo" }, expected: "lsp_java_decompile src/App.java in services/java jdt://demo" },
    ];

    for (const testCase of expectations) {
      const tool = registry.getTool(testCase.name);
      const call = render(tool.renderCall(testCase.args, {} as any, { lastComponent: undefined }));
      expect(call).toContain(testCase.expected);
    }
  });
});
