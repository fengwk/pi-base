import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describeToolWorkdirForDisplay, resolveToolPath, resolveToolWorkdir } from "./path-utils.js";
import { shortenHomePath, styleAccent, styleMuted, styleOutput, styleToolTitle } from "./render.js";
import { throwIfAborted, throwIfAbortedAfter } from "./runtime.js";
import {
  EncodingDeclarationConflictError,
  TEXT_FILE_PROBE_BYTES,
  type TextFileMetadata,
  encodeTextFile,
  formatTextFileError,
  inspectTextFilePrefix,
  resolveContentEncoding,
  resolveDeclaredEncoding,
  resolveDeclaredEncodingForBytes,
} from "./text-codec.js";

export function formatWriteSuccess(rawPath: string, existed: boolean): string {
  const action = existed ? "Overwrote" : "Created";
  return `${action} ${rawPath} successfully.`;
}

/** Encodes the rewritten file: an existing BOM wins, then the new content's declaration in encoded bytes. */
function encodeWriteOutput(
  absolutePath: string,
  rawPath: string,
  content: string,
  existing: TextFileMetadata | undefined,
): Buffer {
  if (!existing || existing.bom === "none") {
    const target = resolveContentEncoding(content, absolutePath);
    const output = encodeTextFile(content, target.encoding, target.bom);
    const contentBody = content.startsWith("\uFEFF") ? content.slice(1) : content;
    const contentDeclares = resolveDeclaredEncodingForBytes(output, contentBody, absolutePath, target.bom);
    const existingDeclares = existing?.declared;
    if (existingDeclares && !contentDeclares && existingDeclares.name !== "UTF-8") {
      throw new Error(
        `The new content removes the ${existingDeclares.name} declaration of ${rawPath}. `
        + "An explicit encoding declaration is required for this rewrite.",
      );
    }
    if (target.bom === "none" && target.encoding.name !== "UTF-8" && contentDeclares?.name !== target.encoding.name) {
      throw new EncodingDeclarationConflictError(
        `Declared text encoding ${target.encoding.name} for ${rawPath} falls outside the declaration byte window when encoded in ${target.encoding.name}.`,
      );
    }
    return output;
  }
  // A declaration may omit byte order, but it must still agree with the existing BOM.
  resolveDeclaredEncoding(content, absolutePath, existing.bom);
  return encodeTextFile(content, existing.encoding, existing.bom);
}

async function readExistingPrefix(absolutePath: string, signal?: AbortSignal): Promise<Buffer> {
  const handle = await throwIfAbortedAfter(open(absolutePath, "r"), signal);
  try {
    const buffer = Buffer.allocUnsafe(TEXT_FILE_PROBE_BYTES);
    let offset = 0;
    while (offset < buffer.length) {
      throwIfAborted(signal);
      const { bytesRead } = await throwIfAbortedAfter(
        handle.read(buffer, offset, buffer.length - offset, offset),
        signal,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isFileNotFoundError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
// Number of content lines shown in the collapsed call preview once the tool has finished
// applying. Aligned with the streaming rolling window's body-line tail (see
// STREAMING_CALL_PREVIEW_LINES in render.ts: 10 total, with 3 reserved for the title
// / blank / hint, leaving 7 body lines) so the collapsed call and the streaming
// call have the same overall height.
export const WRITE_COLLAPSED_CALL_PREVIEW_LINES = 7;

function splitWriteContentLines(content: string): string[] {
  if (!content) return [];
  // Trailing newline produces a phantom empty line; mirror read/edit behavior and drop it
  // so line counts only count content-bearing (and explicit blank) lines.
  const lines = content.split("\n");
  if (content.endsWith("\n") && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function formatWriteCall(
  args: any,
  theme: any,
  cwd?: string,
  options: { collapsed?: boolean } = {},
): string {
  const hasPath = typeof args?.path === "string" && args.path.length > 0;
  const pathSegment = hasPath ? ` ${styleAccent(theme, shortenHomePath(String(args.path)))}` : "";
  const { rawWorkdir, usedDefault } = describeToolWorkdirForDisplay(args?.workdir, cwd);
  const workdir = usedDefault ? "" : `${styleMuted(theme, " in ")}${styleAccent(theme, shortenHomePath(rawWorkdir))}`;
  const header = `${styleToolTitle(theme, "write")}${pathSegment}${workdir}`;

  const rawContent = typeof args?.content === "string" ? args.content : "";
  if (rawContent.length === 0) return header;

  const allLines = splitWriteContentLines(rawContent);
  if (allLines.length === 0) return header;

  // Collapsed preview: show the first N content lines and a hint about how many more
  // were not displayed. The un-collapsed path keeps the full body so that "expanded"
  // and "in-progress" modes still let the user read every byte.
  if (options.collapsed) {
    const visibleCount = Math.max(0, Math.min(WRITE_COLLAPSED_CALL_PREVIEW_LINES, allLines.length));
    const visibleLines = allLines.slice(0, visibleCount);
    const remaining = allLines.length - visibleCount;
    const visibleBody = visibleLines.map((line) => styleOutput(theme, line)).join("\n");
    let body = visibleBody;
    if (remaining > 0) {
      const hint = styleMuted(
        theme,
        `... (${remaining} more ${remaining === 1 ? "line" : "lines"}, ${allLines.length} total)`,
      );
      body = `${visibleBody}\n${hint}`;
    }
    return `${header}\n\n${body}`;
  }

  // Render only the parts that have arrived: the path and content blocks are omitted
  // entirely until present, so a streaming call grows part-by-part instead of showing
  // placeholders for arguments that have not streamed in yet.
  return `${header}\n\n${rawContent}`;
}

export async function executeWrite(
  params: any,
  signal?: AbortSignal,
  ctx: any = {},
  options: {
    onSuccessfulWrite?: (absolutePath: string) => void;
  } = {},
): Promise<any> {
  try {
    throwIfAborted(signal);
    const { cwd } = resolveToolWorkdir(params.workdir, ctx.cwd ?? process.cwd());
    const { rawPath, absolutePath } = resolveToolPath(String(params.path ?? ""), cwd);
    if (!rawPath) throw new Error("path is required.");
    if (!Object.prototype.hasOwnProperty.call(params ?? {}, "content") || typeof params.content !== "string") {
      throw new Error("content is required and must be a string.");
    }
    const content = params.content;
    const { existed } = await withFileMutationQueue(absolutePath, async () => {
      throwIfAborted(signal);
      let existing: TextFileMetadata | undefined;
      try {
        const currentStat = await throwIfAbortedAfter(stat(absolutePath), signal);
        if (!currentStat.isFile()) throw new Error(`${rawPath} is not a regular file. write supports regular text files only.`);
        const prefixBytes = await readExistingPrefix(absolutePath, signal);
        try {
          existing = inspectTextFilePrefix(prefixBytes, absolutePath);
        } catch (error) {
          throw new Error(`${formatTextFileError(error, rawPath, "written")} write supports text files only.`);
        }
      } catch (error) {
        if (!isFileNotFoundError(error)) throw error;
      }
      const output = encodeWriteOutput(absolutePath, rawPath, content, existing);
      await throwIfAbortedAfter(mkdir(dirname(absolutePath), { recursive: true }), signal);
      // Once the write starts, let it settle and report the committed result. A post-write abort
      // cannot roll the file back and must not hide the mutation from downstream bookkeeping.
      await writeFile(absolutePath, output);
      return { existed: existing !== undefined };
    });
    try {
      options.onSuccessfulWrite?.(absolutePath);
    } catch {
      // Observer failures cannot roll back the committed write.
    }
    return {
      content: [{ type: "text" as const, text: formatWriteSuccess(rawPath, existed) }],
    };
  } catch (error) {
    return { content: [{ type: "text" as const, text: `Error: ${(error as Error).message}` }], isError: true };
  }
}
