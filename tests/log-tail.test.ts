import fs from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readSuffix } from "../src/jobs/log-tail.js";
import { createTempWorkspace } from "./helpers.js";

describe("readSuffix", () => {
  it("reads full files and slices suffixes on UTF-8 boundaries", async () => {
    // Intent: small logs return partial=false, and suffixes cut mid-multibyte sequence skip leading continuation bytes.
    const root = await createTempWorkspace();
    const filePath = join(root, "job.log");
    await writeFile(filePath, "hello", "utf8");
    expect(readSuffix(filePath, 16)).toEqual({ text: "hello", partial: false });

    // "界" is 3 UTF-8 bytes; taking the last 4 bytes of "界界" drops the first 2 bytes of the first char.
    await writeFile(filePath, "界界", "utf8");
    expect(readSuffix(filePath, 4)).toEqual({ text: "界", partial: true });

    expect(() => readSuffix(root, 16)).toThrow("Not a regular log file");
  });

  it("loops short positional reads within the initial file size without failing or over-reading appended data", async () => {
    // Intent: POSIX pread/readSync may return fewer bytes than requested; readSuffix must loop up to
    // the initial snapshot size while ignoring bytes appended after fstatSync.
    const root = await createTempWorkspace();
    const filePath = join(root, "chunked.log");
    await writeFile(filePath, "0123456789abcdefghij", "utf8");

    const originalReadSync = fs.readSync;
    let calls = 0;
    const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: fs.ReadPosition | null) => {
      calls += 1;
      if (calls === 1) {
        fs.appendFileSync(filePath, "APPENDED-LATER", "utf8");
      }
      return originalReadSync(fd, buffer, offset, Math.min(length, 3), position);
    }) as typeof fs.readSync);

    try {
      const result = readSuffix(filePath, 10);
      expect(result).toEqual({ text: "abcdefghij", partial: true });
      expect(calls).toBe(4);
    } finally {
      spy.mockRestore();
    }
    await appendFile(filePath, "");
  });

  it("stops cleanly on premature EOF without returning uninitialized buffer bytes", async () => {
    // Intent: if a log is truncated mid-read, readSuffix must break on 0-byte EOF and decode only read bytes.
    const root = await createTempWorkspace();
    const filePath = join(root, "shrunk.log");
    await writeFile(filePath, "abcdefghij", "utf8");

    const originalReadSync = fs.readSync;
    let calls = 0;
    const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: fs.ReadPosition | null) => {
      calls += 1;
      if (calls === 1) {
        fs.truncateSync(filePath, 4);
        return originalReadSync(fd, buffer, offset, Math.min(length, 4), position);
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof fs.readSync);

    try {
      const result = readSuffix(filePath, 10);
      expect(result).toEqual({ text: "abcd", partial: false });
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});
