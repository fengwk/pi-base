import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { isInsideGitRepository } from "./git-root.js";
import { ensureTool } from "./internal/pi-coding-agent-utils.js";
import { normalizeToLF } from "./line-endings.js";
import { describeToolWorkdirForDisplay, relativePathWithinRoot, resolveToolPath, resolveToolWorkdir } from "./path-utils.js";
import { createGracefulTerminator } from "./process-termination.js";
import { formatOptionalArgs, shortenHomePath, styleAccent, styleMuted, styleOutput, styleToolTitle } from "./render.js";
import {
  BinaryFileError,
  type DecodedTextFile,
  MAX_TEXT_FILE_BYTES,
  TEXT_FILE_PROBE_BYTES,
  type TextFileMetadata,
  decodeTextFile,
  formatTextFileError,
  inspectTextFilePrefix,
  looksLikeBinary,
} from "./text-codec.js";
import { createTimeoutSignal, parsePositiveNumber, parseTimeoutSeconds } from "./timeout.js";

const DEFAULT_LIMIT = 100;
const DEFAULT_TIMEOUT_SECONDS = 15;
/** Declarations and invalid UTF-8 (decoded as U+FFFD by the pre-pass). */
const DECODE_CANDIDATE_PATTERN = "coding[:=]|charset|<\\?xml|pageEncoding|\\x{FFFD}";
/** Leading NUL catches UTF-32LE (sniffed as UTF-16LE + NUL) and UTF-32BE BOMs in PCRE2 --text mode. */
const PCRE2_DECODE_CANDIDATE_PATTERN = `^\\x00|${DECODE_CANDIDATE_PATTERN}|\\r`;
const FALLBACK_TEXT_CANDIDATE_PATTERN = `${DECODE_CANDIDATE_PATTERN}|\\r(?:[^\\n]|\\z)`;
const FALLBACK_UTF32_CANDIDATE_PATTERN = "^\\x00";
const NOT_SEARCHED_NOTICE_LIMIT = 10;
/** Decoded-text searches run as separate ripgrep processes, so keep the fan-out bounded. */
const DECODED_SEARCH_CONCURRENCY = 8;
/** Total raw bytes allowed in flight across concurrent full-file decodes. */
const MAX_CONCURRENT_DECODE_BYTES = MAX_TEXT_FILE_BYTES;
// Displayed budget per line, counted in Unicode code points so surrogate
// pairs are never split when excerpts are cut.
const GREP_MAX_LINE_LENGTH = 500;
export type GrepFactory = (cwd: string) => { execute: (toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx?: any) => Promise<any> };

function parseGrepLimit(value: unknown, defaultValue: number): number {
  const parsed = parsePositiveNumber(value, "limit", defaultValue);
  return Math.max(1, Math.floor(parsed));
}

function explainRegexParseError(message: string, literal: boolean): string {
  if (literal || !/\bregex parse error\b/i.test(message)) return message;
  return `${message}\n\nThe pattern was parsed as a regular expression, but its syntax is invalid.`;
}

function formatGrepPattern(value: unknown): string {
  if (value === undefined || value === null) return "<missing-pattern>";
  return JSON.stringify(String(value));
}

export function formatGrepCall(args: any, theme: any, cwd?: string): string {
  const pattern = formatGrepPattern(args?.pattern);
  const searchPath = shortenHomePath(String(args?.path ?? "<missing-path>"));
  const { rawWorkdir, usedDefault } = describeToolWorkdirForDisplay(args?.workdir, cwd);
  const workdir = usedDefault ? "" : `${styleMuted(theme, " from ")}${styleAccent(theme, shortenHomePath(rawWorkdir))}`;
  const suffix = formatOptionalArgs([
    ["include", args?.include],
    ["ignore_case", args?.ignore_case === true ? true : undefined],
    ["literal", args?.literal === true ? true : undefined],
    ["multiline", args?.multiline === true ? true : undefined],
    ["limit", args?.limit],
    ["timeout_seconds", args?.timeout_seconds],
  ]);
  return `${styleToolTitle(theme, "grep")} ${styleOutput(theme, pattern)} ${styleMuted(theme, "in")} ${styleAccent(theme, searchPath)}${workdir}${styleOutput(theme, suffix)}`;
}

interface FilePrefixProbe {
  size: number;
  prefix: Buffer;
  /** True when EOF was reached during the bounded read, so `prefix` holds the full file. */
  eof: boolean;
}

/** Reads at most `TEXT_FILE_PROBE_BYTES` from a file along with its size in one open handle. */
async function probeFilePrefix(filePath: string | Buffer): Promise<FilePrefixProbe> {
  const handle = await open(filePath, "r");
  try {
    const fileStat = await handle.stat();
    const prefix = Buffer.allocUnsafe(TEXT_FILE_PROBE_BYTES);
    let offset = 0;
    let eof = false;
    while (offset < prefix.length) {
      const { bytesRead } = await handle.read(prefix, offset, prefix.length - offset, offset);
      if (bytesRead === 0) {
        eof = true;
        break;
      }
      offset += bytesRead;
    }
    return { size: fileStat.size, prefix: prefix.subarray(0, offset), eof };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The built-in grep implementation reads files itself, so only its binary verdict comes from the codec. */
async function hasBinaryPrefix(filePath: string): Promise<boolean> {
  const { prefix } = await probeFilePrefix(filePath);
  return looksLikeBinary(prefix);
}

/** Caps both worker fan-out and total in-flight raw bytes across concurrent decoded-file reads. */
export class DecodeMemoryBudget {
  private activeTasks = 0;
  private activeBytes = 0;
  private waiters: Array<{
    cost: number;
    resolve: () => void;
    cleanup: () => void;
  }> = [];

  constructor(
    private readonly maxConcurrency: number,
    private readonly maxBytes: number,
  ) {}

  private canStart(cost: number): boolean {
    return this.activeTasks < this.maxConcurrency
      && (this.activeTasks === 0 || this.activeBytes + cost <= this.maxBytes);
  }

  private drain(): void {
    for (let index = 0; index < this.waiters.length; ) {
      const waiter = this.waiters[index]!;
      if (!this.canStart(waiter.cost)) {
        index++;
        continue;
      }
      this.waiters.splice(index, 1);
      waiter.cleanup();
      this.activeTasks++;
      this.activeBytes += waiter.cost;
      waiter.resolve();
    }
  }

  async run<T>(rawCost: number, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new Error("Operation aborted");
    const cost = Math.min(Math.max(1, rawCost), this.maxBytes);
    if (this.canStart(cost)) {
      this.activeTasks++;
      this.activeBytes += cost;
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error("Operation aborted"));
        };
        const entry = {
          cost,
          resolve,
          cleanup: () => signal?.removeEventListener("abort", onAbort),
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(entry);
      });
    }
    try {
      return await fn();
    } finally {
      this.activeTasks--;
      this.activeBytes -= cost;
      this.drain();
    }
  }
}

interface GrepSearchOptions {
  pattern: string;
  /** Path as the caller wrote it, for messages. */
  displayPath: string;
  absolutePath: string;
  searchPathIsDirectory: boolean;
  /** False when the single-file path does not exist yet: ripgrep reports that itself. */
  existingFile: boolean;
  include?: string;
  caseInsensitive?: boolean;
  literal?: boolean;
  multiline?: boolean;
  limit: number;
}

interface GrepMatch {
  /** Byte identity of the absolute path, so non-UTF-8 names still match a pre-pass entry. */
  fileKey: string;
  /** Absolute path bytes for reading the file back. */
  filePathBytes: Buffer;
  /** Absolute path for display, decoded as UTF-8. */
  absolutePath: string;
  lineNumber: number;
  lineText?: string;
  submatches?: RipgrepSubmatch[];
}

interface RipgrepSubmatch {
  // UTF-8 byte offsets relative to the start of the raw "lines" block.
  start: number;
  end: number;
}

// Ripgrep roots --glob at its own process cwd, and it never matches a leading "./"
// glob ("./src/*.ts" finds nothing). Strip leading "./" while keeping "!" negation.
function normalizeIncludeGlob(include: string): string {
  return include.replace(/^(!?)(?:\.\/)+/, "$1");
}

interface RipgrepMatchEvent {
  fileKey: string;
  filePathBytes: Buffer;
  absolutePath: string;
  lineNumber?: number;
  lineText?: string;
  submatches?: RipgrepSubmatch[];
}

/** A path keeps its bytes as identity; only its display copy is decoded as UTF-8. */
interface ResolvedGrepPath {
  fileKey: string;
  filePathBytes: Buffer;
  absolutePath: string;
}

function resolvedGrepPath(filePathBytes: Buffer): ResolvedGrepPath {
  return {
    fileKey: filePathBytes.toString("latin1"),
    filePathBytes,
    absolutePath: filePathBytes.toString("utf8"),
  };
}

function pathIsAbsoluteBytes(filePathBytes: Buffer): boolean {
  return filePathBytes[0] === 0x2f || (filePathBytes[1] === 0x3a && filePathBytes[0] !== undefined);
}

/** Directory searches print paths relative to the search root; absolute output passes through. */
function absolutePathBytes(filePathBytes: Buffer, options: GrepSearchOptions): Buffer {
  if (pathIsAbsoluteBytes(filePathBytes) || !options.searchPathIsDirectory) return filePathBytes;
  const prefix = filePathBytes.subarray(0, 2).toString("latin1");
  const relative = prefix === "./" || prefix === `.${path.sep}` ? filePathBytes.subarray(2) : filePathBytes;
  const root = options.absolutePath.endsWith(path.sep) ? options.absolutePath : `${options.absolutePath}${path.sep}`;
  return Buffer.concat([Buffer.from(root, "utf8"), relative]);
}

function parseRipgrepSubmatches(value: unknown): RipgrepSubmatch[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const submatches: RipgrepSubmatch[] = [];
  for (const item of value) {
    const start = (item as { start?: unknown } | null)?.start;
    const end = (item as { end?: unknown } | null)?.end;
    if (typeof start === "number" && typeof end === "number" && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start) {
      submatches.push({ start, end });
    }
  }
  return submatches.length > 0 ? submatches : undefined;
}

function parseRipgrepMatchEvent(line: string, options: GrepSearchOptions): RipgrepMatchEvent | null {
  let event: any;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (event.type !== "match") return null;
  const rawPath = event.data?.path as { text?: unknown; bytes?: unknown } | undefined;
  let filePathBytes: Buffer | undefined;
  if (typeof rawPath?.bytes === "string") {
    filePathBytes = absolutePathBytes(Buffer.from(rawPath.bytes, "base64"), options);
  } else if (typeof rawPath?.text === "string") {
    const base = options.searchPathIsDirectory ? options.absolutePath : process.cwd();
    filePathBytes = Buffer.from(path.resolve(base, rawPath.text), "utf8");
  }
  if (!filePathBytes) return null;
  return {
    ...resolvedGrepPath(filePathBytes),
    lineNumber: typeof event.data?.line_number === "number" ? event.data.line_number : undefined,
    lineText: typeof event.data?.lines?.text === "string" ? event.data.lines.text : undefined,
    submatches: parseRipgrepSubmatches(event.data?.submatches),
  };
}

interface RipgrepPathListResult {
  paths: Map<string, Buffer>;
  code: number | null;
  stderr: string;
  error?: Error;
  stoppedByCaller: boolean;
}

// Bound both an unterminated record and the retained map, even for very short names.
const MAX_RG_PATH_BYTES = 128 * 1024;
const MAX_RG_PATH_LIST_BYTES = 128 * 1024 * 1024;

/** Collect NUL-delimited paths without losing non-UTF-8 filename bytes. */
function listRipgrepPaths(
  rgPath: string, args: string[], options: GrepSearchOptions, signal?: AbortSignal, required = false,
): { result: Promise<RipgrepPathListResult>; stop: () => void } {
  if (signal?.aborted) {
    return {
      result: required
        ? Promise.reject(new Error("Operation aborted"))
        : Promise.resolve({ paths: new Map(), code: null, stderr: "", error: new Error("Operation aborted"), stoppedByCaller: false }),
      stop: () => undefined,
    };
  }
  const child = spawn(rgPath, args, {
    cwd: options.searchPathIsDirectory ? options.absolutePath : undefined,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const terminator = createGracefulTerminator(child);
  const paths = new Map<string, Buffer>();
  let remaining = MAX_RG_PATH_LIST_BYTES;
  let pending: Buffer | undefined;
  let pendingLength = 0;
  let parseError: Error | undefined;
  let stderr = "";
  let settled = false;
  let stoppedByCaller = false;
  child.stdout.on("data", (chunk: Buffer) => {
    if (settled || parseError || stoppedByCaller || signal?.aborted) return;
    try {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(0, start);
        const part = chunk.subarray(start, end === -1 ? chunk.length : end);
        if (pendingLength + part.length > MAX_RG_PATH_BYTES) throw new Error("ripgrep path exceeds 128 KiB");
        if (end === -1 || pendingLength) {
          pending ??= Buffer.allocUnsafe(MAX_RG_PATH_BYTES);
          part.copy(pending, pendingLength);
          pendingLength += part.length;
          if (end === -1) break;
        }
        const entry = pendingLength ? pending!.subarray(0, pendingLength) : part;
        pendingLength = 0;
        start = end + 1;
        if (!entry.length) continue;
        const bytes = absolutePathBytes(entry, options);
        const key = bytes.toString("latin1");
        if (paths.has(key)) continue;
        // Estimate storage for the key, bytes and per-entry Buffer/Map overhead.
        remaining -= 2 * bytes.length + 192;
        if (remaining < 0) throw new Error("ripgrep path list exceeds memory budget; narrow the search path");
        // Absolute paths may still reference the reusable scratch buffer or a whole stdout chunk.
        paths.set(key, bytes === entry ? Buffer.from(bytes) : bytes);
      }
    } catch (error) {
      parseError = error instanceof Error ? error : new Error(String(error));
      paths.clear();
      terminator.terminate();
    }
  });
  child.stderr?.on("data", (chunk) => {
    if (stderr.length < 65536) stderr += chunk.toString();
  });
  const onAbort = () => terminator.terminate();
  const stop = () => {
    stoppedByCaller = true;
    terminator.terminate();
  };
  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
    terminator.cleanup();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const result = new Promise<RipgrepPathListResult>((resolve, reject) => {
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    child.on("error", (error) => {
      const wrapped = new Error(`Failed to run ripgrep: ${error.message}`);
      settle(() => {
        if (required) reject(wrapped);
        else resolve({ paths: new Map(), code: null, stderr, error: wrapped, stoppedByCaller });
      });
    });
    child.on("close", (code, exitSignal) => {
      settle(() => {
        if (signal?.aborted) {
          const aborted = new Error("Operation aborted");
          if (required) reject(aborted);
          else resolve({ paths: new Map(), code, stderr, error: aborted, stoppedByCaller });
          return;
        }
        if (parseError) {
          if (required) reject(parseError);
          else resolve({ paths, code, stderr, error: parseError, stoppedByCaller });
          return;
        }
        if (code !== 0 && code !== 1) {
          const failure = new Error(
            stderr.trim() || (code !== null ? `ripgrep exited with code ${code}` : `ripgrep terminated by signal ${exitSignal ?? "unknown"}`),
          );
          if (required) {
            reject(failure);
            return;
          }
          resolve({ paths, code, stderr, error: stoppedByCaller ? undefined : failure, stoppedByCaller });
          return;
        }
        resolve({ paths, code, stderr, stoppedByCaller });
      });
    });
  });
  return { result, stop };
}

interface DirectoryFilter {
  args: string[];
  batches: string[][];
  bytePaths?: Map<string, Buffer>;
}

async function directoryFilter(rgPath: string, options: GrepSearchOptions, signal?: AbortSignal): Promise<DirectoryFilter> {
  const args = ["--hidden"];
  if (!await isInsideGitRepository(options.absolutePath, signal)) args.push("--no-require-git");
  const batches = [["."]];
  if (!options.include) return { args, batches };
  const glob = normalizeIncludeGlob(options.include);
  if (glob.startsWith("!")) return { args: [...args, "--glob", glob], batches };
  // Types narrow the native walk without overriding ignore, unlike positive --glob.
  if (/^[\w.*?-]+$/.test(glob)) return { args: [...args, "--type-add", `grepinclude:${glob}`, "--type", "grepinclude"], batches };

  // Intersect two name-only listings before either content scan opens files.
  // The positive glob listing preserves rg's glob semantics; the plain listing
  // independently enforces ignore rules that a positive glob can override.
  const list = (filters: string[]) => listRipgrepPaths(rgPath,
    ["--no-config", ...args, "--files", "--null", ...filters, "--", "."], options, signal, true).result;
  const { paths: matching } = await list(["--glob", glob]);
  if (matching.size === 0) return { args: [], batches: [] };
  const { paths: visible } = await list([]);
  const utf8Paths: ResolvedGrepPath[] = [];
  const bytePaths = new Map<string, Buffer>();
  for (const [key, bytes] of visible) {
    if (!matching.has(key)) continue;
    if (isUtf8(bytes)) utf8Paths.push(resolvedGrepPath(bytes));
    else bytePaths.set(key, bytes);
  }
  return { args: [], batches: utf8BatchChunks(utf8Paths).map((chunk) => chunk.map((file) => file.absolutePath)), bytePaths };
}

interface DecodeCandidateScanResult {
  paths: Map<string, Buffer>;
  preScanError?: string;
}

function scanDecodeCandidates(rgPath: string, options: GrepSearchOptions, filter: DirectoryFilter, signal?: AbortSignal) {
  const baseArgs = ["--no-config", ...filter.args, "--files-with-matches", "--ignore-case", "--encoding", "utf-8", "--null"];
  let activeScan: ReturnType<typeof listRipgrepPaths> | undefined;
  let stopped = false;
  const candidates = (async (): Promise<DecodeCandidateScanResult> => {
    // Node cannot pass byte filenames to rg; let the bounded codec pass read them directly.
    const paths = new Map(filter.bytePaths);
    let preScanError: string | undefined;
    let usePcre2 = true;
    const recordFailure = (res: RipgrepPathListResult) => {
      if (stopped || signal?.aborted || !res.error) return;
      preScanError ??= res.error.message;
    };
    const runScan = (extraArgs: string[], pattern: string, batch: string[]) => {
      activeScan = listRipgrepPaths(rgPath, [...baseArgs, ...extraArgs, "--", pattern, ...batch], options, signal);
      return activeScan.result;
    };
    for (const batch of filter.batches) {
      if (stopped || signal?.aborted) break;
      if (usePcre2) {
        // PCRE2 + --crlf streams line-by-line without buffering whole files, and --text lets
        // leading-NUL detection catch UTF-32LE/BE BOMs while decodeCandidates drops binaries via an 8 KiB probe.
        const result = await runScan(["--text", "--crlf", "--pcre2"], PCRE2_DECODE_CANDIDATE_PATTERN, batch);
        if (result.code === 2 && /PCRE2 is not available/i.test(result.stderr) && !stopped && !signal?.aborted) {
          usePcre2 = false;
        } else {
          for (const [key, bytes] of result.paths) paths.set(key, bytes);
          recordFailure(result);
          continue;
        }
      }
      if (stopped || signal?.aborted) break;
      // Builds without PCRE2 keep text multiline scanning without --text (fast binary skip),
      // plus a fast line-mode --text pass for UTF-32 BOM leading NULs.
      const textResult = await runScan(["--multiline"], FALLBACK_TEXT_CANDIDATE_PATTERN, batch);
      for (const [key, bytes] of textResult.paths) paths.set(key, bytes);
      recordFailure(textResult);
      if (stopped || signal?.aborted) break;
      const bomResult = await runScan(["--text"], FALLBACK_UTF32_CANDIDATE_PATTERN, batch);
      for (const [key, bytes] of bomResult.paths) paths.set(key, bytes);
      recordFailure(bomResult);
    }
    return { paths, preScanError };
  })();
  return { candidates, stop: () => { stopped = true; activeScan?.stop(); } };
}

interface DecodedCandidates {
  /** Files that must be searched on their decoded text instead of ripgrep's raw matches. */
  replacements: Map<string, GrepMatch[]>;
  /** Rejected files by key, with the absolute path shown in the notice. */
  skipped: Map<string, string>;
}

/**
 * Windows limits a command line to 32767 characters, so batched file paths stay
 * well below that; POSIX argument limits are far larger.
 */
const UTF8_BATCH_ARGUMENT_BUDGET = 16 * 1024;

/** Splits candidates into stable, argument-length-bounded batches. */
function utf8BatchChunks(candidates: readonly ResolvedGrepPath[]): ResolvedGrepPath[][] {
  const chunks: ResolvedGrepPath[][] = [];
  let chunk: ResolvedGrepPath[] = [];
  let used = 0;
  for (const candidate of candidates) {
    const size = Buffer.byteLength(candidate.absolutePath, "utf8") + 1;
    if (chunk.length > 0 && used + size > UTF8_BATCH_ARGUMENT_BUDGET) {
      chunks.push(chunk);
      chunk = [];
      used = 0;
    }
    chunk.push(candidate);
    used += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

/**
 * Outcome of one batch. Exit code 2 means one listed file disappeared or became
 * unreadable; ripgrep still prints the other files' matches, so the caller falls
 * back to the per-file search instead of losing the whole batch.
 */
interface Utf8BatchResult {
  matches: GrepMatch[];
  /** True when ripgrep exited 2 for a missing or unreadable listed file. */
  partial: boolean;
}

/**
 * `--max-count` requires an integer; request `limit + 1` so lookahead
 * truncation detection works identically across batched and stdin searches.
 */
function perFileMatchBound(limit: number): string {
  const bound = Math.min(Math.max(1, Math.floor(limit)) + 1, Number.MAX_SAFE_INTEGER);
  return String(bound);
}

/** True when ripgrep's file search would not count lines the way read does. */
function needsNormalizedLineSearch(text: string): boolean {
  return /\r(?!\n)/.test(text);
}

/** Runs one argument-bounded batch over explicit files, decoding them like read. */
async function searchUtf8Batch(
  rgPath: string,
  args: readonly string[],
  options: GrepSearchOptions,
  signal?: AbortSignal,
): Promise<Utf8BatchResult> {
  if (signal?.aborted) throw new Error("Operation aborted");
  return new Promise((resolve, reject) => {
    // A directory search runs inside the search root; a single file is an absolute path.
    const child = spawn(rgPath, args, {
      cwd: options.searchPathIsDirectory ? options.absolutePath : undefined,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const terminator = createGracefulTerminator(child);
    const rl = createInterface({ input: child.stdout });
    const matches: GrepMatch[] = [];
    let stderr = "";
    let settled = false;
    const cleanup = () => {
      rl.close();
      signal?.removeEventListener("abort", onAbort);
      terminator.cleanup();
    };
    const onAbort = () => terminator.terminate();
    // An already-aborted signal never fires its listener, so check both ways.
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    rl.on("line", (line) => {
      const match = parseRipgrepMatchEvent(line, options);
      if (match && match.lineNumber !== undefined) matches.push({ ...match, lineNumber: match.lineNumber });
    });
    child.on("error", (error) => {
      cleanup();
      if (!settled) {
        settled = true;
        reject(new Error(`Failed to run ripgrep: ${error.message}`));
      }
    });
    child.on("close", (code) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (signal?.aborted) {
        reject(new Error("Operation aborted"));
        return;
      }
      if (code === 2) {
        resolve({ matches, partial: true });
        return;
      }
      if (code !== 0 && code !== 1) {
        reject(new Error(stderr.trim() || `ripgrep exited with code ${code}`));
        return;
      }
      resolve({ matches, partial: false });
    });
  });
}

/**
 * Re-searches undeclared invalid UTF-8 candidates with `--encoding utf-8`, which
 * reproduces read's replacement decoding, in batches instead of one process per
 * file. Every batch path keeps a match list, so raw results are replaced even
 * when the decoded search finds nothing. A batch that exits 2 is searched again
 * per file, where an unreadable file becomes a not-searched entry.
 */
async function searchInvalidUtf8Files(
  rgPath: string,
  candidates: readonly ResolvedGrepPath[],
  options: GrepSearchOptions,
  signal: AbortSignal | undefined,
  skipped: Map<string, string>,
): Promise<Map<string, GrepMatch[]>> {
  const grouped = new Map<string, GrepMatch[]>();
  for (const candidate of candidates) grouped.set(candidate.fileKey, []);
  const fixedArgs = ["--no-config", "--json", "--line-number", "--color=never", "--encoding", "utf-8"];
  if (options.multiline) fixedArgs.push("--multiline");
  if (options.caseInsensitive) fixedArgs.push("--ignore-case");
  if (options.literal) fixedArgs.push("--fixed-strings");
  // The per-file bound matches the decoded stdin search's --max-count.
  fixedArgs.push("--max-count", perFileMatchBound(options.limit), "--", options.pattern);
  for (const chunk of utf8BatchChunks(candidates)) {
    const batch = await searchUtf8Batch(rgPath, [...fixedArgs, ...chunk.map((candidate) => candidate.absolutePath)], options, signal);
    if (!batch.partial) {
      for (const match of batch.matches) grouped.get(match.fileKey)?.push(match);
      continue;
    }
    for (const candidate of chunk) {
      grouped.set(candidate.fileKey, await searchDecodedFile(rgPath, candidate, fixedArgs, options, signal, skipped));
    }
  }
  return grouped;
}

/** Searches one decoded file, recording it as not searched when it cannot be read or exceeds 64 MiB. */
async function searchDecodedFile(
  rgPath: string,
  resolved: ResolvedGrepPath,
  utf8BatchFixedArgs: readonly string[],
  options: GrepSearchOptions,
  signal: AbortSignal | undefined,
  skipped: Map<string, string>,
): Promise<GrepMatch[]> {
  let probe: FilePrefixProbe;
  try {
    probe = await probeFilePrefix(resolved.filePathBytes);
  } catch {
    skipped.set(resolved.fileKey, resolved.absolutePath);
    return [];
  }
  if (probe.size > MAX_TEXT_FILE_BYTES) {
    if (!isUtf8(resolved.filePathBytes)) {
      skipped.set(resolved.fileKey, resolved.absolutePath);
      return [];
    }
    try {
      const single = await searchUtf8Batch(rgPath, [...utf8BatchFixedArgs, resolved.absolutePath], options, signal);
      if (single.partial) {
        skipped.set(resolved.fileKey, resolved.absolutePath);
        return [];
      }
      return single.matches;
    } catch (error) {
      if (signal?.aborted) throw error;
      skipped.set(resolved.fileKey, resolved.absolutePath);
      return [];
    }
  }
  let decoded: DecodedTextFile;
  try {
    const bytes = probe.eof ? probe.prefix : await readFile(resolved.filePathBytes);
    decoded = decodeTextFile(bytes, resolved.absolutePath);
  } catch (error) {
    if (!(error instanceof BinaryFileError)) skipped.set(resolved.fileKey, resolved.absolutePath);
    return [];
  }
  try {
    return await searchDecodedText(rgPath, decoded.text, resolved, options, signal);
  } catch (error) {
    // The fallback exists because the file may have vanished; it must not sink the batch.
    if (signal?.aborted) throw error;
    skipped.set(resolved.fileKey, resolved.absolutePath);
    return [];
  }
}

type LargeUtf8ProbeOutcome = "valid-utf8" | "invalid-utf8" | "lone-cr" | "error";

/** Classifies a >64 MiB UTF-8 file with streaming rg so plain/invalid UTF-8 never loads into Node RAM. */
async function probeLargeUtf8File(
  rgPath: string,
  absolutePath: string,
  options: GrepSearchOptions,
  signal?: AbortSignal,
): Promise<LargeUtf8ProbeOutcome> {
  const baseArgs = ["--no-config", "--files-with-matches", "--encoding", "utf-8", "--null"];
  let crRes = await listRipgrepPaths(rgPath, [...baseArgs, "--crlf", "--pcre2", "--", "\\r", absolutePath], options, signal).result;
  if (crRes.code === 2 && /PCRE2 is not available/i.test(crRes.stderr) && !signal?.aborted) {
    crRes = await listRipgrepPaths(rgPath, [...baseArgs, "--multiline", "--", "\\r(?:[^\\n]|\\z)", absolutePath], options, signal).result;
  }
  if (signal?.aborted) throw new Error("Operation aborted");
  if (crRes.error) return "error";
  if (crRes.code === 0) return "lone-cr";

  const invalidRes = await listRipgrepPaths(rgPath, [...baseArgs, "--", "\\x{FFFD}", absolutePath], options, signal).result;
  if (signal?.aborted) throw new Error("Operation aborted");
  if (invalidRes.error) return "error";
  return invalidRes.code === 0 ? "invalid-utf8" : "valid-utf8";
}

async function decodeCandidates(
  rgPath: string,
  paths: Map<string, Buffer>,
  options: GrepSearchOptions,
  signal?: AbortSignal,
  bytePaths?: ReadonlyMap<string, Buffer>,
): Promise<DecodedCandidates> {
  const replacements = new Map<string, GrepMatch[]>();
  const skipped = new Map<string, string>();
  const invalidUtf8: ResolvedGrepPath[] = [];
  const entries = [...paths.entries()];
  const budget = new DecodeMemoryBudget(DECODED_SEARCH_CONCURRENCY, MAX_CONCURRENT_DECODE_BYTES);

  const decodeOne = async ([fileKey, filePathBytes]: [string, Buffer]): Promise<void> => {
    if (signal?.aborted) throw new Error("Operation aborted");
    const resolved = resolvedGrepPath(filePathBytes);
    let probe: FilePrefixProbe;
    let metadata: TextFileMetadata;
    try {
      probe = await probeFilePrefix(filePathBytes);
      metadata = inspectTextFilePrefix(probe.prefix, resolved.absolutePath);
    } catch (error) {
      // Binary files are not text at all; other rejections mean the file cannot be searched as text.
      if (error instanceof BinaryFileError) replacements.set(fileKey, []);
      else skipped.set(fileKey, resolved.absolutePath);
      return;
    }

    if (probe.size > MAX_TEXT_FILE_BYTES) {
      if (metadata.encoding.name !== "UTF-8" || !isUtf8(filePathBytes)) {
        skipped.set(fileKey, resolved.absolutePath);
        return;
      }
      const outcome = await probeLargeUtf8File(rgPath, resolved.absolutePath, options, signal);
      if (outcome === "valid-utf8") return;
      if (outcome === "invalid-utf8") {
        invalidUtf8.push(resolved);
        return;
      }
      skipped.set(fileKey, resolved.absolutePath);
      return;
    }

    await budget.run(probe.size, signal, async () => {
      let bytes: Buffer;
      let decoded: DecodedTextFile;
      try {
        bytes = probe.eof ? probe.prefix : await readFile(filePathBytes);
        decoded = decodeTextFile(bytes, resolved.absolutePath);
      } catch (error) {
        if (error instanceof BinaryFileError) replacements.set(fileKey, []);
        else skipped.set(fileKey, resolved.absolutePath);
        return;
      }
      // Non-UTF-8 declarations/BOMs and lone CR differ from the main file search.
      if (decoded.encoding.name !== "UTF-8" || needsNormalizedLineSearch(decoded.text)) {
        replacements.set(fileKey, await searchDecodedText(rgPath, decoded.text, resolved, options, signal));
        return;
      }
      // Valid UTF-8 needs no replacement unless an explicit byte path was left
      // out of the main search because Node cannot pass its name as an argument.
      if (isUtf8(bytes) && !bytePaths?.has(fileKey)) return;
      if (!isUtf8(filePathBytes)) {
        replacements.set(fileKey, await searchDecodedText(rgPath, decoded.text, resolved, options, signal));
        return;
      }
      invalidUtf8.push(resolved);
    });
  };

  let nextIndex = 0;
  const workerCount = Math.min(DECODED_SEARCH_CONCURRENCY, entries.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < entries.length) {
      if (signal?.aborted) throw new Error("Operation aborted");
      const entry = entries[nextIndex++]!;
      await decodeOne(entry);
    }
  }));
  if (invalidUtf8.length > 0) {
    invalidUtf8.sort((left, right) => left.fileKey < right.fileKey ? -1 : left.fileKey > right.fileKey ? 1 : 0);
    for (const [fileKey, matches] of await searchInvalidUtf8Files(rgPath, invalidUtf8, options, signal, skipped)) {
      replacements.set(fileKey, matches);
    }
  }
  return { replacements, skipped };
}

/** Runs the same ripgrep engine over decoded UTF-8 text so line numbers match read. */
async function searchDecodedText(
  rgPath: string,
  text: string,
  resolved: ResolvedGrepPath,
  options: GrepSearchOptions,
  signal?: AbortSignal,
): Promise<GrepMatch[]> {
  if (signal?.aborted) throw new Error("Operation aborted");
  const args = ["--no-config", "--json", "--line-number", "--color=never"];
  if (options.multiline) args.push("--multiline");
  if (options.caseInsensitive) args.push("--ignore-case");
  if (options.literal) args.push("--fixed-strings");
  args.push("--max-count", perFileMatchBound(options.limit), "--", options.pattern);
  return new Promise((resolve, reject) => {
    const child = spawn(rgPath, args, { stdio: ["pipe", "pipe", "pipe"] });
    const terminator = createGracefulTerminator(child);
    const rl = createInterface({ input: child.stdout });
    const matches: GrepMatch[] = [];
    let stderr = "";
    let settled = false;
    const cleanup = () => {
      rl.close();
      signal?.removeEventListener("abort", onAbort);
      terminator.cleanup();
    };
    const onAbort = () => terminator.terminate();
    // An already-aborted signal never fires its listener, so check both ways.
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    rl.on("line", (line) => {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type !== "match" || typeof event.data?.line_number !== "number") return;
      matches.push({
        ...resolved,
        lineNumber: event.data.line_number,
        lineText: typeof event.data?.lines?.text === "string" ? event.data.lines.text : undefined,
        submatches: parseRipgrepSubmatches(event.data?.submatches),
      });
    });
    child.on("error", (error) => {
      cleanup();
      if (!settled) {
        settled = true;
        reject(new Error(`Failed to run ripgrep: ${error.message}`));
      }
    });
    child.on("close", (code) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (signal?.aborted) {
        reject(new Error("Operation aborted"));
        return;
      }
      if (code !== 0 && code !== 1) {
        reject(new Error(stderr.trim() || `ripgrep exited with code ${code}`));
        return;
      }
      resolve(matches);
    });
    // rg may stop reading at --max-count, on abort or on a regex error while input is still buffered.
    // A closed pipe is expected in those cases; the close handler reports rg's actual result.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPIPE" || error.code === "ECONNRESET" || settled) return;
      settled = true;
      terminator.terminate();
      reject(error);
    });
    child.stdin.end(normalizeToLF(text));
  });
}


/** Runs ripgrep in discovery order, retaining at most limit + one lookahead. */
async function searchFiles(
  rgPath: string, options: GrepSearchOptions, signal?: AbortSignal,
  target?: { args: string[]; paths: string[] }, exclude?: (fileKey: string) => boolean,
): Promise<GrepMatch[]> {
  if (signal?.aborted) throw new Error("Operation aborted");
  return new Promise((resolve, reject) => {
    const args = ["--no-config", "--json", "--line-number", "--color=never"];
    if (options.multiline) args.push("--multiline");
    if (options.caseInsensitive) args.push("--ignore-case");
    if (options.literal) args.push("--fixed-strings");
    // rg roots --glob at its own cwd, so a directory search runs inside searchPath.
    // It searches "." because rg canonicalizes its cwd: with an absolute path, a symlinked
    // searchPath (macOS /tmp) would no longer lie under the glob root.
    if (target) args.push(...target.args);
    else {
      args.push("--hidden");
      if (options.include) args.push("--glob", normalizeIncludeGlob(options.include));
    }
    args.push("--", options.pattern, ...(target?.paths ?? [options.absolutePath]));

    const child = spawn(rgPath, args, {
      cwd: options.searchPathIsDirectory ? options.absolutePath : undefined,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const terminator = createGracefulTerminator(child);
    const rl = createInterface({ input: child.stdout });
    let stderr = "";
    let killedDueToLimit = false;
    let settled = false;
    const matches: GrepMatch[] = [];

    const cleanup = () => {
      rl.close();
      signal?.removeEventListener("abort", onAbort);
      terminator.cleanup();
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const stopChild = (dueToLimit = false) => {
      killedDueToLimit = dueToLimit;
      terminator.terminate();
    };
    const onAbort = () => stopChild();

    signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    // Keep the lookahead's identity so the caller can tell whether it survives decoding.
    rl.on("line", (line) => {
      if (!line.trim() || killedDueToLimit) return;
      const match = parseRipgrepMatchEvent(line, options);
      if (!match || match.lineNumber === undefined) return;
      if (exclude?.(match.fileKey)) return;
      matches.push({ ...match, lineNumber: match.lineNumber });
      if (matches.length > options.limit) stopChild(true);
    });
    child.on("error", (error) => {
      cleanup();
      settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
    });
    child.on("close", (code, exitSignal) => {
      cleanup();
      if (settled) return;
      if (signal?.aborted) {
        settle(() => reject(new Error("Operation aborted")));
        return;
      }
      const stoppedByUs = killedDueToLimit && (exitSignal === "SIGTERM" || exitSignal === "SIGKILL");
      if (!stoppedByUs && code !== 0 && code !== 1) {
        const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
        settle(() => reject(new Error(errorMsg)));
        return;
      }
      settle(() => resolve(matches));
    });
  });
}


// Prefix-truncate to GREP_MAX_LINE_LENGTH code points without splitting a
// surrogate pair; applied when no submatch position is available.
function truncateGrepLine(text: string): { text: string; wasTruncated: boolean } {
  const { unit } = walkForwardCodePoints(text, 0, GREP_MAX_LINE_LENGTH);
  if (unit >= text.length) return { text, wasTruncated: false };
  return { text: `${text.slice(0, unit)}…`, wasTruncated: true };
}

// Walk up to maxCodePoints code points forward from a code-point boundary,
// stopping at `to`. Counting on the fly avoids line-sized code-point arrays.
function walkForwardCodePoints(text: string, from: number, maxCodePoints: number, to = text.length): { unit: number; count: number } {
  let unit = from;
  let count = 0;
  while (unit < to && count < maxCodePoints) {
    const codePoint = text.codePointAt(unit)!;
    unit += codePoint >= 0x10000 ? 2 : 1;
    count += 1;
  }
  return { unit, count };
}

// Walk backward over up to maxCodePoints code points from a code-point
// boundary. A low surrogate preceded by a high surrogate is one code point,
// so the walk steps over both halves at once.
function walkBackwardCodePoints(text: string, from: number, maxCodePoints: number): { unit: number; count: number } {
  let unit = from;
  let count = 0;
  while (unit > 0 && count < maxCodePoints) {
    const low = text.charCodeAt(unit - 1);
    const high = unit >= 2 ? text.charCodeAt(unit - 2) : -1;
    unit -= low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
    count += 1;
  }
  return { unit, count };
}

// Convert a UTF-8 byte offset inside `text` into a UTF-16 unit index. rg
// reports submatch offsets on code-point boundaries; on any inconsistency the
// walk stops early instead of landing mid-code-point.
function unitAtByteOffset(text: string, byteOffset: number): number {
  let bytes = 0;
  let units = 0;
  while (units < text.length && bytes < byteOffset) {
    const codePoint = text.codePointAt(units)!;
    const width = codePoint >= 0x10000 ? 4 : codePoint >= 0x800 ? 3 : codePoint >= 0x80 ? 2 : 1;
    if (bytes + width > byteOffset) break;
    bytes += width;
    units += codePoint >= 0x10000 ? 2 : 1;
  }
  return units;
}

interface RawBlockLine {
  text: string;
  startByte: number;
  endByte: number;
}

// Split a raw ripgrep "lines" block into per-line records that keep each line's
// UTF-8 byte range within the block, so submatch byte offsets can be matched
// per line. Carriage returns stay in the text here because rg offsets include
// them; they are stripped from the rendered excerpt later.
function splitRawBlockLines(block: string): RawBlockLine[] {
  const rawLines = block.split("\n");
  // A trailing LF only terminates the last line; it does not start a new one.
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const lines: RawBlockLine[] = [];
  let startByte = 0;
  for (const text of rawLines) {
    const endByte = startByte + Buffer.byteLength(text, "utf8");
    lines.push({ text, startByte, endByte });
    startByte = endByte + 1; // + 1 for the LF that ended this line
  }
  return lines;
}

// Build a bounded excerpt around [matchStart, matchEnd) (UTF-16 indices on
// code-point boundaries). The excerpt content holds at most
// GREP_MAX_LINE_LENGTH code points, centered on the match when it fits; a
// match longer than the budget renders its leading part, which keeps the
// excerpt inside the matched region. Cut-off content is marked with "…".
function buildMatchExcerpt(text: string, matchStart: number, matchEnd: number): { text: string; wasTruncated: boolean } {
  // Probes are capped at budget + 1: a saturated probe proves the line exceeds
  // the budget, while unsaturated probes keep the fit check exact.
  const probeCap = GREP_MAX_LINE_LENGTH + 1;
  const matchCount = walkForwardCodePoints(text, matchStart, probeCap, matchEnd).count;
  const before = walkBackwardCodePoints(text, matchStart, probeCap);
  const after = walkForwardCodePoints(text, matchEnd, probeCap);
  if (before.count + matchCount + after.count <= GREP_MAX_LINE_LENGTH) {
    return { text, wasTruncated: false };
  }
  let startUnit: number;
  let endUnit: number;
  if (matchCount >= GREP_MAX_LINE_LENGTH) {
    startUnit = matchStart;
    endUnit = walkForwardCodePoints(text, matchStart, GREP_MAX_LINE_LENGTH).unit;
  } else {
    let beforeTake = Math.floor((GREP_MAX_LINE_LENGTH - matchCount) / 2);
    let afterTake = GREP_MAX_LINE_LENGTH - matchCount - beforeTake;
    if (beforeTake > before.count) {
      afterTake += beforeTake - before.count;
      beforeTake = before.count;
    }
    if (afterTake > after.count) {
      beforeTake = Math.min(beforeTake + afterTake - after.count, before.count);
      afterTake = after.count;
    }
    startUnit = walkBackwardCodePoints(text, matchStart, beforeTake).unit;
    endUnit = walkForwardCodePoints(text, matchEnd, afterTake).unit;
  }
  let excerpt = text.slice(startUnit, endUnit);
  if (startUnit > 0) excerpt = `…${excerpt}`;
  if (endUnit < text.length) excerpt = `${excerpt}…`;
  return { text: excerpt, wasTruncated: true };
}

// A zero-width match is a point, not a range: it belongs to a line when that
// point lies on the line, including its start and end (e.g. "^" and "$").
function submatchIntersectsLine(submatch: RipgrepSubmatch, line: RawBlockLine): boolean {
  if (submatch.start === submatch.end) {
    return submatch.start >= line.startByte && submatch.start <= line.endByte;
  }
  return submatch.end > line.startByte && submatch.start < line.endByte;
}

// Render each raw line of a ripgrep "lines" block. When rg reports submatch
// byte offsets, each line shows a bounded excerpt around the first matching
// range on that line, so far-tail matches stay visible; without offsets the
// line-start prefix fallback applies.
function formatMatchBlockLines(block: string, submatches: RipgrepSubmatch[] | undefined): { texts: string[]; linesTruncated: boolean } {
  let linesTruncated = false;
  const texts = splitRawBlockLines(block).map((rawLine) => {
    const hit = submatches?.find((submatch) => submatchIntersectsLine(submatch, rawLine));
    let excerpt: { text: string; wasTruncated: boolean };
    if (hit) {
      const from = Math.max(hit.start, rawLine.startByte) - rawLine.startByte;
      const to = Math.min(hit.end, rawLine.endByte) - rawLine.startByte;
      excerpt = buildMatchExcerpt(rawLine.text, unitAtByteOffset(rawLine.text, from), unitAtByteOffset(rawLine.text, to));
    } else {
      excerpt = truncateGrepLine(rawLine.text);
    }
    if (excerpt.wasTruncated) linesTruncated = true;
    // Carriage returns are stripped only after excerpting so byte offsets stay
    // aligned with the raw rg block.
    return excerpt.text.replace(/\r/g, "");
  });
  return { texts, linesTruncated };
}

function formatGrepMatchPath(filePath: string, absolutePath: string, searchPathIsDirectory: boolean): string {
  if (searchPathIsDirectory) {
    const relative = relativePathWithinRoot(absolutePath, filePath);
    if (relative !== undefined && relative !== ".") return relative;
  }
  return path.basename(filePath);
}

/** The not-searched notice lists a bounded number of absolute paths, then a count. */
function formatNotSearchedPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, NOT_SEARCHED_NOTICE_LIMIT);
  const remaining = paths.length - shown.length;
  return [...shown, ...(remaining > 0 ? [`and ${remaining} more`] : [])].join(", ");
}

/** Replaces raw-byte results with decoded-text results, and drops files the codec rejects. */
function mergeDecodedMatches(matches: readonly GrepMatch[], decoded: DecodedCandidates): GrepMatch[] {
  const byFile = new Map<string, GrepMatch[]>();
  const fileOrder: string[] = [];
  for (const match of matches) {
    const existing = byFile.get(match.fileKey);
    if (existing) {
      existing.push(match);
    } else {
      byFile.set(match.fileKey, [match]);
      fileOrder.push(match.fileKey);
    }
  }
  const merged: GrepMatch[] = [];
  for (const fileKey of fileOrder) {
    const decodedMatches = decoded.replacements.get(fileKey);
    if (decodedMatches) merged.push(...decodedMatches);
    else if (!decoded.skipped.has(fileKey)) merged.push(...byFile.get(fileKey)!);
  }
  // A declared file matches only after decoding, so it has no raw-search position.
  for (const fileKey of [...decoded.replacements.keys()].filter((key) => !byFile.has(key)).sort()) {
    merged.push(...decoded.replacements.get(fileKey)!);
  }
  return merged;
}

async function formatGrepResult(
  options: GrepSearchOptions,
  matches: readonly GrepMatch[],
  limitReached: boolean,
  skippedPaths: readonly string[],
  preScanError?: string,
): Promise<any> {
  const outputLines: string[] = [];
  const fileCache = new Map<string, Promise<string[]>>();
  let linesTruncated = false;
  const displayPathOf = (match: GrepMatch) => formatGrepMatchPath(match.absolutePath, options.absolutePath, options.searchPathIsDirectory);
  const readFileLines = async (match: GrepMatch) => {
    let linesPromise = fileCache.get(match.fileKey);
    if (!linesPromise) {
      linesPromise = stat(match.filePathBytes)
        .then((fileStat) => {
          if (fileStat.size > MAX_TEXT_FILE_BYTES) return [] as string[];
          return readFile(match.filePathBytes)
            .then((buffer) => decodeTextFile(buffer, match.absolutePath).text)
            .then((content) => content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n"));
        })
        .catch(() => [] as string[]);
      fileCache.set(match.fileKey, linesPromise);
    }
    return linesPromise;
  };

  for (const match of matches) {
    const displayPath = displayPathOf(match);
    if (match.lineText !== undefined) {
      const formatted = formatMatchBlockLines(match.lineText, match.submatches);
      if (formatted.linesTruncated) linesTruncated = true;
      formatted.texts.forEach((text, index) => {
        outputLines.push(`${displayPath}:${match.lineNumber + index}: ${text}`);
      });
      continue;
    }
    // Multiline matches need rg's block text; only standard matches fall back to disk.
    if (options.multiline) continue;
    const lines = await readFileLines(match);
    if (!lines.length) {
      outputLines.push(`${displayPath}:${match.lineNumber}: (unable to read file)`);
      continue;
    }
    const { text, wasTruncated } = truncateGrepLine((lines[match.lineNumber - 1] ?? "").replace(/\r/g, ""));
    if (wasTruncated) linesTruncated = true;
    outputLines.push(`${displayPath}:${match.lineNumber}: ${text}`);
  }

  const incomplete = skippedPaths.length > 0 || Boolean(preScanError);
  let output = outputLines.length > 0
    ? outputLines.join("\n")
    : incomplete ? "No matches found in searched files" : "No matches found";
  const details: Record<string, unknown> = {};
  const notices: string[] = [];
  if (limitReached) {
    notices.push(`${options.limit} matches limit reached; additional matches omitted`);
    details.matchLimitReached = options.limit;
  }
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars`);
    details.linesTruncated = true;
  }
  if (skippedPaths.length > 0) {
    notices.push(`Search incomplete; Not searched: ${formatNotSearchedPaths(skippedPaths)}`);
  }
  if (preScanError) {
    notices.push(
      `${skippedPaths.length > 0 ? "" : "Search incomplete; "}encoding candidate pre-scan failed (${preScanError}); non-UTF-8 or lone-CR files may have been missed`,
    );
  }
  if (incomplete) {
    details.searchIncomplete = true;
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

  return {
    content: [{ type: "text" as const, text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}

/**
 * A single file is searched exactly on the text read shows when decoding changes
 * its bytes. Undeclared invalid UTF-8 uses the same `--encoding utf-8` file search
 * as a directory batch, so CRLF handling matches valid UTF-8 in both modes.
 */
async function executeSingleFileSearch(rgPath: string, options: GrepSearchOptions, signal?: AbortSignal): Promise<any> {
  if (options.existingFile) {
    let probe: FilePrefixProbe;
    let metadata: TextFileMetadata;
    try {
      probe = await probeFilePrefix(options.absolutePath);
      metadata = inspectTextFilePrefix(probe.prefix, options.absolutePath);
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${formatTextFileError(error, options.displayPath, "searched")} grep only supports searching text files or directories.` }],
        isError: true,
      };
    }

    const resolved = resolvedGrepPath(Buffer.from(options.absolutePath, "utf8"));
    if (probe.size > MAX_TEXT_FILE_BYTES) {
      if (metadata.encoding.name !== "UTF-8") {
        return {
          content: [{ type: "text" as const, text: `Error: ${options.displayPath} is larger than the 64 MiB grep decode safety limit.` }],
          isError: true,
        };
      }
      const outcome = await probeLargeUtf8File(rgPath, options.absolutePath, options, signal);
      if (outcome === "lone-cr" || outcome === "error") {
        return {
          content: [{ type: "text" as const, text: `Error: ${options.displayPath} is larger than the 64 MiB grep decode safety limit.` }],
          isError: true,
        };
      }
      if (outcome === "invalid-utf8") {
        const skipped = new Map<string, string>();
        const matches = [...(await searchInvalidUtf8Files(rgPath, [resolved], options, signal, skipped)).values()].flat();
        return formatGrepResult(options, matches.slice(0, options.limit), matches.length > options.limit, [...skipped.values()]);
      }
      const matches = await searchFiles(rgPath, options, signal);
      return formatGrepResult(options, matches.slice(0, options.limit), matches.length > options.limit, []);
    }

    let decoded: DecodedTextFile | null = null;
    let searchDecoded = false;
    try {
      const bytes = probe.eof ? probe.prefix : await readFile(options.absolutePath);
      decoded = decodeTextFile(bytes, options.absolutePath);
      searchDecoded = decoded.encoding.name !== "UTF-8" || !isUtf8(bytes) || needsNormalizedLineSearch(decoded.text);
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${formatTextFileError(error, options.displayPath, "searched")} grep only supports searching text files or directories.` }],
        isError: true,
      };
    }
    if (searchDecoded && decoded) {
      // Lone CR and a non-UTF-8 file name cannot use the file search; everything
      // else undeclared searches the file itself, exactly like the directory batch.
      if (decoded.encoding.name === "UTF-8" && isUtf8(resolved.filePathBytes) && !needsNormalizedLineSearch(decoded.text)) {
        const skipped = new Map<string, string>();
        const matches = [...(await searchInvalidUtf8Files(rgPath, [resolved], options, signal, skipped)).values()].flat();
        return formatGrepResult(options, matches.slice(0, options.limit), matches.length > options.limit, [...skipped.values()]);
      }
      const matches = await searchDecodedText(rgPath, decoded.text, resolved, options, signal);
      return formatGrepResult(options, matches.slice(0, options.limit), matches.length > options.limit, []);
    }
  }
  const matches = await searchFiles(rgPath, options, signal);
  return formatGrepResult(options, matches.slice(0, options.limit), matches.length > options.limit, []);
}

async function executeGrepSearch(rgPath: string, options: GrepSearchOptions, signal?: AbortSignal): Promise<any> {
  if (!options.searchPathIsDirectory) return executeSingleFileSearch(rgPath, options, signal);

  const filter = await directoryFilter(rgPath, options, signal);
  if (!filter.batches.length) {
    // Let rg validate the pattern and flags against empty stdin even when no path is selected.
    await searchFiles(rgPath, options, signal, { args: [], paths: ["-"] });
  }
  const scan = scanDecodeCandidates(rgPath, options, filter, signal);
  const searchBatches = async (exclude?: (key: string) => boolean) => {
    const matches: GrepMatch[] = [];
    for (const paths of filter.batches) {
      const remaining = { ...options, limit: options.limit - matches.length };
      for (const match of await searchFiles(rgPath, remaining, signal, { args: filter.args, paths }, exclude)) matches.push(match);
      if (matches.length > options.limit) break;
    }
    return matches;
  };
  let rawMatches: GrepMatch[];
  let scanResult: DecodeCandidateScanResult;
  try {
    [rawMatches, scanResult] = await Promise.all([searchBatches(), scan.candidates]);
  } finally {
    scan.stop();
  }
  if (signal?.aborted) throw new Error("Operation aborted");
  const decoded = await decodeCandidates(rgPath, scanResult.paths, options, signal, filter.bytePaths);
  let matches = mergeDecodedMatches(rawMatches, decoded);
  // Refill only if decoding removed enough of the early-stopped prefix to lose the lookahead.
  if (rawMatches.length > options.limit && matches.length <= options.limit) {
    const remaining = await searchBatches((key) => decoded.replacements.has(key) || decoded.skipped.has(key));
    matches = mergeDecodedMatches(remaining, decoded);
  }
  return formatGrepResult(
    options,
    matches.slice(0, options.limit),
    matches.length > options.limit,
    [...decoded.skipped.values()].sort(),
    scanResult.preScanError,
  );
}

export async function executeGrep(toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx: any = {}, createBuiltInGrepTool?: GrepFactory): Promise<any> {
  try {
    const pattern = String(params.pattern ?? "");
    if (!pattern) throw new Error("pattern is required.");
    const { cwd } = resolveToolWorkdir(params.workdir, ctx.cwd ?? process.cwd());
    const { rawPath, absolutePath } = resolveToolPath(String(params.path ?? ""), cwd);
    if (!rawPath) throw new Error("path is required.");
    const timeoutSeconds = parseTimeoutSeconds(params.timeout_seconds, "timeout_seconds", DEFAULT_TIMEOUT_SECONDS);
    const limit = parseGrepLimit(params.limit, DEFAULT_LIMIT);
    const multiline = params.multiline === true;

    const timeout = createTimeoutSignal(signal, timeoutSeconds);
    try {
      let searchPathIsDirectory = false;
      let existingFile = false;
      try {
        const searchPathStat = await stat(absolutePath);
        searchPathIsDirectory = searchPathStat.isDirectory();
        existingFile = searchPathStat.isFile();
        if (!searchPathIsDirectory && !existingFile) {
          return {
            content: [{ type: "text" as const, text: `Error: ${rawPath} is not a regular file or directory. grep only supports searching text files or directories.` }],
            isError: true,
          };
        }
      } catch {
        searchPathIsDirectory = false;
      }

      if (!createBuiltInGrepTool) {
        // Never start a search after the deadline has passed.
        if (timeout.signal.aborted) throw new Error("Operation aborted");
        const rgPath = await ensureTool("rg", true, timeout.signal);
        if (!rgPath) throw new Error("ripgrep (rg) is not available and could not be downloaded");
        if (timeout.signal.aborted) throw new Error("Operation aborted");
        return await executeGrepSearch(rgPath, {
          pattern,
          displayPath: rawPath,
          absolutePath,
          searchPathIsDirectory,
          existingFile,
          include: params.include,
          caseInsensitive: params.ignore_case === true,
          literal: params.literal === true,
          multiline,
          limit,
        }, timeout.signal);
      }

      if (existingFile && await hasBinaryPrefix(absolutePath)) {
        return {
          content: [{ type: "text" as const, text: `Error: ${formatTextFileError(new BinaryFileError(), rawPath, "searched")} grep only supports searching text files or directories.` }],
          isError: true,
        };
      }

      const builtIn = createBuiltInGrepTool(cwd);
      return await builtIn.execute(toolCallId || toolCallIdPlaceholder, {
        path: absolutePath,
        pattern,
        glob: params.include,
        ignoreCase: params.ignore_case === true,
        literal: params.literal === true,
        timeout: timeoutSeconds,
        limit,
        ...(params.multiline === true ? { multiline: true } : {}),
      } as any, timeout.signal, onUpdate, ctx);
    } catch (error) {
      if (timeout.didTimeout()) {
        return { content: [{ type: "text" as const, text: `Error: Search timed out after ${timeoutSeconds}s.` }], isError: true };
      }
      throw error;
    } finally {
      timeout.cleanup();
    }
  } catch (error) {
    const message = explainRegexParseError((error as Error).message, params?.literal === true);
    return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
  }
}

const toolCallIdPlaceholder = "grep";
