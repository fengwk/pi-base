import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSubagentTaskTool, type SubagentTaskToolDeps } from "../src/subagent/task-tool.js";
import {
  PI_BASE_MODULE_INSTANCE_MARKER,
  PI_BASE_MODULE_INSTANCE_TOKEN,
  type SubagentSession,
  type SubagentSessionFactory,
} from "../src/subagent/runner.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { getSteerQueue } from "../src/subagent/steer.js";
import { stopJobs } from "../src/jobs/control.js";
import { attachSession, detachSession } from "../src/jobs/delivery.js";
import { stripVTControlCharacters } from "node:util";
import { initTheme, ToolExecutionComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEPTH_ENTRY, ROOT_SESSION_ENTRY, rootSessionEntryData } from "../src/subagent/depth.js";

afterEach(() => {
  jobRegistry.removeForRoot("parent");
  jobRegistry.removeForRoot("root-session");
});

interface CapturedTool {
  name: string;
  description: string;
  promptSnippet: string;
  prepareLoadout: () => { descriptions: Record<string, string> } | undefined;
  parameters: any;
  renderCall: (args: Record<string, unknown>, theme: unknown, context: unknown) => { render: (width: number) => string[] };
  renderResult: (result: unknown, options: { expanded?: boolean; isPartial?: boolean }, theme: unknown, context: unknown) => { render: (width: number) => string[] };
  execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: ((partial: { content: Array<{ text: string }> }) => void) | undefined, ctx: never) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
}

function registerAndCapture(deps: SubagentTaskToolDeps): CapturedTool {
  let captured: CapturedTool | undefined;
  registerSubagentTaskTool({ registerTool: (tool: unknown) => { captured = tool as CapturedTool; } } as never, deps);
  return captured!;
}

function ctx(sessionId = "parent", depth?: number, rootSessionId?: string): never {
  const entries: Array<{ type: string; customType: string; data: unknown }> = [];
  if (depth !== undefined) entries.push({ type: "custom", customType: DEPTH_ENTRY, data: { depth } });
  if (rootSessionId) entries.push({ type: "custom", customType: ROOT_SESSION_ENTRY, data: rootSessionEntryData(rootSessionId) });
  return { cwd: "/tmp/work", sessionManager: { getSessionId: () => sessionId, getEntries: () => entries } } as never;
}

function fakeFactory(onSpawn?: (childDepth: number) => void): SubagentSessionFactory {
  const make = (id: string): SubagentSession => ({
    sessionId: id,
    prompt: async (_text, onEntered) => { onEntered(); },
    collect: () => ({ report: "ok", toolCount: 0 }),
    abort: vi.fn(),
    dispose: vi.fn(),
  });
  return {
    spawn: async ({ childDepth }) => {
      onSpawn?.(childDepth);
      return make("spawned");
    },
    resume: async ({ sessionId }) => make(sessionId),
  };
}

const baseDeps = (over: Partial<SubagentTaskToolDeps> = {}): SubagentTaskToolDeps => ({
  refreshAgentCatalog: () => undefined,
  getActiveAgentSubagents: () => ["worker"],
  hasAgent: (name: string) => ["worker", "other"].includes(name),
  getMaxConcurrency: () => 2,
  getMaxTotalConcurrency: () => undefined,
  getIdleTimeoutMs: () => undefined,
  getMaxTurns: () => 50,
  factory: fakeFactory(),
  ...over,
});

const text = (r: { content: Array<{ text: string }> }): string => r.content.map((c) => c.text).join("");
const render = (component: { render: (width: number) => string[] }): string => component.render(200).join("\n");
// Intent: both background starts identify the receipt and its delivery conditions, without extra workflow instructions.
const backgroundGuidance = "Expect <subagent_result> asynchronously on completion, failure, or timeout.";

describe("task tool", () => {
  it("marks the definition with the owning pi-base module instance", () => {
    // Intent: child session startup uses this non-enumerable identity marker to reject a second
    // module copy whose process-local registries and permission hosts would be disconnected.
    const tool = registerAndCapture(baseDeps()) as unknown as Record<PropertyKey, unknown>;
    expect(tool[PI_BASE_MODULE_INSTANCE_MARKER]).toBe(PI_BASE_MODULE_INSTANCE_TOKEN);
  });

  it("rejects missing required args", async () => {
    const tool = registerAndCapture(baseDeps());
    expect((await tool.execute("1", { subagent_type: "worker" }, undefined, undefined, ctx())).isError).toBe(true);
    expect((await tool.execute("1", { prompt: "go" }, undefined, undefined, ctx())).isError).toBe(true);
  });

  it("reports a missing subagent_type with the currently available agents", async () => {
    const tool = registerAndCapture(baseDeps({ hasAgent: () => false }));
    const result = await tool.execute("1", { subagent_type: "ghost", prompt: "go" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('does not exist');
    expect(text(result)).toContain('worker');
  });

  it("rejects an existing subagent_type outside the allowlist", async () => {
    // Intent: only agents in the caller's `subagents` allowlist may be delegated to.
    const tool = registerAndCapture(baseDeps());
    const result = await tool.execute("1", { subagent_type: "other", prompt: "go" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("not allowed");
  });

  it("dispatches a valid task in the background", async () => {
    const tool = registerAndCapture(baseDeps());
    const args = { subagent_type: "worker", prompt: "go", max_turns: 3 };
    const result = await tool.execute("1", args, undefined, undefined, ctx());
    expect(result.isError).toBeFalsy();
    const jobId = text(result).match(/jb_[\w-]+/)?.[0];
    expect(jobId).toMatch(/^jb_/);
    expect(text(result)).toBe(`Dispatched to new subagent session se_spawned as job ${jobId}. Role: worker.\n${backgroundGuidance}`);
    // Intent: historical actions come from the result, not the current registry.
    expect(result).toMatchObject({ details: { taskAction: { action: "dispatch", sessionId: "spawned", agentType: "worker" } } });
    // Intent: the call header shows only call inputs; the confirmation line carries the resolved role and full IDs.
    const history = { args, state: {} };
    expect(render(tool.renderResult(result, {}, {}, history)).trim()).toBe(`⟳ dispatched worker · se_spawned · ${jobId}`);
    expect(render(tool.renderCall(args, {}, history)).replace(/ +$/gm, "")).toBe("task worker [max_turns=3]\n\ngo");
    // Intent: expansion reveals the exact acknowledgment, not a reconstructed status or final report.
    const expanded = render(tool.renderResult(result, { expanded: true }, {}, {}));
    expect(expanded).toContain("Reply to agent");
    expect(expanded.replace(/\s+/g, " ")).toContain(text(result).replace(/\s+/g, " "));
    expect(expanded).not.toContain("ctrl+o to expand");
  });

  it("renders a replayed titleless resume with call args in the header and full IDs in the confirmation line", async () => {
    // Intent: the call header stays on call inputs while the saved confirmation supplies the resolved role and full IDs.
    const sessionId = "019bdf01-2345-789a-bcde-f0123456789a";
    const factory = fakeFactory();
    const tool = registerAndCapture(baseDeps({ factory: {
      ...factory, resume: async options => ({ ...await factory.resume(options), agentType: "worker" }),
    } }));
    const args = { session_id: `se_${sessionId}`, prompt: "Continue\nwith previous context" };
    const result = await tool.execute("resume", args, undefined, undefined, ctx());
    expect(result.isError).toBeFalsy();
    const jobId = text(result).match(/jb_[\w-]+/)?.[0];
    expect(jobId).toMatch(/^jb_/);
    jobRegistry.removeForRoot("parent");

    initTheme("dark", false);
    const requestRender = vi.fn();
    const row = new ToolExecutionComponent("task", "resume", args, { showImages: false }, tool as never,
      { requestRender } as never, "/tmp/work");
    const lines = (width = 200) => row.render(width).map(line => stripVTControlCharacters(line).trim()).filter(Boolean);
    expect(lines()).toEqual([`task [session_id=se_${sessionId}]`, "Continue", "with previous context"]);
    row.updateResult(JSON.parse(JSON.stringify(result)));
    await Promise.resolve();
    expect(requestRender).not.toHaveBeenCalled();

    const header = `task [session_id=se_${sessionId}]`;
    const confirmation = `⟳ resumed worker · se_${sessionId} · ${jobId}`;
    const collapsed = [header, "Continue", "with previous context", confirmation];
    expect(lines()).toEqual(collapsed);
    expect(lines(32).join("").replace(/\s/g, "")).toBe(collapsed.join("").replace(/\s/g, ""));
    row.setExpanded(true);
    expect(lines()).toEqual([...collapsed, "Reply to agent", ...text(result).split("\n")]);
    row.setExpanded(false);
    expect(lines()).toEqual(collapsed);
    await Promise.resolve();
    expect(requestRender).not.toHaveBeenCalled();
  });

  it("hides the collapsed prompt once a titled dispatch is confirmed and wraps long headers cleanly", async () => {
    // Intent: title lives in the call header (matching other tools' [k=v] style) so a confirmed collapsed card
    // omits the redundant body, while expansion restores the full prompt and reply.
    const tool = registerAndCapture(baseDeps());
    const args = {
      subagent_type: "worker",
      title: "核查 npx skills 官方能力与边界",
      max_turns: 30,
      prompt: "Inspect docs\nand verify limits",
    };
    const result = await tool.execute("dispatch-titled", args, undefined, undefined, ctx());
    expect(result.isError).toBeFalsy();
    const jobId = text(result).match(/jb_[\w-]+/)?.[0];
    expect(jobId).toMatch(/^jb_/);
    jobRegistry.removeForRoot("parent");

    initTheme("dark", false);
    const requestRender = vi.fn();
    const row = new ToolExecutionComponent("task", "dispatch-titled", args, { showImages: false }, tool as never,
      { requestRender } as never, "/tmp/work");
    const lines = (width = 200) => row.render(width).map(line => stripVTControlCharacters(line).trim()).filter(Boolean);
    const header = 'task worker [title="核查 npx skills 官方能力与边界", max_turns=30]';
    const confirmation = `⟳ dispatched worker · se_spawned · ${jobId}`;
    expect(lines()).toEqual([header, "Inspect docs", "and verify limits"]);
    row.updateResult(JSON.parse(JSON.stringify(result)));
    await Promise.resolve();
    expect(requestRender).toHaveBeenCalledOnce();

    const collapsed = [header, confirmation];
    expect(lines()).toEqual(collapsed);
    expect(lines(28).join("").replace(/\s/g, "")).toBe(collapsed.join("").replace(/\s/g, ""));
    row.setExpanded(true);
    expect(lines()).toEqual([header, "Inspect docs", "and verify limits", confirmation, "Reply to agent", ...text(result).split("\n")]);
    row.setExpanded(false);
    expect(lines()).toEqual(collapsed);
    await Promise.resolve();
    expect(requestRender).toHaveBeenCalledOnce();
  });

  it.each([
    [undefined, "First line"],
    [" \t\n\x1b[0m\x07", "First line"],
    [" \x1b[31mCheck\x1b[0m\t\n files\x07 ", "Check files"],
    ["🔧".repeat(81), "🔧".repeat(79) + "…"],
  ])("uses a safe job label without changing the child prompt: %s", async (title, summary) => {
    // Intent: a short display label never replaces instructions passed to the child.
    const factory = fakeFactory();
    const prompt = vi.fn<SubagentSession["prompt"]>(async (_, enter) => { enter(); });
    const tool = registerAndCapture(baseDeps({ factory: {
      ...factory, spawn: async options => ({ ...await factory.spawn(options), prompt }),
    } }));
    const args = { subagent_type: "worker", title, prompt: "First line\r\nSecond line" };
    const result = await tool.execute("start", args, undefined, undefined, ctx());
    expect(result.isError).toBeFalsy();
    expect(result).toMatchObject({ details: { job: { summary } } });
    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0][0]).toBe(args.prompt);
    const context = { args, state: {} };
    const beforeConfirm = render(tool.renderCall(args, {}, context));
    expect(beforeConfirm).toContain("Second line");
    if (summary !== "First line") expect(beforeConfirm).toContain(summary);
    tool.renderResult(result, {}, {}, context);
    const collapsed = render(tool.renderCall(args, {}, context));
    expect(collapsed).toContain(summary);
    expect(collapsed.includes("Second line")).toBe(summary === "First line");
    expect(render(tool.renderCall(args, {}, { ...context, expanded: true }))).toContain("Second line");
  });

  it("returns interrupted assistant text together with the terminal error", async () => {
    // Intent: provider failures after partial generation must give the parent actionable text and
    // the failure reason while keeping the child session available for inspection or resume.
    let listener: ((event: unknown) => void) | undefined;
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "child-partial-error",
        subscribe: (next) => {
          listener = next;
          return () => undefined;
        },
        prompt: async (_text, onEntered) => {
          onEntered();
          listener?.({
            type: "message_end",
            message: {
              role: "assistant",
              stopReason: "error",
              errorMessage: "provider moderation failed",
              content: [{ type: "text", text: "usable partial findings" }],
            },
          });
        },
        collect: () => ({ report: "usable partial findings", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));

    const result = await tool.execute("1/1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('state="failed"');
    expect(text(result)).toContain("<error>\nprovider moderation failed\n</error>");
    expect(text(result)).toContain("<partial_result>\nusable partial findings\n</partial_result>");
  });

  it("refreshes the Agent catalog before validating and resuming a task", async () => {
    // Intent: replacing an Agent file in a live root session must affect the next resume without
    // requiring `/agent` or a root-session restart.
    const calls: string[] = [];
    const factory: SubagentSessionFactory = {
      spawn: async () => { throw new Error("unused"); },
      resume: async ({ sessionId }) => {
        calls.push("resume");
        return {
          sessionId,
          prompt: async (_text, onEntered) => { onEntered(); },
          collect: () => ({ report: "ok", toolCount: 0 }),
          abort: vi.fn(),
          dispose: vi.fn(),
        };
      },
    };
    const tool = registerAndCapture(baseDeps({
      refreshAgentCatalog: () => calls.push("refresh"),
      getActiveAgentSubagents: () => {
        calls.push("allowlist");
        return ["worker"];
      },
      hasAgent: () => {
        calls.push("exists");
        return true;
      },
      factory,
    }));

    const result = await tool.execute(
      "1",
      { subagent_type: "worker", prompt: "continue", session_id: "saved" },
      undefined,
      undefined,
      ctx(),
    );

    expect(result.isError).toBeFalsy();
    const jobId = text(result).match(/jb_[\w-]+/)?.[0];
    expect(jobId).toMatch(/^jb_/);
    expect(text(result)).toBe(`Resumed session se_saved as new job ${jobId}. Role: worker.\n${backgroundGuidance}`);
    // Intent: the resume reply names the new job but the UI must also identify the reused session.
    const expanded = render(tool.renderResult(result, { expanded: true }, {}, {}));
    expect(expanded).toContain("se_saved");
    expect(expanded).toContain(text(result).split("\n")[0]);
    expect(calls).toEqual(["refresh", "allowlist", "exists", "resume", "refresh", "allowlist", "exists"]);
  });

  it("registers without reading any workspace default", () => {
    // Registration has no session cwd; the static schema must not advertise a different workspace's value.
    const getMaxTurns = vi.fn(() => 7);
    const getSessionCwd = vi.fn(() => undefined);
    const tool = registerAndCapture(baseDeps({ getMaxTurns, getSessionCwd }));
    expect(getSessionCwd).not.toHaveBeenCalled();
    expect(getMaxTurns).not.toHaveBeenCalled();
    expect(tool.prepareLoadout()).toBeUndefined();
    expect(getMaxTurns).not.toHaveBeenCalled();
    for (const text of [tool.description, tool.promptSnippet]) {
      expect(text).not.toMatch(/Default `max_turns`|\$\{/);
    }
    expect(tool.parameters.properties.max_turns.description).toContain("configured default");
    expect(tool.parameters.properties.max_turns.description).not.toMatch(/Defaults to \d+/);
  });

  it("describes one call per independent delegation without repeating the system prompt", () => {
    // Intent: the tool explains delivery and how to wait for it; when to delegate stays in <subagents>.
    const tool = registerAndCapture(baseDeps());
    expect(tool.description).toContain("Delegate one task");
    expect(tool.description).toContain("return the result synchronously");
    expect(tool.description).toContain("A stopping job cannot accept steers");
    expect(tool.description).not.toMatch(/same turn|in parallel|prefer delegating/i);
  });

  it("uses task max_turns to override the configured budget", async () => {
    // Intent: omit the override to retain the config budget, then prove a smaller call budget
    // reaches the runner's phase-report steer path for the same child behavior.
    const steer = vi.fn((_content: string) => "id");
    let decide!: Parameters<NonNullable<SubagentSession["setStep"]>>[0];
    const factory: SubagentSessionFactory = {
      spawn: async () => {
        let listener: ((event: unknown) => void) | undefined;
        return {
          sessionId: "child-budget",
          setStep: callback => { decide = callback; },
          prompt: async (_text, onEntered) => {
            onEntered();
            listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
            decide((_type, content) => steer(content));
            listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "report" }] } });
          },
          collect: () => ({ report: "report", toolCount: 1 }),
          subscribe: (next) => {
            listener = next;
            return () => undefined;
          },
          abort: vi.fn(),
          dispose: vi.fn(),
        };
      },
      resume: async () => { throw new Error("unused"); },
    };
    const getMaxTurns = vi.fn(() => 2);
    const tool = registerAndCapture(baseDeps({ getMaxTurns, factory }));

    await tool.execute("configured/1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());
    expect(getMaxTurns).toHaveBeenCalledExactlyOnceWith("/tmp/work");
    expect(steer).not.toHaveBeenCalled();

    await tool.execute("override/1", { subagent_type: "worker", prompt: "go", max_turns: 1 }, undefined, undefined, ctx());
    expect(steer).toHaveBeenCalledWith(expect.stringContaining("phase report"));
  });

  it("rejects a non-positive task max_turns override", async () => {
    // Intent: direct execution in tests bypasses TypeBox validation, so the tool also protects
    // the runner from an invalid budget supplied by a programmatic caller.
    const tool = registerAndCapture(baseDeps());
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go", max_turns: 0 }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("max_turns");
  });

  it("renders only the task command and prompt while running regardless of expansion", () => {
    // Intent: live progress belongs in the /subagent panel, so task history remains stable in every state.
    const tool = registerAndCapture(baseDeps());
    const call = render(
      tool.renderCall(
        { subagent_type: "worker", prompt: "line 1\nline 2", max_turns: 3 },
        {},
        { lastComponent: undefined },
      ),
    );
    expect(call).toContain("task worker [max_turns=3]");
    expect(call).not.toContain("--max-turns");
    expect(call).not.toContain("--description");
    expect(call).toContain("line 1");
    expect(call).toContain("line 2");
    expect(call).not.toContain("Command");
    expect(call).not.toContain("Prompt");

    const partialResult = {
      content: [{ type: "text", text: "running · turns: 1 · tool calls: 1" }],
      details: {
        progress: true,
        progressEntries: ['→ read {"path":"src/a.ts"}', '✓ read {"path":"src/a.ts"}'],
        turns: 1,
        toolCalls: 1,
      },
    };
    expect(render(
      tool.renderResult(partialResult, { isPartial: true, expanded: false }, {}, { lastComponent: undefined }),
    )).toBe("");
    expect(render(
      tool.renderResult(partialResult, { isPartial: true, expanded: true }, {}, { lastComponent: undefined }),
    )).toBe("");

    const final = render(
      tool.renderResult(
        {
          content: [
            {
              type: "text",
              text: '<task id="s" state="completed">\n<task_result>\nREPORT\n</task_result>\n</task>',
            },
          ],
          details: { result: { sessionId: "s", state: "completed", report: "REPORT" } },
        },
        { isPartial: false },
        {},
        { lastComponent: undefined },
      ),
    );
    expect(final).toContain("task completed");
    expect(final).toContain("Result");
    expect(final).toContain("REPORT");
    expect(final).not.toContain("running · turns:");
  });

  it("uses configured collapsed task result budgets until expanded", () => {
    // Intent: final task results must respect the same render.* line/char policy as other tools.
    const tool = registerAndCapture(baseDeps({
      getCollapsedResultLines: () => 5,
      getCollapsedResultMaxChars: () => 1000,
    }));
    const report = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = {
      content: [{ type: "text", text: "" }],
      details: { result: { sessionId: "s", state: "completed", report } },
    };
    const collapsed = render(
      tool.renderResult(result, { isPartial: false, expanded: false }, {}, { lastComponent: undefined, cwd: "/tmp/work" }),
    );
    expect(collapsed).toContain("line 4");
    expect(collapsed).not.toContain("line 5");
    expect(collapsed).toContain("ctrl+o to expand");

    const expanded = render(
      tool.renderResult(result, { isPartial: false, expanded: true }, {}, { lastComponent: undefined, cwd: "/tmp/work" }),
    );
    expect(expanded).toContain("line 12");
    expect(expanded).not.toContain("ctrl+o to expand");
  });

  it("reuses expandHint for collapsed task report bodies with remapped or unbound keys", () => {
    // Intent: task report folding must reflect the host's configured app.tools.expand keybinding and omit the hint when unbound.
    const tool = registerAndCapture(baseDeps({
      getCollapsedResultLines: () => 5,
    }));
    const report = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = {
      content: [{ type: "text", text: "" }],
      details: { result: { sessionId: "s", state: "completed", report } },
    };

    const remapped = render(
      tool.renderResult(result, { isPartial: false, expanded: false }, {}, {
        lastComponent: undefined, cwd: "/tmp/work", keyText: (id: string) => id === "app.tools.expand" ? "alt+o" : "",
      }),
    );
    expect(remapped).toContain("alt+o to expand");
    expect(remapped).not.toContain("ctrl+o to expand");

    const unbound = render(
      tool.renderResult(result, { isPartial: false, expanded: false }, {}, {
        lastComponent: undefined, cwd: "/tmp/work", keyText: () => "",
      }),
    );
    expect(unbound).toContain("8 more lines");
    expect(unbound).not.toContain("to expand");
  });

  it("keeps task errors visible when successful result previews are disabled", () => {
    // Intent: task failures need a bounded diagnostic body even when zero suppresses successful reports.
    const tool = registerAndCapture(baseDeps({
      getCollapsedResultLines: () => 0,
    }));
    const report = Array.from({ length: 12 }, (_, index) => `failure ${index + 1} ${"x".repeat(300)}`).join("\n");
    const result = {
      content: [{ type: "text", text: "" }],
      details: { result: { sessionId: "s", state: "error", error: report } },
      isError: true,
    };

    const collapsed = render(
      tool.renderResult(result, { isPartial: false, expanded: false }, {}, {
        lastComponent: undefined,
        cwd: "/tmp/work",
        isError: true,
      }),
    );
    expect(collapsed).toContain("task error");
    expect(collapsed).toContain("failure 1");
    expect(collapsed).not.toContain("failure 10");
    expect(collapsed).toContain("output truncated");
    expect(collapsed).toContain("ctrl+o to expand");

    const expanded = render(
      tool.renderResult(result, { isPartial: false, expanded: true }, {}, {
        lastComponent: undefined,
        cwd: "/tmp/work",
        isError: true,
      }),
    );
    expect(expanded).toContain("failure 12");
    expect(expanded).not.toContain("ctrl+o to expand");
  });

  it("does not offer expansion when a disabled task preview shows the complete error", () => {
    // Intent: a short retained task error has no hidden body and should not look truncated.
    const tool = registerAndCapture(baseDeps({
      getCollapsedResultLines: () => 0,
    }));
    const result = {
      content: [{ type: "text", text: "" }],
      details: { result: { sessionId: "s", state: "error", error: "short failure" } },
      isError: true,
    };

    const rendered = render(
      tool.renderResult(result, { isPartial: false, expanded: false }, {}, {
        lastComponent: undefined,
        cwd: "/tmp/work",
        isError: true,
      }),
    );
    expect(rendered).toContain("short failure");
    expect(rendered).not.toContain("ctrl+o to expand");
    expect(rendered).not.toContain("...");
  });

  it("renders partial failed output after the error from a raw task envelope", () => {
    // Intent: restored tool results may lack in-memory details, so the textual envelope must retain
    // enough structure to reconstruct both the failure and its incomplete output.
    const tool = registerAndCapture(baseDeps());
    const result = {
      content: [{
        type: "text",
        text: [
          '<task id="s&amp;partial" state="error">',
          "<task_error>provider failed</task_error>",
          "<task_partial_result>",
          "draft &amp; findings",
          "</task_partial_result>",
          "</task>",
        ].join("\n"),
      }],
      isError: true,
    };

    const rendered = render(
      tool.renderResult(result, { isPartial: false, expanded: true }, {}, {
        lastComponent: undefined,
        cwd: "/tmp/work",
        isError: true,
      }),
    );
    expect(rendered).toContain("(se_…artial)");
    expect(rendered).toContain("Error: provider failed");
    expect(rendered).toContain("Partial result (incomplete):");
    expect(rendered).toContain("draft & findings");
    expect(rendered).not.toContain("draft &amp; findings");
  });

  it("keeps child progress out of task partial updates", async () => {
    // Intent: live counters belong to the registry-backed widget/overlay, not the historical task block.
    let listener: ((event: unknown) => void) | undefined;
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "child-progress",
        subscribe: (fn) => {
          listener = fn;
          return () => undefined;
        },
        prompt: async (_text, onEntered) => {
          onEntered();
          listener?.({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "src/a.ts" } });
          listener?.({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read", isError: false, result: { content: [{ type: "text", text: "path: src/a.ts\n1|alpha" }] } });
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall" }] } });
          listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
        },
        collect: () => ({ report: "ok", toolCount: 1 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async ({ sessionId }) => ({
        sessionId,
        prompt: async (_text, onEntered) => { onEntered(); },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
    };
    const updates: string[] = [];
    const tool = registerAndCapture(baseDeps({ factory }));
    const result = await tool.execute("1/1", { subagent_type: "worker", prompt: "go" }, undefined, (partial) => updates.push(text(partial)), ctx());
    expect(result.isError).toBeFalsy();
    expect(updates).toEqual([]);
    expect(text(result)).toContain('state="completed"');
  });

  it("delivers a queued steer after the original prompt ends and switches agent before entering it", async () => {
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    let promptCount = 0;
    const received: string[] = [];
    const switched = vi.fn(async () => async () => undefined);
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "steer-child",
        prompt: async (value, onEntered) => {
          onEntered();
          if (promptCount++ === 0) await initialGate;
          else received.push(value);
        },
        switchAgent: switched,
        reenter: async (_, commit) => { commit((_type, content) => String(received.push(content))); },
        collect: () => ({ report: "final report", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({
      getActiveAgentSubagents: () => ["worker", "other"],
      factory,
    }));

    const dispatched = await tool.execute("dispatch", { subagent_type: "worker", prompt: "original", title: "Initial label" }, undefined, undefined, ctx());
    expect(text(dispatched)).toContain("Dispatched to new subagent session se_steer-child");
    const job = jobRegistry.currentSubagentJob("steer-child")!;
    const queue = getSteerQueue(job.id)!;
    const args = { subagent_type: "other", prompt: "new direction", session_id: "steer-child", title: "Updated label" };
    const steer = tool.execute("steer", args, undefined, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    expect(queue.peek()).toBeDefined();
    // Intent: a queued steer must not rename the running job until it actually commits.
    expect(job.summary).toBe("Initial label");
    releaseInitial();

    const result = await steer;
    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe(`Steered job ${job.id}. Input delivered to session se_steer-child, now as other.\nThe original task and delivered steers share one report.`);
    expect(switched).toHaveBeenCalledExactlyOnceWith("other");
    expect(received).toEqual([expect.stringContaining("new direction")]);
    expect(result).toMatchObject({ details: { taskAction: { action: "steer", previousType: "worker", agentType: "other", jobId: job.id, summary: "Updated label" } } });
    expect(result).not.toHaveProperty("details.job");
    expect(render(tool.renderResult(result, {}, {}, {})).trim()).toBe(`↪ steered worker → other · se_steer-child · ${job.id}`);
    // Intent: distinguish a committed role switch from dispatching a second job.
    const expanded = render(tool.renderResult(result, { expanded: true }, {}, {}));
    expect(expanded).toContain("se_steer-child");
    expect(expanded).toContain(`Steered job ${job.id}`);
    expect(expanded).toContain("now as other");
    expect(queue.delivered).toEqual(["new direction"]);
    // Intent: a committed steer with a non-empty title updates the job label without hiding the steer prompt.
    expect(job.summary).toBe("Updated label");
    const context = { args, state: {} };
    const call = () => render(tool.renderCall(args, {}, context)).replace(/ +$/gm, "");
    expect(call()).toBe('task other [title="Updated label", session_id=se_steer-child]\n\nnew direction');
    tool.renderResult(result, {}, {}, context);
    expect(call()).toBe('task other [title="Updated label", session_id=se_steer-child]\n\nnew direction');
  });

  it("keeps the job title when steers omit or leave title blank, sanitizes updates, and publishes the latest title in the receipt", async () => {
    // Intent: omitted/blank steers keep the current summary; committed non-empty titles sanitize/truncate
    // via shortJobLabel, follow batch order, and appear in the final receipt without leaking into XML body.
    const scheduled = vi.fn();
    attachSession("parent", { sendMessage: scheduled } as unknown as ExtensionAPI, "tui");
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const received: string[] = [];
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "steer-title-child",
        prompt: async (_value, onEntered) => { onEntered(); await initialGate; },
        reenter: async (_, commit) => { commit((_type, content) => String(received.push(content))); },
        collect: () => ({ report: "done", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    try {
      await tool.execute("dispatch", { subagent_type: "worker", prompt: "original", title: "Initial title" }, undefined, undefined, ctx());
      const job = jobRegistry.currentSubagentJob("steer-title-child")!;
      const queue = getSteerQueue(job.id)!;
      const longTitle = `\x1b[31m  ${"字".repeat(85)}\nline2  \x1b[0m`;
      const expectedLong = `${"字".repeat(79)}…`;

      const s1 = tool.execute("steer-1", { prompt: "first", session_id: "steer-title-child", title: "Early phase" }, undefined, undefined, ctx());
      const s2 = tool.execute("steer-2", { prompt: "second", session_id: "steer-title-child", title: longTitle }, undefined, undefined, ctx());
      const s3 = tool.execute("steer-3", { prompt: "third", session_id: "steer-title-child" }, undefined, undefined, ctx());
      const s4 = tool.execute("steer-4", { prompt: "fourth", session_id: "steer-title-child", title: "   \t\x1b[32m  " }, undefined, undefined, ctx());
      for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
      expect(job.summary).toBe("Initial title");
      releaseInitial();

      const [r1, r2, r3, r4] = await Promise.all([s1, s2, s3, s4]);
      expect(r1).toMatchObject({ details: { taskAction: { action: "steer", summary: "Early phase" } } });
      expect(r2).toMatchObject({ details: { taskAction: { action: "steer", summary: expectedLong } } });
      expect(r3).not.toHaveProperty("details.taskAction.summary");
      expect(r4).not.toHaveProperty("details.taskAction.summary");
      expect(job.summary).toBe(expectedLong);

      await vi.waitFor(() => expect(scheduled).toHaveBeenCalledOnce());
      expect(scheduled.mock.calls[0][0].details.jobs[0].summary).toBe(expectedLong);
      expect(scheduled.mock.calls[0][0].content).not.toContain(expectedLong);
    } finally {
      detachSession("parent");
    }
  });

  it("does not update the job title when a steer fails during role switch rollback", async () => {
    // Intent: a rejected role switch must leave both the active role and the job summary unchanged.
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "rollback-title-child",
        prompt: async (_value, onEntered) => { onEntered(); await initialGate; },
        switchAgent: async () => ({ ok: false, error: "switch rejected", rollback: "confirmed" }),
        reenter: async () => { throw new Error("should not reenter after rollback"); },
        collect: () => ({ report: "done", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({
      getActiveAgentSubagents: () => ["worker", "other"],
      factory,
    }));

    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original", title: "Keep me" }, undefined, undefined, ctx());
    const job = jobRegistry.currentSubagentJob("rollback-title-child")!;
    const queue = getSteerQueue(job.id)!;
    const steer = tool.execute("steer", { subagent_type: "other", prompt: "switch", session_id: "rollback-title-child", title: "Should not apply" }, undefined, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    releaseInitial();

    const result = await steer;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("switch rejected");
    expect(job.agentType).toBe("worker");
    expect(job.summary).toBe("Keep me");
  });

  it("withdraws a queued steer when its caller is interrupted before delivery", async () => {
    // Intent: interrupting the caller withdraws only the uncommitted steer, not its target job.
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "withdraw-child",
        prompt: async (_value, onEntered) => { onEntered(); await initialGate; },
        collect: () => ({ report: "done", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original", title: "Initial title" }, undefined, undefined, ctx());
    const job = jobRegistry.currentSubagentJob("withdraw-child")!;
    const queue = getSteerQueue(job.id)!;
    const controller = new AbortController();
    const steer = tool.execute("steer", { subagent_type: "worker", prompt: "withdraw me", session_id: "withdraw-child", title: "Withdrawn title" }, controller.signal, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    controller.abort();
    const result = await steer;
    expect(result.isError).toBe(true);
    releaseInitial();
    expect(text(result)).toBe("Not delivered: the steer was interrupted.");
    expect(job.state).toBe("running");
    expect(job.summary).toBe("Initial title");
    expect(queue.delivered).toEqual([]);
  });

  it("withdraws queued steers as not delivered when the child fails before continuation", async () => {
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((_resolve, reject) => {
      releaseInitial = () => reject(new Error("prompt failed"));
    });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "failed-steer-child",
        prompt: async (_value, onEntered) => { onEntered(); await initialGate; },
        collect: () => ({ report: "unused", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobRegistry.currentSubagentJob("failed-steer-child")!;
    const queue = getSteerQueue(job.id)!;
    const steer = tool.execute("steer", { subagent_type: "worker", prompt: "pending", session_id: "failed-steer-child" }, undefined, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    releaseInitial();
    const result = await steer;
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Not delivered: the subagent failed before receiving this prompt.");
    expect(queue.delivered).toEqual([]);
  });

  it("withdraws queued steers when the running job is stopped", async () => {
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const aborted = vi.fn(() => releaseInitial());
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "stopped-steer-child",
        prompt: async (_value, onEntered) => { onEntered(); await initialGate; },
        collect: () => ({ report: "unused", toolCount: 0 }),
        abort: aborted,
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobRegistry.currentSubagentJob("stopped-steer-child")!;
    const queue = getSteerQueue(job.id)!;
    const steer = tool.execute("steer", { subagent_type: "worker", prompt: "pending", session_id: "stopped-steer-child" }, undefined, undefined, ctx());
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();
    await stopJobs([job.id], "user", "jobs_panel");
    const result = await steer;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("user stopped the subagent");
    expect(queue.delivered).toEqual([]);
    expect(aborted).toHaveBeenCalled();
  });

  it("passes childDepth = parent depth + 1", async () => {
    // Intent: depth must increment per level so maxDepth can withhold `task` at the leaf.
    let seenDepth = 0;
    const tool = registerAndCapture(baseDeps({ factory: fakeFactory((d) => { seenDepth = d; }) }));
    await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx("parent", 2));
    expect(seenDepth).toBe(3);
  });

  it("enforces the per-session concurrency cap for new spawns", async () => {
    // Intent: a session running maxConcurrency subagents must reject further new delegations.
    const running = (id: string) => ({
      id: `${id}-job`, kind: "subagent" as const, sessionId: id, ownerSessionId: "parent",
      rootSessionId: "parent", agentType: "worker", state: "running" as const,
      turns: 0, toolCount: 0, startedAt: 0, summary: id,
    });
    jobRegistry.add(running("r1"));
    jobRegistry.add(running("r2"));
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 2 }));
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      "Task was not started: direct subagent concurrency limit reached (2/2 slots in use).",
    );
  });

  it("enforces maxConcurrency across parallel task calls in the same turn", async () => {
    // Intent: parallel `task` execution must reserve slots before async spawn so the third
    // call in one batch fails immediately instead of slipping past the concurrency guard.
    let nextId = 0;
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: `spawned-${++nextId}`,
        prompt: async (_text, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async ({ sessionId }) => ({
        sessionId,
        prompt: async (_text, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
    };
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 2, factory }));

    const first = tool.execute("1", { subagent_type: "worker", prompt: "go-a" }, undefined, undefined, ctx());
    const second = tool.execute("2", { subagent_type: "worker", prompt: "go-b" }, undefined, undefined, ctx());
    const third = tool.execute("3", { subagent_type: "worker", prompt: "go-c" }, undefined, undefined, ctx());

    await Promise.resolve();
    releasePrompt();
    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    expect(r3.isError).toBe(true);
    expect(text(r3)).toContain("concurrency limit");
  });

  it("applies maxConcurrency to resumed subagent sessions too", async () => {
    // Intent: resume should consume the same concurrency budget as a new child run.
    jobRegistry.add({ id: "other-job", kind: "subagent", sessionId: "other", ownerSessionId: "parent", rootSessionId: "parent", agentType: "worker", state: "running", turns: 0, toolCount: 0, startedAt: 0, summary: "other" });
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 1 }));
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go", session_id: "resume-me" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("concurrency limit");
  });

  it("enforces maxTotalConcurrency across the whole root delegation tree", async () => {
    // Intent: nested delegation must respect the root-wide total cap even when the current parent
    // still has free direct-child capacity.
    jobRegistry.add({
      id: "sibling-job", kind: "subagent", sessionId: "sibling-child", ownerSessionId: "sibling-parent",
      rootSessionId: "root-session", agentType: "worker", state: "running", turns: 0, toolCount: 0,
      startedAt: 0, summary: "sibling",
    });
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 10, getMaxTotalConcurrency: () => 1 }));
    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx("nested-parent", 2, "root-session"));
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      "Task was not started: total subagent concurrency limit reached (1/1 slots in use across this delegation tree).",
    );
  });

  it("enforces maxTotalConcurrency across parallel starts under the same root", async () => {
    // Intent: the root-wide cap must count in-flight starts too, otherwise sibling branches could
    // slip past the total limit before their child sessions register as running.
    let nextId = 0;
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: `spawned-total-${++nextId}`,
        prompt: async (_text, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async ({ sessionId }) => ({
        sessionId,
        prompt: async (_text, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
    };
    const tool = registerAndCapture(baseDeps({ getMaxConcurrency: () => 10, getMaxTotalConcurrency: () => 2, factory }));

    const first = tool.execute("1", { subagent_type: "worker", prompt: "go-a" }, undefined, undefined, ctx("parent-a", 2, "root-session"));
    const second = tool.execute("2", { subagent_type: "worker", prompt: "go-b" }, undefined, undefined, ctx("parent-b", 2, "root-session"));
    const third = tool.execute("3", { subagent_type: "worker", prompt: "go-c" }, undefined, undefined, ctx("parent-c", 2, "root-session"));

    await Promise.resolve();
    releasePrompt();
    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    expect(r3.isError).toBe(true);
    expect(text(r3)).toBe(
      "Task was not started: total subagent concurrency limit reached (2/2 slots in use across this delegation tree).",
    );
  });

  it("rechecks implicit source, explicit target and current policy at delivery", async () => {
    // Intent: a catalog or owner policy change cannot grant stale queued input.
    let allowed = ["worker", "other"], enabled = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tool = registerAndCapture(baseDeps({
      canDelegate: () => enabled, getActiveAgentSubagents: () => allowed,
      factory: { ...fakeFactory(), spawn: async () => ({
        sessionId: "policy", prompt: async (_, start) => { start(); await gate; },
        collect: () => ({ toolCount: 0 }), abort: release, dispose: vi.fn(),
      }) },
    }));
    const call = (type?: string) => tool.execute("s", { session_id: "policy", subagent_type: type, prompt: "later" }, undefined, undefined, ctx());
    await tool.execute("start", { subagent_type: "worker", prompt: "start" }, undefined, undefined, ctx());
    const queued = call();
    allowed = ["other"];
    const denied = call("other");
    enabled = false;
    release();
    for (const response of await Promise.all([queued, denied])) expect(text(response)).toContain("not allowed");
  });

  it("rejects non-owner steering and job IDs as session references", async () => {
    // Intent: only the owning session may steer a child, and task references must be session IDs rather than job IDs.
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "protected-child",
        prompt: async (_prompt, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "ok", toolCount: 0 }),
        abort: vi.fn(),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobRegistry.currentSubagentJob("protected-child")!;

    const nonOwner = await tool.execute(
      "outsider",
      { subagent_type: "worker", prompt: "intrude", session_id: "protected-child" },
      undefined,
      undefined,
      ctx("outsider"),
    );
    const hidden = await tool.execute("hidden", { session_id: job.id, prompt: "go" }, undefined, undefined, ctx("outsider"));
    expect(text(hidden)).not.toContain(job.sessionId);
    const jobReference = await tool.execute(
      "owner",
      { subagent_type: "worker", prompt: "resume", session_id: job.id },
      undefined,
      undefined,
      ctx(),
    );
    releasePrompt();

    expect(nonOwner.isError).toBe(true);
    expect(text(nonOwner)).toContain("only the delegating session can steer it");
    expect(jobReference.isError).toBe(true);
    expect(text(jobReference)).toContain("session_id takes a subagent session ID (se_…), not a job ID.");
    expect(text(jobReference)).toContain(job.id);
  });

  it.each([
    ["model", undefined],
    ["owner_stopped", undefined],
    ["session_closed", "quit"],
  ] as const)("closes queued steers for %s stops", async (reason, cause) => {
    // Intent: every non-user stop reason cancels an undelivered steer instead of leaving its caller blocked.
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: `stopped-${reason}`,
        prompt: async (_prompt, onEntered) => { onEntered(); await promptGate; },
        collect: () => ({ report: "unused", toolCount: 0 }),
        abort: vi.fn(() => releasePrompt()),
        dispose: vi.fn(),
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    await tool.execute("dispatch", { subagent_type: "worker", prompt: "original" }, undefined, undefined, ctx());
    const job = jobRegistry.currentSubagentJob(`stopped-${reason}`)!;
    const steer = tool.execute(
      "steer",
      { subagent_type: "worker", prompt: "pending", session_id: job.sessionId },
      undefined,
      undefined,
      ctx(),
    );
    const queue = getSteerQueue(job.id)!;
    for (let i = 0; i < 20 && !queue.peek(); i++) await Promise.resolve();

    await stopJobs([job.id], reason, cause);
    const result = await steer;

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Not delivered: the subagent's job was cancelled before it received this prompt.");
    expect(queue.delivered).toEqual([]);
  });

  it("keeps a timed-out stop fenced until actual disposal", async () => {
    // Intent: stopping is not steering; after the deadline a retry cannot race old execution or disposal.
    vi.useFakeTimers();
    let finish!: () => void, disposed!: () => void;
    const execution = new Promise<void>(resolve => { finish = resolve; });
    const disposal = new Promise<void>(resolve => { disposed = resolve; });
    const resume = vi.fn(fakeFactory().resume);
    const tool = registerAndCapture(baseDeps({ factory: { resume, spawn: async () => ({
      sessionId: "blocked", prompt: async (_, enter) => { enter(); await execution; },
      collect: () => ({ toolCount: 0 }), abort: vi.fn(), dispose: () => disposal,
    }) } }));
    const call = () => tool.execute("retry", { session_id: "se_blocked", prompt: "go", subagent_type: "worker" }, undefined, undefined, ctx());
    try {
      await tool.execute("start", { prompt: "go", subagent_type: "worker" }, undefined, undefined, ctx());
      const job = jobRegistry.currentSubagentJob("blocked")!;
      const stopped = expect(stopJobs([job.id], "model")).rejects.toThrow(/confirm shutdown/);
      expect(text(await call())).toContain("is stopping");
      await vi.advanceTimersByTimeAsync(5001);
      await stopped;
      expect(job.outcome).toBe("failed");
      const retry = call();
      finish();
      await vi.advanceTimersByTimeAsync(1);
      expect(resume).not.toHaveBeenCalled();
      disposed();
      expect(text(await retry)).toContain("Resumed");
      expect(resume).toHaveBeenCalledOnce();
    } finally { finish(); disposed(); vi.useRealTimers(); }
  });

  it("resumes an ended job before its parent has read the report", async () => {
    // Intent: scheduling a parent wake is not a second lifetime for the old child job.
    const scheduled = vi.fn();
    attachSession("parent", { sendMessage: scheduled } as unknown as ExtensionAPI, "tui");
    const factory = fakeFactory();
    const resume = vi.fn(factory.resume);
    const tool = registerAndCapture(baseDeps({ factory: { ...factory, resume } }));
    try {
      const start = await tool.execute("new", { subagent_type: "worker", prompt: "first" }, undefined, undefined, ctx());
      await vi.waitFor(() => expect(scheduled).toHaveBeenCalledOnce());
      const args = { session_id: "se_spawned", subagent_type: "worker", prompt: "second", title: "New label" };
      const next = await tool.execute("next", args, undefined, undefined, ctx());
      // Intent: only a confirmed resume has a new label; history uses the saved action.
      expect(next).toMatchObject({ details: { job: { summary: "New label" } } });
      const context = { args, state: {}, invalidate: vi.fn() };
      expect(render(tool.renderCall(args, {}, context))).toContain("second");
      tool.renderResult(next, {}, {}, context);
      await Promise.resolve();
      expect(context.invalidate).toHaveBeenCalledOnce();
      const collapsedCall = render(tool.renderCall(args, {}, context));
      expect(collapsedCall).toContain('title="New label"');
      expect(collapsedCall).not.toContain("second");
      expect(render(tool.renderCall(args, {}, { ...context, expanded: true }))).toContain("second");
      expect(text(next)).toContain("Resumed");
      expect(resume).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(scheduled).toHaveBeenCalledTimes(2));
      const [firstId, secondId] = scheduled.mock.calls.map(([message]) => message.details.endedJobIds[0]);
      expect(scheduled.mock.calls[1][0].details.jobs[0].summary).toBe("New label");
      expect(scheduled.mock.calls[1][0].content).toContain("<task>\nsecond\n</task>");
      expect(scheduled.mock.calls[1][0].content).not.toContain("New label");
      expect(firstId).not.toBe(secondId);
      expect(text(start)).toContain(firstId);
      expect(text(next)).toContain(secondId);
    } finally { detachSession("parent"); }
  });

  it("resumes only after natural disposal; nested ownership survives release", async () => {
    // Intent: a new caller sees a new job, while services retain their launch-time ancestor chain.
    let release!: () => void, entered!: () => void;
    const disposal = new Promise<void>(resolve => { release = resolve; });
    const disposing = new Promise<void>(resolve => { entered = resolve; });
    const resume = vi.fn(fakeFactory().resume);
    const tool = registerAndCapture(baseDeps({ factory: { resume, spawn: async () => ({
      sessionId: "sync", prompt: async (_, enter) => {
        enter();
        jobRegistry.addDetached({ id: "service", ownerSessionId: "sync", rootSessionId: "parent", command: "example", workdir: "/tmp", pid: 1, outputPath: "test", startedAt: 0 });
      }, collect: () => ({ toolCount: 0 }), abort: vi.fn(), dispose: () => { entered(); return disposal; },
    }) } }));
    try {
      const nested = tool.execute("outer/1", { prompt: "go", subagent_type: "worker" }, undefined, undefined, ctx());
      await disposing;
      const retry = tool.execute("provider/id", { prompt: "go", session_id: "sync", subagent_type: "worker" }, undefined, undefined, ctx("other-owner"));
      expect(resume).not.toHaveBeenCalled();
      release();
      expect(text(await nested)).toContain('state="completed"');
      expect(text(await retry)).toContain("Resumed");
      expect(jobRegistry.detachedVisibleTo("parent").map(p => p.id)).toContain("service");
      expect(jobRegistry.detachedVisibleTo("other-owner")).toEqual([]);
    } finally { release(); jobRegistry.removeDetached("service"); }
  });

  it("does not create a job when factory startup fails", async () => {
    // Intent: a failed spawn must not leave a phantom running job or consume the parent's job slot.
    const spawn = vi.fn(async () => { throw new Error("factory startup failed"); });
    const tool = registerAndCapture(baseDeps({
      factory: { spawn, resume: async () => { throw new Error("unused"); } },
    }));

    const result = await tool.execute("1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("factory startup failed");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(jobRegistry.owned("parent")).toEqual([]);
  });

  it("steers a parallel resume into the first job instead of opening the session twice", async () => {
    // Intent: serialize the factory-open window and deliver the second prompt to the existing job.
    let resumeCalls = 0;
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    let releasePrompt!: () => void;
    const running = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const prompts: string[] = [];
    const factory: SubagentSessionFactory = {
      spawn: async () => { throw new Error("unused"); },
      resume: async ({ sessionId }) => {
        resumeCalls += 1;
        await resumeGate;
        return {
          sessionId,
          prompt: async (prompt, onEntered) => {
            prompts.push(prompt);
            onEntered();
            if (prompts.length === 1) await running;
          },
          reenter: async (_, commit) => { commit((_type, content) => String(prompts.push(content))); },
          collect: () => ({ report: "ok", toolCount: 0 }),
          abort: vi.fn(),
          dispose: vi.fn(),
        };
      },
    };
    const tool = registerAndCapture(baseDeps({ factory }));

    const first = tool.execute("1", { subagent_type: "worker", prompt: "go-a", session_id: "same" }, undefined, undefined, ctx());
    const second = tool.execute("2", { subagent_type: "worker", prompt: "go-b", session_id: "same" }, undefined, undefined, ctx());

    expect(resumeCalls).toBe(1);
    // Intent: a third waiter can withdraw independently while the first factory is blocked.
    const cancel = new AbortController();
    const waiter = tool.execute("3", { prompt: "withdraw", session_id: "se_same" }, cancel.signal, undefined, ctx());
    cancel.abort();
    try {
      await expect(waiter).resolves.toMatchObject({ isError: true });
      expect(jobRegistry.counts("parent", "parent").direct).toBe(1);
    } finally { releaseResume(); }
    const dispatch = await first;
    expect(dispatch.isError).toBe(false);
    expect(dispatch).toMatchObject({ details: { taskAction: { action: "resume" } } });
    const id = jobRegistry.currentSubagentJob("same")?.id;
    expect(id).toBeDefined();
    releasePrompt();
    expect(text(await second)).toContain(`Steered job ${id}`);
    expect(prompts).toEqual(["go-a", "Additional input:\n\ngo-b"]);
    expect(resumeCalls).toBe(1);
  });

  it("refuses to resume a session that is currently running", async () => {
    // Intent: prevent double-driving one subagent session (P13).
    jobRegistry.add({ id: "s1-job", kind: "subagent", sessionId: "s1", ownerSessionId: "parent", rootSessionId: "parent", agentType: "worker", state: "running", turns: 0, toolCount: 0, startedAt: 0, summary: "running" });
    const tool = registerAndCapture(baseDeps());
    const result = await tool.execute("1/1", { subagent_type: "worker", prompt: "go", session_id: "s1" }, undefined, undefined, ctx());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("currently running");
  });

  it("handles runner initialization failure cleanly on background dispatch without leaking slots or rejections", async () => {
    // Intent: E1 init failures inside execute (e.g. setStep throwing) must return a clean tool error and release slots.
    const dispose = vi.fn();
    const factory: SubagentSessionFactory = {
      spawn: async () => ({
        sessionId: "init-boom",
        prompt: vi.fn(async () => undefined),
        setStep: () => { throw new Error("setStep failed in task"); },
        collect: () => ({ report: undefined, toolCount: 0 }),
        abort: vi.fn(),
        dispose,
      }),
      resume: async () => { throw new Error("unused"); },
    };
    const tool = registerAndCapture(baseDeps({ factory }));
    const res = await tool.execute("dispatch-1", { subagent_type: "worker", prompt: "go" }, undefined, undefined, ctx());
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("Task was not started: setStep failed in task");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(jobRegistry.counts("parent", "parent")).toEqual({ direct: 0, total: 0 });
  });

  it("attributes nested synchronous timeout as timed_out on confirmed cleanup and failed on unconfirmed cleanup", async () => {
    // Intent: E2 nested task calls report timed_out when cleanup confirms, failed with both errors when unconfirmed, and emit no job receipt.
    vi.useFakeTimers();
    const sendMessage = vi.fn();
    attachSession("parent", { sendMessage } as unknown as ExtensionAPI, "tui");
    try {
      let reject1!: (error: Error) => void;
      const toolOk = registerAndCapture(baseDeps({
        getIdleTimeoutMs: () => 30,
        factory: {
          spawn: async () => ({
            sessionId: "nested-tool-timeout-ok",
            prompt: () => new Promise<void>((_resolve, reject) => { reject1 = reject; }),
            collect: () => ({ report: undefined, toolCount: 0 }),
            abort: vi.fn(() => reject1(new Error("aborted"))),
            dispose: vi.fn(),
          }),
          resume: async () => { throw new Error("unused"); },
        },
      }));
      const p1 = toolOk.execute("outer/1", { subagent_type: "worker", prompt: "work" }, undefined, undefined, ctx());
      await vi.advanceTimersByTimeAsync(40);
      const r1 = await p1;
      expect(r1.isError).toBe(true);
      expect(text(r1)).toContain('state="timed_out"');
      expect(text(r1)).toContain("idle timeout after 30ms");
      expect(sendMessage).not.toHaveBeenCalled();

      let reject2!: (error: Error) => void;
      const toolBad = registerAndCapture(baseDeps({
        getIdleTimeoutMs: () => 30,
        factory: {
          spawn: async () => ({
            sessionId: "nested-tool-timeout-bad",
            prompt: () => new Promise<void>((_resolve, reject) => { reject2 = reject; }),
            collect: () => ({ report: undefined, toolCount: 0 }),
            abort: vi.fn(async () => { reject2(new Error("aborted")); throw new Error("abort failed"); }),
            dispose: vi.fn(),
          }),
          resume: async () => { throw new Error("unused"); },
        },
      }));
      const p2 = toolBad.execute("outer/2", { subagent_type: "worker", prompt: "work" }, undefined, undefined, ctx());
      await vi.advanceTimersByTimeAsync(40);
      const r2 = await p2;
      expect(r2.isError).toBe(true);
      expect(text(r2)).toContain('state="failed"');
      expect(text(r2)).toContain("idle timeout after 30ms");
      expect(text(r2)).toContain("abort failed");
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      detachSession("parent");
      vi.useRealTimers();
    }
  });
});
