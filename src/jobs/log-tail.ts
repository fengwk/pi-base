import fs from "node:fs";

/** Positional reads bounded by the initial file size, even if a descendant keeps appending. */
export function readSuffix(path: string, limit: number) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) throw new Error("Not a regular log file");
    const { size } = info;
    const start = Math.max(0, size - Math.max(0, limit));
    const targetLength = size - start;
    const buffer = Buffer.allocUnsafe(targetLength);
    let total = 0;
    while (total < targetLength) {
      const bytes = fs.readSync(fd, buffer, total, targetLength - total, start + total);
      if (bytes === 0) break;
      total += bytes;
    }
    let offset = 0;
    while (start && offset < total && (buffer[offset] & 0xc0) === 0x80) offset++;
    return { text: buffer.toString("utf8", offset, total), partial: start > 0 };
  } finally { fs.closeSync(fd); }
}
