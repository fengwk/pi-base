import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CallRenderContextLike, CollapsedResultLinesResolver, CollapsedResultMaxCharsResolver } from "../render.js";
import { formatInlineValue, formatOptionalArgs, renderStreamingCallText, renderRawResult, resolveCollapsedResultLines, resolveCollapsedResultMaxChars, shortenHomePath, styleAccent, styleOutput, styleToolTitle } from "../render.js";
import { describeToolWorkdirForDisplay, resolveLspToolPath, resolveToolWorkdir } from "../path-utils.js";
import { LspDiscoveryResolver } from "./discovery.js";

const SYMBOL_KIND_NAMES: Record<number, string> = {
  1: "File",
  2: "Module",
  3: "Namespace",
  4: "Package",
  5: "Class",
  6: "Method",
  7: "Property",
  8: "Field",
  9: "Constructor",
  10: "Enum",
  11: "Interface",
  12: "Function",
  13: "Variable",
  14: "Constant",
  15: "String",
  16: "Number",
  17: "Boolean",
  18: "Array",
  19: "Object",
  20: "Key",
  21: "Null",
  22: "EnumMember",
  23: "Struct",
  24: "Event",
  25: "Operator",
  26: "TypeParameter",
};

export function resolveFromCwd(filePath: string, cwd: string): string {
  if (filePath.startsWith("jdt://")) return filePath;
  return resolveLspToolPath(filePath, cwd).absolutePath;
}

export function extractJdtUri(target: string): string | null {
  const idx = target.indexOf("jdt://");
  return idx === -1 ? null : target.slice(idx);
}

export function formatLocations(result: any): string {
  const list = Array.isArray(result) ? result : result ? [result] : [];
  if (list.length === 0) return "No results found";
  return list
    .map((location: any) => {
      const uri = location.uri ?? location.targetUri;
      const range = location.range ?? location.targetSelectionRange ?? location.targetRange;
      if (typeof uri === "string" && uri.startsWith("jdt://")) return uri;
      if (typeof uri === "string" && uri.startsWith("file://")) {
        return `${fileURLToPath(uri)}:${(range?.start?.line ?? 0) + 1}:${range?.start?.character ?? 0}`;
      }
      return `${uri}:${(range?.start?.line ?? 0) + 1}:${range?.start?.character ?? 0}`;
    })
    .join("\n");
}

export function formatWorkspaceSymbols(result: any, limit: number): string {
  const list = Array.isArray(result) ? result.slice(0, limit) : [];
  if (list.length === 0) return "No symbols found";
  return list
    .map((symbol: any) => `${symbol.name} (${SYMBOL_KIND_NAMES[symbol.kind] ?? `kind ${symbol.kind}`}) - ${symbol.location?.uri ?? symbol.uri ?? "unknown"}`)
    .join("\n");
}

export function requirePositiveInteger(value: unknown, name: string): number {
  if (!Number.isInteger(value) || Number(value) < 1) throw new Error(`${name} must be a positive integer.`);
  return Number(value);
}

export function requireNonNegativeInteger(value: unknown, name: string, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  if (!Number.isInteger(value) || Number(value) < 0) throw new Error(`${name} must be a non-negative integer.`);
  return Number(value);
}

function requireNonEmptyString(value: unknown, name: string): string {
  if (value === undefined || value === null) throw new Error(`${name} is required.`);
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${name} must be a non-empty string.`);
  return value;
}

function requireString(value: unknown, name: string): string {
  if (value === undefined || value === null) throw new Error(`${name} is required.`);
  if (typeof value !== "string") throw new Error(`${name} must be a string.`);
  return value;
}

export function abortError(): Error {
  return new Error("Operation aborted");
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function formatWorkdirSuffix(args: any, theme: any, cwd?: string): string {
  const { rawWorkdir, usedDefault } = describeToolWorkdirForDisplay(args?.workdir, cwd);
  return usedDefault ? "" : `${styleOutput(theme, " in ")}${styleAccent(theme, shortenHomePath(rawWorkdir))}`;
}

export function formatLspGotoDefinitionCall(args: any, theme: any, cwd?: string): string {
  const path = shortenHomePath(String(args?.path ?? "<missing-path>"));
  const suffix = formatOptionalArgs([["line", args?.line], ["character", args?.character ?? 0]]);
  return `${styleToolTitle(theme, "lsp_goto_definition")} ${styleAccent(theme, path)}${formatWorkdirSuffix(args, theme, cwd)}${styleOutput(theme, suffix)}`;
}

export function formatLspWorkspaceSymbolsCall(args: any, theme: any, cwd?: string): string {
  const path = shortenHomePath(String(args?.path ?? "<missing-path>"));
  const query = formatInlineValue(String(args?.query ?? "<missing-query>"));
  return `${styleToolTitle(theme, "lsp_workspace_symbols")} ${styleAccent(theme, path)}${formatWorkdirSuffix(args, theme, cwd)} ${styleOutput(theme, query)}${styleOutput(theme, formatOptionalArgs([["limit", args?.limit]]))}`;
}

export function formatLspJavaDecompileCall(args: any, theme: any, cwd?: string): string {
  const path = shortenHomePath(String(args?.path ?? "<missing-path>"));
  const target = formatInlineValue(String(args?.target ?? "<missing-target>"));
  return `${styleToolTitle(theme, "lsp_java_decompile")} ${styleAccent(theme, path)}${formatWorkdirSuffix(args, theme, cwd)} ${styleOutput(theme, target)}`;
}

export function fileUrlForTarget(target: string, cwd: string): string {
  if (target.startsWith("jdt://") || target.startsWith("file://")) return target;
  return pathToFileURL(resolveFromCwd(target, cwd)).href;
}

export type LspResolverFactory = (cwd: string) => LspDiscoveryResolver;

export function getToolCwd(params: any, ctx: any): string {
  return resolveToolWorkdir(params.workdir, ctx.cwd ?? process.cwd()).cwd;
}

export function getResolverForPath(toolPath: string, cwd: string, resolverFactory?: LspResolverFactory): LspDiscoveryResolver {
  if (resolverFactory) return resolverFactory(dirname(resolveFromCwd(toolPath, cwd)));
  return new LspDiscoveryResolver({});
}

export function renderLspResult(toolName: string, result: any, renderOptions: any, theme: any, context: any, options: { getCollapsedResultLines?: CollapsedResultLinesResolver; getCollapsedResultMaxChars?: CollapsedResultMaxCharsResolver }): any {
  const collapsedLines = resolveCollapsedResultLines(toolName, undefined, context, options.getCollapsedResultLines);
  const maxCollapsedChars = resolveCollapsedResultMaxChars(toolName, undefined, context, options.getCollapsedResultMaxChars);
  return renderRawResult(result, { ...renderOptions, collapsedLines, maxCollapsedChars }, theme, context);
}

export function renderLspCall(text: string, theme: any, context: CallRenderContextLike | undefined) {
  return renderStreamingCallText(text, theme, context);
}
export async function executeLspGotoDefinition(params: any, signal: AbortSignal | undefined, ctx: any, resolverFactory: LspResolverFactory | undefined, manager: { getClient: typeof import("./client.js").lspManager.getClient }): Promise<any> {
  try {
    throwIfAborted(signal);
    const cwd = getToolCwd(params ?? {}, ctx ?? {});
    const rawPath = requireNonEmptyString(params?.path, "path");
    const filePath = resolveFromCwd(rawPath, cwd);
    if (params?.line === undefined) throw new Error("line is required.");
    const line = requirePositiveInteger(params.line, "line");
    const character = requireNonNegativeInteger(params.character, "character", 0);
    const resolver = getResolverForPath(rawPath, cwd, resolverFactory);
    const client = await withAbort(manager.getClient(filePath, resolver, signal), signal);
    if (!client.supportsMethod("textDocument/definition")) {
      return { content: [{ type: "text" as const, text: `Error: LSP server '${client.serverId()}' does not advertise go-to-definition.` }], isError: true };
    }
    const result = await client.definition(filePath, line, character, signal);
    return { content: [{ type: "text" as const, text: formatLocations(result) }] };
  } catch (error) {
    return { content: [{ type: "text" as const, text: `Error: ${(error as Error).message}` }], isError: true };
  }
}

export async function executeLspWorkspaceSymbols(params: any, signal: AbortSignal | undefined, ctx: any, resolverFactory: LspResolverFactory | undefined, manager: { getClient: typeof import("./client.js").lspManager.getClient }): Promise<any> {
  try {
    throwIfAborted(signal);
    const cwd = getToolCwd(params ?? {}, ctx ?? {});
    const rawPath = requireNonEmptyString(params?.path, "path");
    const query = requireString(params?.query, "query");
    const filePath = resolveFromCwd(rawPath, cwd);
    const limit = requireNonNegativeInteger(params?.limit, "limit", 50);
    const resolver = getResolverForPath(rawPath, cwd, resolverFactory);
    const client = await withAbort(manager.getClient(filePath, resolver, signal), signal);
    if (!client.supportsMethod("workspace/symbol")) {
      return { content: [{ type: "text" as const, text: `Error: LSP server '${client.serverId()}' does not advertise workspace/symbol support.` }], isError: true };
    }
    const result = await client.workspaceSymbols(query, signal);
    return { content: [{ type: "text" as const, text: formatWorkspaceSymbols(result, limit) }] };
  } catch (error) {
    return { content: [{ type: "text" as const, text: `Error: ${(error as Error).message}` }], isError: true };
  }
}

export async function executeLspJavaDecompile(params: any, signal: AbortSignal | undefined, ctx: any, resolverFactory: LspResolverFactory | undefined, manager: { getClient: typeof import("./client.js").lspManager.getClient }): Promise<any> {
  try {
    throwIfAborted(signal);
    const cwd = getToolCwd(params ?? {}, ctx ?? {});
    const rawPath = requireNonEmptyString(params?.path, "path");
    const rawTarget = requireNonEmptyString(params?.target, "target");
    const workspaceFile = resolveFromCwd(rawPath, cwd);
    const resolver = getResolverForPath(rawPath, cwd, resolverFactory);
    const client = await withAbort(manager.getClient(workspaceFile, resolver, signal), signal);
    if (!client.supportsMethod("java/classFileContents")) {
      return { content: [{ type: "text" as const, text: `Error: lsp_java_decompile is only supported by jdtls; current server is '${client.serverId()}'.` }], isError: true };
    }
    const jdt = extractJdtUri(rawTarget);
    if (jdt) {
      const source = await client.classFileContents(jdt, signal);
      if (!source) return { content: [{ type: "text" as const, text: "Error: Could not load Java class file contents." }], isError: true };
      return { content: [{ type: "text" as const, text: source }] };
    }
    const targetUri = fileUrlForTarget(rawTarget, cwd);
    const source = await client.decompileClass(targetUri, signal);
    if (!source) return { content: [{ type: "text" as const, text: "Error: Could not decompile class." }], isError: true };
    return { content: [{ type: "text" as const, text: source }] };
  } catch (error) {
    return { content: [{ type: "text" as const, text: `Error: ${(error as Error).message}` }], isError: true };
  }
}
