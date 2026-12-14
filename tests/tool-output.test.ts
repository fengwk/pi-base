// Intent: shell output gets current normalization while persisted Pi/bash output still survives legacy handling.
import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import piBaseExtension from "../index.js";
import { applyUnifiedOutputTruncation } from "../src/tool-output.js";
import { formatBashWarnings } from "../src/bash-renderer-core.js";
import { createTempWorkspace, createToolRegistry, getText } from "./helpers.js";

describe("tool output truncation", () => {
  it("returns small text output unchanged", async () => {
    const truncated = await applyUnifiedOutputTruncation("demo", {
      content: [{ type: "text", text: "hello" }],
      details: undefined,
    } as any);
    expect(truncated.truncated).toBe(false);
    expect((truncated.result.content[0] as any)?.text).toBe("hello");
    expect((truncated.result as any).details?.truncation).toBeUndefined();
  });

  it("leaves non-text outputs unchanged", async () => {
    const image = { type: "image", mimeType: "image/png", data: "x" } as any;
    const truncated = await applyUnifiedOutputTruncation("demo", {
      content: [image],
      details: undefined,
    } as any);
    expect(truncated.truncated).toBe(false);
    expect(truncated.result.content).toEqual([image]);
  });

  it("truncates large text output, preserves attachments, and writes the full output", async () => {
    // Intent: cleanup may only remove old directories owned by a dead process; live-process
    // output must survive even when idle longer than the retention window.
    const staleDeadProcess = await mkdtemp(join(tmpdir(), "pi-base-truncation-2147483647-"));
    const staleLiveProcess = await mkdtemp(join(tmpdir(), `pi-base-truncation-${process.pid}-`));
    const recentDeadProcess = await mkdtemp(join(tmpdir(), "pi-base-truncation-2147483647-"));
    const staleUnrelated = await mkdtemp(join(tmpdir(), "pi-base-unrelated-"));
    const staleTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await utimes(staleDeadProcess, staleTime, staleTime);
    await utimes(staleLiveProcess, staleTime, staleTime);
    await utimes(staleUnrelated, staleTime, staleTime);
    const big = Array.from({ length: 2505 }, (_, index) => `line-${index + 1}`).join("\n");
    try {
      const truncated = await applyUnifiedOutputTruncation("demo", {
        content: [
          { type: "text", text: big },
          { type: "image", mimeType: "image/png", data: "x" },
          { type: "text", text: "ignored second text part" },
        ],
        details: { source: "test" },
      } as any);
      expect(truncated.truncated).toBe(true);
      expect((truncated.result.content[0] as any)?.type).toBe("text");
      expect(String((truncated.result.content[0] as any)?.text)).toContain("The tool call succeeded but the output was truncated");
      expect((truncated.result.content[1] as any)?.type).toBe("image");
      const boundedText = truncated.result.content
        .filter((item: any) => item?.type === "text")
        .map((item: any) => String(item.text ?? ""))
        .join("\n\n");
      expect(boundedText).not.toContain("Use grep");
      expect(Buffer.byteLength(boundedText, "utf8")).toBeLessThanOrEqual(50 * 1024);
      expect(boundedText.split("\n").length).toBeLessThanOrEqual(2000);
      expect((truncated.result as any).details?.source).toBe("test");
      const outputPath = (truncated.result as any).details?.truncation?.outputPath;
      expect(outputPath).toBeTruthy();
      const outputDir = dirname(outputPath);
      expect(dirname(outputDir)).toBe(tmpdir());
      expect(basename(outputDir)).toMatch(new RegExp(`^pi-base-truncation-${process.pid}-.+`));
      expect(outputDir).not.toBe(join(tmpdir(), "pi-base-truncation"));
      const saved = await readFile(outputPath, "utf8");
      expect(saved).toContain("line-2505");
      if (process.platform !== "win32") {
        expect((await stat(outputDir)).mode & 0o777).toBe(0o700);
        expect((await stat(outputPath)).mode & 0o777).toBe(0o600);
      }
      if (process.platform === "win32" || typeof process.getuid !== "function") {
        expect((await stat(staleDeadProcess)).isDirectory()).toBe(true);
      } else {
        await expect(stat(staleDeadProcess)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect((await stat(staleLiveProcess)).isDirectory()).toBe(true);
      expect((await stat(recentDeadProcess)).isDirectory()).toBe(true);
      expect((await stat(staleUnrelated)).isDirectory()).toBe(true);
    } finally {
      await Promise.all([
        rm(staleDeadProcess, { recursive: true, force: true }),
        rm(staleLiveProcess, { recursive: true, force: true }),
        rm(recentDeadProcess, { recursive: true, force: true }),
        rm(staleUnrelated, { recursive: true, force: true }),
      ]);
    }
  });

  it("retries exclusive-create collisions without removing the original output", async () => {
    // Intent: force filename collisions while leaving creation and writes on the real filesystem.
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const random = vi.spyOn(Math, "random").mockReturnValue(0.625);
    const save = (text: string) => applyUnifiedOutputTruncation("collision-demo", {
      content: [{ type: "text", text }], details: undefined,
    });
    const original = "A".repeat(60_000);
    const replacement = "B".repeat(60_000);
    try {
      const first = await save(original);
      const firstPath = first.result.details.truncation.outputPath;
      expect(await readFile(firstPath, "utf8")).toBe(original);

      const exhausted = await save(replacement);
      expect(exhausted.result.details.truncation.outputPath).toBeUndefined();
      expect(getText(exhausted.result)).toContain("Full output could not be saved to temporary storage");
      expect(getText(exhausted.result)).toContain("EEXIST");
      expect(await readFile(firstPath, "utf8")).toBe(original);

      random.mockReturnValueOnce(0.625).mockReturnValue(0.75);
      const second = await save(replacement);
      const secondPath = second.result.details.truncation.outputPath;
      expect(secondPath).not.toBe(firstPath);
      expect(await readFile(secondPath, "utf8")).toBe(replacement);
      expect(await readFile(firstPath, "utf8")).toBe(original);
    } finally {
      random.mockRestore();
      now.mockRestore();
    }
  });

  it("recreates private storage if its cached directory is removed externally", async () => {
    // Intent: OS temp cleanup or an administrator may remove the process directory; one missing
    // cached directory must trigger a fresh private directory instead of losing all later outputs.
    const big = "x".repeat(60 * 1024);
    const first = await applyUnifiedOutputTruncation("recreate-demo", {
      content: [{ type: "text", text: big }],
      details: undefined,
    } as any);
    const firstPath = (first.result as any).details?.truncation?.outputPath;
    expect(firstPath).toBeTruthy();
    await rm(dirname(firstPath), { recursive: true, force: true });

    const second = await applyUnifiedOutputTruncation("recreate-demo", {
      content: [{ type: "text", text: big }],
      details: undefined,
    } as any);
    const secondPath = (second.result as any).details?.truncation?.outputPath;
    expect(secondPath).toBeTruthy();
    expect(dirname(secondPath)).not.toBe(dirname(firstPath));
    expect(await readFile(secondPath, "utf8")).toBe(big);
  });

  it("keeps a bounded preview when temporary full-output storage is unavailable", async () => {
    // Intent: saving the full body is auxiliary; a broken TMPDIR must not turn a successful tool
    // result into an extension error or allow the oversized output through unbounded.
    const root = await createTempWorkspace();
    const notADirectory = join(root, "tmp-file");
    await writeFile(notADirectory, "not a directory", "utf8");
    const previousTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = notADirectory;
    try {
      const truncated = await applyUnifiedOutputTruncation("demo", {
        content: [{ type: "text", text: "x".repeat(60 * 1024) }],
        details: { source: "test" },
      } as any);

      expect(truncated.truncated).toBe(true);
      const text = String((truncated.result.content[0] as any)?.text);
      expect(text).toContain("output was truncated");
      expect(text).toContain("Full output could not be saved to temporary storage");
      expect(text).not.toContain("Re-run");
      expect(text.length).toBeLessThan(2_000);
      expect((truncated.result as any).details?.truncation?.outputPath).toBeUndefined();
    } finally {
      if (previousTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpDir;
    }
  });

  it("retries private directory creation after a transient failure in the same TMPDIR", async () => {
    // Intent: a rejected cached create promise must be cleared by identity; replacing the same
    // TMPDIR path with a usable directory then proves the next truncation starts a fresh attempt.
    const root = await createTempWorkspace();
    const switchableTmpDir = join(root, "switchable-tmp");
    await writeFile(switchableTmpDir, "temporarily not a directory", "utf8");
    const previousTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = switchableTmpDir;
    try {
      const first = await applyUnifiedOutputTruncation("retry-demo", {
        content: [{ type: "text", text: "x".repeat(60 * 1024) }],
        details: undefined,
      } as any);
      expect((first.result as any).details?.truncation?.outputPath).toBeUndefined();

      await rm(switchableTmpDir);
      await mkdir(switchableTmpDir);
      const second = await applyUnifiedOutputTruncation("retry-demo", {
        content: [{ type: "text", text: "y".repeat(60 * 1024) }],
        details: undefined,
      } as any);
      const outputPath = (second.result as any).details?.truncation?.outputPath;
      expect(outputPath).toBeTruthy();
      expect(dirname(dirname(outputPath))).toBe(switchableTmpDir);
      expect(await readFile(outputPath, "utf8")).toBe("y".repeat(60 * 1024));
    } finally {
      if (previousTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpDir;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves original item order when truncation happens in a later text block", async () => {
    const big = Array.from({ length: 2505 }, (_, index) => `tail-${index + 1}`).join("\n");
    const truncated = await applyUnifiedOutputTruncation("demo", {
      content: [
        { type: "text", text: "intro" },
        { type: "image", mimeType: "image/png", data: "x" },
        { type: "text", text: big },
      ],
      details: undefined,
    } as any);
    expect(truncated.truncated).toBe(true);
    expect((truncated.result.content[0] as any)?.type).toBe("text");
    expect((truncated.result.content[0] as any)?.text).toBe("intro");
    expect((truncated.result.content[1] as any)?.type).toBe("image");
    expect((truncated.result.content[2] as any)?.type).toBe("text");
    expect(String((truncated.result.content[2] as any)?.text)).toContain("The tool call succeeded but the output was truncated");
  });

  it("respects already-truncated upstream output without writing pi-base-truncation files", async () => {
    // Intent: shell truncation processing preserves Pi's existing output path without rewriting it.
    const preview = "line-1\nline-2\n[Showing lines 1001-3000 of 3000. Full output: /tmp/pi-bash-demo.log]";
    const truncated = await applyUnifiedOutputTruncation("shell", {
      content: [{ type: "text", text: preview }],
      details: { source: "pi-builtin-bash" },
    } as any);
    expect(truncated.truncated).toBe(true);
    const details = (truncated.result as any).details;
    expect(details.truncation.alreadyTruncated).toBe(true);
    expect(details.truncation.outputPath).toBe("/tmp/pi-bash-demo.log");
  });

  it("preserves upstream bash truncation fields so renderer warnings stay accurate", async () => {
    // Reproduces the production path: the tool_result hook runs applyUnifiedOutputTruncation
    // on an already-truncated bash result, then the bash renderer reads details.truncation.
    // The hook must not erase upstream fields (truncatedBy/outputLines/maxBytes), otherwise
    // formatBashWarnings prints "Truncated: undefined lines shown".
    const outputPath = "/tmp/pi-bash-output.log";
    const upstream = {
      content: [{ type: "text" as const, text: `line-1\n\n[Showing lines 1-1 of 100. Full output: ${outputPath}]` }],
      details: {
        fullOutputPath: outputPath,
        truncation: { truncated: true, truncatedBy: "lines", outputLines: 1, totalLines: 100, maxBytes: 50 * 1024 },
      },
    };
    const hook = await applyUnifiedOutputTruncation("bash", upstream as any);
    expect((hook.result as any).details?.truncation?.alreadyTruncated).toBe(true);
    const warnings = formatBashWarnings(hook.result);
    expect(warnings).toContain(`Full output: ${outputPath}`);
    expect(warnings.some((w) => w.includes("showing 1 of 100 lines"))).toBe(true);
    expect(warnings.some((w) => w.includes("undefined"))).toBe(false);
  });

  it("recognizes structured bash truncation for an oversized single-line preview", async () => {
    // Intent: Pi uses a distinct "Showing last ... of line" footer for byte-truncated single
    // lines, so structured metadata must preserve the true upstream full-output path.
    const outputPath = "/tmp/pi-bash-long-line.log";
    const preview = `${"x".repeat(60 * 1024)}\n\n[Showing last 50KB of line 1 (line is 60KB). Full output: ${outputPath}]`;
    const truncated = await applyUnifiedOutputTruncation("shell", {
      content: [{ type: "text", text: preview }],
      details: {
        fullOutputPath: outputPath,
        truncation: {
          truncated: true,
          truncatedBy: "bytes",
          outputLines: 1,
          totalLines: 1,
          maxBytes: 50 * 1024,
          lastLinePartial: true,
        },
      },
    } as any);

    expect(truncated.truncated).toBe(true);
    expect((truncated.result as any).details?.truncation).toMatchObject({
      truncated: true,
      alreadyTruncated: true,
      outputPath,
      truncatedBy: "bytes",
    });
    const text = String((truncated.result.content[0] as any)?.text);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(50 * 1024);
  });

  it("keeps the Bash storage failure reason when replacing an oversized upstream footer", async () => {
    // Intent: shell footer replacement preserves storage errors in model-visible output.
    // The downstream text is what the model sees after pi-base replaces the host footer.
    const storageError = "ENOSPC: no space left on device";
    const preview = `${"x".repeat(50 * 1024)}\n\n[Showing last 50KB of line 1. Could not save the full output: ${storageError}]`;
    const hook = await applyUnifiedOutputTruncation("shell", {
      content: [{ type: "text", text: preview }],
      details: { fullOutputError: storageError, truncation: { truncated: true, truncatedBy: "bytes" } },
    });

    const text = String((hook.result.content[0] as any)?.text);
    expect(hook.truncated).toBe(true);
    expect(text).not.toContain("[Showing last");
    expect(text).toContain(`Could not save the full output: ${storageError}`);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(50 * 1024);
    expect(hook.result.details.fullOutputError).toBe(storageError);
    expect(hook.result.details.truncation.outputPath).toBeUndefined();
  });

  it("counts CR-only output toward the final line limit", async () => {
    // Intent: third-party tools may emit classic-Mac CR line endings; the global 2000-line
    // boundary must not depend on LF being present.
    const original = Array.from({ length: 2501 }, (_, index) => `line-${index + 1}`).join("\r");
    const truncated = await applyUnifiedOutputTruncation("third-party", {
      content: [{ type: "text", text: original }],
      details: undefined,
    } as any);

    expect(truncated.truncated).toBe(true);
    const text = truncated.result.content
      .filter((item: any) => item?.type === "text")
      .map((item: any) => String(item.text ?? ""))
      .join("\n\n");
    expect(text.replace(/\r\n?/g, "\n").split("\n").length).toBeLessThanOrEqual(2000);
    const outputPath = (truncated.result as any).details?.truncation?.outputPath;
    expect(await readFile(outputPath, "utf8")).toBe(original);
  });

  it("marks already-truncated long-line output even when below pi-base size limits", async () => {
    const preview = "short line\n... (line truncated to 2000 chars)";
    const truncated = await applyUnifiedOutputTruncation("grep", {
      content: [{ type: "text", text: preview }],
      details: { upstreamTextTruncated: true },
    } as any);
    expect(truncated.truncated).toBe(true);
    expect((truncated.result.content[0] as any)?.text).toBe(preview);
    expect((truncated.result as any).details?.truncation?.alreadyTruncated).toBe(true);
  });

  it("reapplies the final limit to oversized upstream-truncated previews", async () => {
    // Intent: upstream truncation means the full body must not be saved again, but it cannot allow
    // an oversized remaining preview to bypass pi-base's documented final model-output boundary.
    const outputPath = `/tmp/${"p".repeat(60 * 1024)}`;
    const oversizedPreview = "x".repeat(80 * 1024);
    const truncated = await applyUnifiedOutputTruncation("grep", {
      content: [{ type: "text", text: oversizedPreview }],
      details: {
        upstreamTextTruncated: true,
        truncation: { truncated: true, outputPath, truncatedBy: "bytes" },
      },
    } as any);

    expect(truncated.truncated).toBe(true);
    const text = String((truncated.result.content[0] as any)?.text);
    expect(text).not.toBe(oversizedPreview);
    expect(text).toContain("upstream tool had already truncated");
    expect(text).not.toContain(outputPath);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(50 * 1024);
    expect(text.split("\n").length).toBeLessThanOrEqual(2000);
    expect((truncated.result as any).details?.truncation).toMatchObject({
      truncated: true,
      alreadyTruncated: true,
      outputPath,
      truncatedBy: "bytes",
    });
  });

  it("recognizes grep's native truncation metadata as upstream truncation", async () => {
    const truncated = await applyUnifiedOutputTruncation("grep", {
      content: [{ type: "text", text: "short line" }],
      details: { linesTruncated: true },
    } as any);
    expect(truncated.truncated).toBe(true);
    expect((truncated.result as any).details?.truncation?.alreadyTruncated).toBe(true);
  });

  it("respects find's own truncation metadata instead of truncating the truncated preview again", async () => {
    const truncated = await applyUnifiedOutputTruncation("find", {
      content: [{ type: "text", text: "preview line\n\n[10 results limit reached. Use limit=20 for more, or refine pattern]" }],
      details: { truncation: { truncated: true, outputLines: 1, totalLines: 100 } },
    } as any);
    expect(truncated.truncated).toBe(true);
    expect((truncated.result as any).details?.truncation?.alreadyTruncated).toBe(true);
  });

  it("does not infer read/grep truncation from ordinary content without explicit metadata", async () => {
    const truncated = await applyUnifiedOutputTruncation("grep", {
      content: [{ type: "text", text: "literal text ... (line truncated to 2000 chars)" }],
      details: undefined,
    } as any);
    expect(truncated.truncated).toBe(false);
  });

  it("does not treat ordinary text as upstream truncation just because it mentions generic limit words", async () => {
    const truncated = await applyUnifiedOutputTruncation("demo", {
      content: [{ type: "text", text: "The user wrote: output was truncated because limit reached in an unrelated log." }],
      details: undefined,
    } as any);
    expect(truncated.truncated).toBe(false);
  });

  it("does not label a truncated tool failure as success", async () => {
    // Intent: a saved log does not imply that the underlying call succeeded.
    const { result } = await applyUnifiedOutputTruncation("grep", {
      content: [{ type: "text", text: `Error: invalid pattern\n${"details\n".repeat(2500)}` }],
      details: undefined,
    });
    expect(getText(result)).toContain("Error: invalid pattern");
    expect(getText(result)).toContain("The error output was truncated. Full output");
    expect(getText(result)).not.toContain("succeeded");
  });

  it("uses structured shell status when labeling a truncated diagnostic line", async () => {
    // Intent: truncation must not label successful diagnostic output as an error.
    const { result, truncated } = await applyUnifiedOutputTruncation("shell", {
      content: [{ type: "text", text: `Error: ${"x".repeat(60_000)}` }],
      details: undefined,
      structuredContent: { exit_code: 0 },
    });
    expect(truncated).toBe(true);
    expect(getText(result)).toContain("The tool call succeeded but the output was truncated.");
    expect(getText(result)).not.toContain("The error output was truncated.");
  });

  it("tool_result truncation applies to tools outside pi-base registrations", async () => {
    const registry = createToolRegistry();
    piBaseExtension(registry.pi as any);
    registry.pi.registerTool({
      name: "demo",
      label: "demo",
      description: "demo",
      promptSnippet: "demo",
      parameters: {},
      async execute() {
        return {
          content: [{ type: "text", text: Array.from({ length: 2505 }, (_, index) => `line-${index + 1}`).join("\n") }],
          details: undefined,
        };
      },
    });
    const result = await registry.getTool("demo").execute("1", {}, undefined, undefined, {});
    expect(String((result.content[0] as any)?.text)).toContain("output was truncated");
  });

  it("saves the complete formatted match list when excerpted grep output exceeds the final 50 KiB budget", async () => {
    // Intent: F3 — grep sets linesTruncated when long lines were excerpted, yet an oversized
    // formatted match list (~60 KiB) must still persist a recoverable copy of that formatted list
    // without claiming to restore already-truncated original line tails.
    const lines = Array.from({ length: 120 }, (_, i) => `file-${i}.txt:1: ${"a".repeat(485)}…`);
    const formatted = `${lines.join("\n")}\n\n[Some lines truncated to 500 chars]`;
    expect(Buffer.byteLength(formatted, "utf8")).toBeGreaterThan(50 * 1024);

    const truncated = await applyUnifiedOutputTruncation("grep", {
      content: [{ type: "text", text: formatted }],
      details: { linesTruncated: true },
    } as any);

    expect(truncated.truncated).toBe(true);
    const preview = String((truncated.result.content[0] as any)?.text);
    const outputPath = (truncated.result as any).details?.truncation?.outputPath;
    expect(outputPath).toBeTruthy();
    expect(Buffer.byteLength(preview, "utf8")).toBeLessThanOrEqual(50 * 1024);
    expect(preview).toContain(outputPath);
    expect(preview.toLowerCase()).toContain("formatted match list");
    expect(preview).not.toContain("Full upstream output:");
    expect(await readFile(outputPath, "utf8")).toBe(formatted);
    expect((truncated.result as any).details?.linesTruncated).toBe(true);
    expect((truncated.result as any).details?.truncation?.alreadyTruncated).toBe(true);
  });

  it("reports storage failure clearly when oversized excerpted grep output cannot be saved", async () => {
    // Intent: F3 — when temporary storage fails on an oversized excerpted grep result, the output
    // stays bounded and explicitly reports why the formatted list could not be saved.
    const root = await createTempWorkspace();
    const badTmp = join(root, "not-a-dir");
    await writeFile(badTmp, "x", "utf8");
    const previousTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = badTmp;
    try {
      const formatted = Array.from({ length: 120 }, (_, i) => `file-${i}.txt:1: ${"a".repeat(485)}…`).join("\n");
      const truncated = await applyUnifiedOutputTruncation("grep", {
        content: [{ type: "text", text: formatted }],
        details: { linesTruncated: true },
      } as any);

      expect(truncated.truncated).toBe(true);
      const preview = String((truncated.result.content[0] as any)?.text);
      expect(Buffer.byteLength(preview, "utf8")).toBeLessThanOrEqual(50 * 1024);
      expect(preview).toMatch(/Could not save .*formatted match list/i);
      expect((truncated.result as any).details?.truncation?.outputPath).toBeUndefined();
    } finally {
      if (previousTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpDir;
    }
  });

  it("returns a UTF-8 safe non-empty prefix preview when a single line exceeds the byte budget", async () => {
    // Intent: F3 — a single oversized line must show a valid UTF-8 prefix preview instead of an
    // empty body, without ever splitting multi-byte characters or UTF-16 surrogate pairs.
    const unpairedSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (const [label, char, repeatCount] of [["cjk", "中", 20_000], ["emoji", "🚀", 20_000], ["ascii", "x", 60_000]] as const) {
      const singleLine = char.repeat(repeatCount);
      const truncated = await applyUnifiedOutputTruncation(`single-${label}`, {
        content: [{ type: "text", text: singleLine }],
        details: undefined,
      } as any);

      expect(truncated.truncated).toBe(true);
      const text = String((truncated.result.content[0] as any)?.text);
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(50 * 1024);
      expect(text.startsWith(char.repeat(20))).toBe(true);
      expect(text).not.toContain("\uFFFD");
      expect(unpairedSurrogate.test(text)).toBe(false);
    }
  });

  it("preserves upstream output paths containing spaces from structured details and text footers", async () => {
    // Intent: F3 — upstream output paths with spaces (common on macOS/Windows/custom TMPDIR)
    // must not be cut off at the first space, and structured fields take precedence over text.
    const spacedPath = "/tmp/my workspace folder/pi bash output 1.log";
    const fromFooter = await applyUnifiedOutputTruncation("shell", {
      content: [{ type: "text", text: `line-1\n[Showing lines 1-1 of 100. Full output: ${spacedPath}]` }],
      details: { source: "pi-builtin-bash" },
    } as any);
    expect((fromFooter.result as any).details?.truncation?.outputPath).toBe(spacedPath);

    const savedToPath = "/tmp/dir with spaces/saved result.txt";
    const fromSavedTo = await applyUnifiedOutputTruncation("demo", {
      content: [{ type: "text", text: `line-1\nFull output (60000 bytes, 2001 lines) saved to: ${savedToPath}` }],
      details: { upstreamTextTruncated: true },
    } as any);
    expect((fromSavedTo.result as any).details?.truncation?.outputPath).toBe(savedToPath);

    const structuredPath = "/tmp/dir with spaces/exact [1].log";
    const fromStructured = await applyUnifiedOutputTruncation("shell", {
      content: [{ type: "text", text: `${"x".repeat(60 * 1024)}\n[Showing last 50KB of line 1. Full output: /tmp/wrong path.log]` }],
      details: { fullOutputPath: structuredPath, truncation: { truncated: true, truncatedBy: "bytes" } },
    } as any);
    expect((fromStructured.result as any).details?.truncation?.outputPath).toBe(structuredPath);
    expect(String((fromStructured.result.content[0] as any)?.text)).toContain(structuredPath);

    // Standalone "Full output:" line with spaces, and omitted-path placeholder must not be treated as a real path.
    const standalonePath = "/tmp/standalone folder/full out.log";
    const fromStandalone = await applyUnifiedOutputTruncation("demo", {
      content: [{ type: "text", text: `line-1\nFull output: ${standalonePath}\n` }],
      details: { upstreamTextTruncated: true },
    } as any);
    expect((fromStandalone.result as any).details?.truncation?.outputPath).toBe(standalonePath);

    const omittedPlaceholder = await applyUnifiedOutputTruncation("demo", {
      content: [{ type: "text", text: "line-1\nsaved to: (path omitted; stored in details.truncation.outputPath)\n" }],
      details: { upstreamTextTruncated: true },
    } as any);
    expect((omittedPlaceholder.result as any).details?.truncation?.outputPath).toBeUndefined();
  });

  it("uses honest wording for match-limited grep and generic upstream-truncated oversized previews", async () => {
    // Intent: F3 — oversized grep output with matchLimitReached and oversized generic upstream-truncated
    // output without a path must persist their formatted content honestly (and report save failures).
    const grepFormatted = Array.from({ length: 120 }, (_, i) => `a.txt:${i + 1}: ${"x".repeat(480)}`).join("\n");
    const grepRes = await applyUnifiedOutputTruncation("grep", {
      content: [{ type: "text", text: grepFormatted }],
      details: { matchLimitReached: 120 },
    } as any);
    const grepText = String((grepRes.result.content[0] as any)?.text);
    const grepSavedPath = (grepRes.result as any).details?.truncation?.outputPath;
    expect(grepSavedPath).toBeTruthy();
    expect(grepText).toContain("Complete formatted match list");
    expect(grepText).toContain("does not restore omitted or unsearched matches");
    expect(await readFile(grepSavedPath, "utf8")).toBe(grepFormatted);

    const genericOversized = `${"é".repeat(30_000)}\uD800\uDC00${"\uD800"}${"\uDC00"}`;
    const genericRes = await applyUnifiedOutputTruncation("custom", {
      content: [{ type: "text", text: genericOversized }],
      details: { upstreamTextTruncated: true },
    } as any);
    const genericText = String((genericRes.result.content[0] as any)?.text);
    const genericSavedPath = (genericRes.result as any).details?.truncation?.outputPath;
    expect(genericSavedPath).toBeTruthy();
    expect(genericText).toContain("Complete formatted preview");
    expect(Buffer.byteLength(genericText, "utf8")).toBeLessThanOrEqual(50 * 1024);

    // Generic upstream-truncated save failure when TMPDIR is invalid.
    const root = await createTempWorkspace();
    const badTmp = join(root, "not-a-dir");
    await writeFile(badTmp, "x", "utf8");
    const prevTmp = process.env.TMPDIR;
    process.env.TMPDIR = badTmp;
    try {
      const failed = await applyUnifiedOutputTruncation("custom", {
        content: [{ type: "text", text: "y".repeat(60 * 1024) }],
        details: { upstreamTextTruncated: true },
      } as any);
      expect(String((failed.result.content[0] as any)?.text)).toContain("Could not save the formatted preview");
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }
  });
});
