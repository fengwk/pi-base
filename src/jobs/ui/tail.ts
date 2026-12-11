import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

const MAX_TAIL_BYTES = 16 * 1024;

/** Read only a bounded suffix, even for large logs or a single very long line. */
export function readLogTail(path: string, lineCount: number): string[] {
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - MAX_TAIL_BYTES);
      const buffer = Buffer.allocUnsafe(size - start);
      const bytes = readSync(fd, buffer, 0, buffer.length, start);
      if (!bytes) return [];
      const text = buffer.toString("utf8", 0, bytes);
      const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
      if (start && lines.length > 1) lines.shift();
      return lines.slice(-lineCount).map((line) => stripVTControlCharacters(line).replace(/[\x00-\x1f\x7f-\x9f]/g, " "));
    } finally {
      closeSync(fd);
    }
  } catch {
    // Writers may not have opened the log yet, or may already have removed it.
    return [];
  }
}
