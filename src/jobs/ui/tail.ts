import { stripVTControlCharacters } from "node:util";
import { readSuffix } from "../log-tail.js";

/** Read only a bounded suffix, even for large logs or a single very long line. */
export function readLogTail(path: string, lineCount: number): string[] {
  if (lineCount <= 0) return [];
  try {
    const { text, partial } = readSuffix(path, 16 * 1024);
    if (!text) return [];
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    if (partial && lines.length > 1) lines.shift();
    return lines.slice(-lineCount).map((line) => stripVTControlCharacters(line).replace(/[\x00-\x1f\x7f-\x9f]/g, " "));
  } catch {
    // Writers may not have opened the log yet, or may already have removed it.
    return [];
  }
}
