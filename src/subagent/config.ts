import { type LoadedPiBaseSettings } from "../config.js";
import { MAX_TIMEOUT_MS } from "../timeout.js";

/** Root=1 can delegate to depth 2; at depth == maxDepth the `task` tool is withheld. */
export const DEFAULT_MAX_DEPTH = 2;
/** Max subagents a single session may run at once; excess `task` calls are rejected. */
export const DEFAULT_MAX_CONCURRENCY = 10;
/** Soft loop cap for delegated subagents; pi-base asks the child to finish at this count and every five later tool-driving turns. Error and aborted messages do not count. */
export const DEFAULT_MAX_TURNS = 50;

export interface ResolvedSubagentConfig {
  maxDepth: number;
  maxConcurrency: number;
  maxTotalConcurrency?: number;
  idleTimeoutMs?: number;
  modelMaxRetries?: number;
  maxTurns: number;
}

/**
 * Resolve effective subagent limits from merged pi-base settings, applying defaults.
 * Values are already validated as positive integers by the settings sanitizer; the
 * clamping here is a defensive fallback for programmatic/loose inputs.
 */
export function resolveSubagentConfig(loaded: LoadedPiBaseSettings): ResolvedSubagentConfig {
  const config = loaded.settings.subagent;
  const maxTotalConcurrency = normalizeOptionalPositiveInteger(config?.maxTotalConcurrency);
  const idleTimeoutMs = normalizeOptionalTimeout(config?.idleTimeoutMs);
  const modelMaxRetries = normalizeOptionalNonNegativeInteger(config?.modelMaxRetries);
  const maxTurns = normalizePositiveInteger(config?.maxTurns, DEFAULT_MAX_TURNS);
  return {
    maxDepth: normalizePositiveInteger(config?.maxDepth, DEFAULT_MAX_DEPTH),
    maxConcurrency: normalizePositiveInteger(config?.maxConcurrency, DEFAULT_MAX_CONCURRENCY),
    ...(maxTotalConcurrency !== undefined ? { maxTotalConcurrency } : {}),
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(modelMaxRetries !== undefined ? { modelMaxRetries } : {}),
    maxTurns,
  };
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isInteger(value) || value < 1) return fallback;
  return value;
}

function normalizeOptionalPositiveInteger(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isInteger(value) || value < 1) return undefined;
  return value;
}

function normalizeOptionalNonNegativeInteger(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isInteger(value) || value < 0) return undefined;
  return value;
}

function normalizeOptionalTimeout(value: number | undefined): number | undefined {
  if (value === undefined || value === 0) return undefined;
  if (typeof value === "number" && value > MAX_TIMEOUT_MS) {
    throw new Error(`subagent.idleTimeoutMs must be <= ${MAX_TIMEOUT_MS}.`);
  }
  if (!Number.isInteger(value) || value < 1) return undefined;
  return value;
}
