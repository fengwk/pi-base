// Intent: result-error recognition follows shell calls and retains historical bash transcript support.
import { describe, expect, it } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import piBaseExtension from "../index.js";
import { observePiSessions } from "../src/pi-session.js";
import { setup } from "./support/offline-session.js";
import { inferToolResultIsError } from "../src/tool-result.js";
import { markPiBaseToolErrorDetails } from "../src/tool-error-marker.js";

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

describe("inferToolResultIsError", () => {
  it("honors explicit error signals regardless of tool or text", () => {
    // Intent: an explicit isError flag or a pi-base error marker is authoritative
    // and must short-circuit the text-based heuristics.
    expect(inferToolResultIsError("read", { ...textResult("ok"), isError: true })).toBe(true);
    expect(inferToolResultIsError("read", { content: [], details: markPiBaseToolErrorDetails({}) })).toBe(true);
    expect(inferToolResultIsError("read", textResult(""))).toBe(false);
  });

  it("uses the actual foreground shell exit status in the offline SDK transcript", async () => {
    // Intent: printing a diagnostic example must not turn a successful process into a failed tool call.
    observePiSessions();
    initTheme("dark", false);
    const raw = new Map<string, { exitCode: unknown; isError: boolean }>();
    const commands = ["printf 'Error: example'", "printf 'normal'; exit 3"];
    const h = await setup([{ toolCalls: commands.map((command) => ({ name: "shell", args: { command } })) }, { text: "done" }], (pi) => {
      pi.on("tool_result", (event) => {
        if (event.toolName !== "shell") return;
        const status = event.structuredContent;
        const exitCode = status && typeof status === "object" && "exit_code" in status ? status.exit_code : undefined;
        raw.set(event.toolCallId, { exitCode, isError: event.isError });
      });
      piBaseExtension(pi);
    }, "rpc");
    await h.session.prompt("Check shell status");
    const results = h.requests.at(-1)!.messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => raw.get(message.toolCallId))).toEqual([
      { exitCode: 0, isError: false },
      { exitCode: 3, isError: true },
    ]);
    expect(results[0]?.content[0]).toEqual({ type: "text", text: "Error: example" });
    expect(results.map((message) => message.isError)).toEqual([false, true]);
  });

  it("prefers explicit failure, then a usable shell exit code, then legacy text", () => {
    // Intent: authoritative status must work without failure text, but malformed status cannot override legacy output.
    const success = { ...textResult("Error: example"), structuredContent: { exit_code: 0 } };
    expect(inferToolResultIsError("shell", success)).toBe(false);
    expect(inferToolResultIsError("shell", { ...success, isError: true })).toBe(true);
    expect(inferToolResultIsError("shell", { ...success, details: markPiBaseToolErrorDetails({}) })).toBe(true);
    expect(inferToolResultIsError("shell", { ...textResult(""), structuredContent: { exit_code: -1 } })).toBe(true);
    expect(inferToolResultIsError("shell", { ...success, structuredContent: { exit_code: "0" } })).toBe(true);
  });

  it("treats shell and historical bash output as errors only for genuine failure shapes", () => {
    // Intent: bash success output frequently starts with prose, so only a bare
    // Error: line or a trailing failure/timeout footer should count as an error.
    expect(inferToolResultIsError("bash", textResult("Error: command missing"))).toBe(true);
    expect(inferToolResultIsError("bash", textResult("Error: boom\n\nCommand exited with code 2"))).toBe(true);
    expect(inferToolResultIsError("bash", textResult("Error: slow\n\nCommand timed out after 2s"))).toBe(true);
    expect(inferToolResultIsError("bash", textResult("Error: context\nstill running normally"))).toBe(false);
    expect(inferToolResultIsError("bash", textResult("all good"))).toBe(false);
    expect(inferToolResultIsError("shell", textResult("Error: command missing"))).toBe(true);
    expect(inferToolResultIsError("shell", textResult("Error: boom\n\nCommand exited with code 2"))).toBe(true);
    expect(inferToolResultIsError("shell", textResult("Error: slow\n\nCommand timed out after 2s"))).toBe(true);
    expect(inferToolResultIsError("shell", textResult("Error: context\nstill running normally"))).toBe(false);
    expect(inferToolResultIsError("shell", textResult("all good"))).toBe(false);
  });

  it("recognizes negative exit codes and timeout termination footers without misclassifying normal output", () => {
    // Intent: shell/bash fallback inference must cover negative non-zero exit codes and the foreground
    // timeout termination note, while ignoring normal output that happens to mention error strings.
    expect(inferToolResultIsError("shell", textResult("Error: crashed\n\nCommand exited with code -1"))).toBe(true);
    expect(inferToolResultIsError("bash", textResult("Error: killed\n\nCommand exited with code -1073741510"))).toBe(true);
    expect(inferToolResultIsError(
      "shell",
      textResult("Error: Command timed out after 0.1 seconds\n\nTermination was requested. Exit of the entire process tree was not verified."),
    )).toBe(true);
    expect(inferToolResultIsError(
      "shell",
      textResult("Error: partial output\nline 2\n\nCommand timed out after 5 seconds\n\nTermination was requested. Exit of the entire process tree was not verified."),
    )).toBe(true);
    expect(inferToolResultIsError("shell", textResult("Error: header\n\nCommand exited with code 0"))).toBe(false);
    expect(inferToolResultIsError("shell", textResult("normal output\nError: logged\n\nCommand exited with code -1"))).toBe(false);
    expect(inferToolResultIsError(
      "shell",
      textResult("normal output\n\nCommand timed out after 5 seconds\n\nTermination was requested. Exit of the entire process tree was not verified."),
    )).toBe(false);
    expect(inferToolResultIsError(
      "shell",
      textResult("Error: note\n\nTermination was requested. Exit of the entire process tree was not verified."),
    )).toBe(false);
    expect(inferToolResultIsError("shell", textResult("Error: note\n\nCommand exited with code -1\nstill printing"))).toBe(false);
  });

  it("uses prefix heuristics for edit and simple Error: detection for read-like tools", () => {
    // Intent: edit surfaces several structured failure prefixes, while read/write/
    // grep/lsp tools consistently prefix hard failures with Error:.
    expect(inferToolResultIsError("edit", textResult("Could not find old_string"))).toBe(true);
    expect(inferToolResultIsError("edit", textResult("No changes were made"))).toBe(true);
    expect(inferToolResultIsError("edit", textResult("Applied 1 edit"))).toBe(false);
    expect(inferToolResultIsError("grep", textResult("Error: bad pattern"))).toBe(true);
    expect(inferToolResultIsError("lsp_goto_definition", textResult("Error: no server"))).toBe(true);
    expect(inferToolResultIsError("write", textResult("Wrote 3 lines"))).toBe(false);
    expect(inferToolResultIsError("unknown-tool", textResult("Error: anything"))).toBe(false);
  });
});
