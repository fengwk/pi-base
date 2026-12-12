import fs from "node:fs";

/** One positional read from a fixed-size snapshot, even if a descendant keeps appending. */
export function readSuffix(path: string, limit: number) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) throw new Error("Not a regular log file");
    const { size } = info;
    const start = Math.max(0, size - limit);
    const buffer = Buffer.allocUnsafe(size - start);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    if (bytes !== buffer.length) throw new Error("Incomplete log snapshot");
    let offset = 0;
    while (start && offset < bytes && (buffer[offset] & 0xc0) === 0x80) offset++;
    return { text: buffer.toString("utf8", offset), partial: start > 0 };
  } finally { fs.closeSync(fd); }
}
