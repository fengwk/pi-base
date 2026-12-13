import { sanitizeTerminalLine } from "../../text-sanitize.js";
import { readSuffix } from "../log-tail.js";

/** Read only a bounded suffix, even for large logs or a single very long line. */
export function readLogTail(path: string, lineCount: number): string[] {
  if (lineCount <= 0) return [];
  try {
    const { text, partial } = readSuffix(path, 16 * 1024);
    if (!text) return [];
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    if (partial && lines.length > 1) lines.shift();
    return lines.slice(-lineCount).map(sanitizeTerminalLine);
  } catch {
    // Writers may not have opened the log yet, or may already have removed it.
    return [];
  }
}
