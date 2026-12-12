// Intent: the registered shell wrapper preserves job-specific validation, foreground timeout guidance, detached early-exit output, and render markers.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBashRendererTool } from "../src/bash-renderer.js";
import { createToolRegistry } from "./helpers.js";

function registerShell(options: Parameters<typeof registerBashRendererTool>[1] = {}) {
  const registry = createToolRegistry();
  registerBashRendererTool(registry.pi as any, options);
  return registry.getTool("shell");
}

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "shell-tool-"));
  vi.stubEnv("TMPDIR", cwd);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

function context() {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => "shell-jobs-tool-test",
      getSessionFile: () => undefined,
      getEntries: () => [],
    },
  };
}

function render(component: any): string {
  return component.render(200).join("\n");
}

describe("shell jobs tool wiring", () => {
  // Intent: the registered shell wrapper returns the exact validation guidance for conflicting, unsupported, and invalid job options.
  it("returns exact validation messages", async () => {
    const tool = registerShell({ createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "unused" }] }) }) });
    const cases = [
      [{ command: "echo test", background: true, detach: true }, "Use either background or detach, not both."],
      [{ command: "echo test", detach: true, timeout_seconds: 5 }, "timeout_seconds does not apply to detach: a detached process has no time limit."],
      [{ command: "echo test", background: true }, "background is not available in nested tool calls such as code mode. Run the command in the foreground, or call shell directly."],
      [{ command: "echo test", timeout_seconds: 0 }, "timeout_seconds must be a positive number. To keep a server or watcher running, use detach: true instead."],
    ] as const;

    for (const [params, expected] of cases) {
      const result = await tool.execute("parent/1", params, undefined, undefined, context());
      expect(result.content).toEqual([{ type: "text", text: expected }]);
      expect(result.isError).toBe(true);
    }
  });

  // Intent: a real foreground timeout through the registered wrapper includes its actionable timeout_seconds hint and terminates the exec'd process.
  it.skipIf(process.platform === "win32")("adds timeout_seconds guidance to a real foreground timeout", async () => {
    const tool = registerShell();
    const result = await tool.execute("foreground-timeout", { command: "exec sleep 30", timeout_seconds: 0.1 }, undefined, undefined, context());
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain("Command timed out after 0.1 seconds");
    expect(text).toContain("The command was killed after reaching timeout_seconds (0.1). If it needs longer, rerun it with a larger timeout_seconds, or with background: true.");
  });

  // Intent: a nested detached command that exits before registration returns its captured output instead of claiming it is running.
  it("returns output when a nested detached command exits early", async () => {
    const tool = registerShell();
    const result = await tool.execute("parent/1", { command: "printf nested-detach-output", detach: true }, undefined, undefined, context());
    expect(result.content).toEqual([{
      type: "text",
      text: "The process exited within 1 second with code 0 and is not running.\nOutput:\nnested-detach-output",
    }]);
    expect(result.details).toBeUndefined();
  });

  // Intent: renderResult stores the background-job marker in shared state so the subsequent renderCall can display it.
  it("carries the job marker from result rendering into call rendering", () => {
    const tool = registerShell({ createBuiltInBashTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "unused" }] }) }) });
    const state: any = { startedAt: Date.now(), endedAt: Date.now() };
    const renderContext: any = { cwd: process.cwd(), args: { workdir: "." }, state, lastComponent: undefined };
    render(tool.renderResult(
      {
        content: [{ type: "text", text: "Started background job." }],
        details: { job: { id: "jb_12345678-1234-5678-9abc-123456abcdef", kind: "shell", summary: "npm test", outputPath: "/tmp/job.log" } },
      },
      { expanded: false, isPartial: false },
      {} as any,
      renderContext,
    ));
    const callRendered = render(tool.renderCall({ command: "npm test" }, {} as any, renderContext));

    expect(state.jobMarker).toBe("  ⟳ jb_…abcdef");
    expect(callRendered).toContain("jb_…abcdef");
  });
});
