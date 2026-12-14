import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { hasPiBaseToolErrorMarker } from "./tool-error-marker.js";

function combineTextContent(result: Pick<AgentToolResult<any>, "content">): string {
  return Array.isArray(result?.content)
    ? result.content.filter((item: any) => item?.type === "text").map((item: any) => String(item.text ?? "")).join("\n\n")
    : "";
}

const BASH_EXIT_ERROR_RE = /\n\nCommand exited with code -?[1-9]\d*\s*$/i;
const BASH_TIMEOUT_ERROR_RE = /(?:^Error:\s*|\n\n)Command timed out(?: after [^\n]+)?(?:\n\nTermination was requested\. Exit of the entire process tree was not verified\.)?\s*$/i;

function inferBashError(text: string): boolean {
  if (!text.startsWith("Error:")) return false;
  if (!text.includes("\n")) return true;
  if (BASH_EXIT_ERROR_RE.test(text)) return true;
  if (BASH_TIMEOUT_ERROR_RE.test(text)) return true;
  return false;
}

export function inferToolResultIsError(toolName: string, result: Pick<AgentToolResult<any>, "content" | "details"> & { isError?: boolean; structuredContent?: unknown }): boolean {
  if (result.isError === true) return true;
  if (hasPiBaseToolErrorMarker(result.details)) return true;
  if (toolName === "shell" || toolName === "bash") {
    const status = result.structuredContent;
    if (status && typeof status === "object" && !Array.isArray(status) && "exit_code" in status) {
      const code = status.exit_code;
      if (typeof code === "number" && Number.isSafeInteger(code)) return code !== 0;
    }
  }
  const text = combineTextContent(result).trimStart();
  if (!text) return false;

  if (toolName === "edit") {
    return text.startsWith("Error:") || text.startsWith("Could not find") || text.startsWith("Found ") || text.startsWith("File ") || text.startsWith("No changes") || text.startsWith("old_string") || text.startsWith("new_string");
  }

  if (toolName === "shell" || toolName === "bash") {
    return inferBashError(text);
  }

  if (toolName === "read" || toolName === "write" || toolName === "grep" || toolName.startsWith("lsp_")) {
    return text.startsWith("Error:");
  }

  return false;
}
