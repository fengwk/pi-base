export interface TimeoutResult {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
}

export const SHELL_TIMEOUT_SECONDS = 120;
export const BACKGROUND_TIMEOUT_SECONDS = 1800;

export const MAX_TIMEOUT_MS = 2_147_483_647;
export const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

export function createTimeoutSignal(parent: AbortSignal | undefined, timeoutSeconds: number): TimeoutResult {
  timeoutSeconds = parseTimeoutSeconds(timeoutSeconds, "timeoutSeconds", timeoutSeconds);
  const controller = new AbortController();
  let timedOut = false;
  let settled = false;
  let timeout: NodeJS.Timeout | undefined;

  const cleanup = () => {
    if (timeout !== undefined) {
      clearTimeout(timeout);
      timeout = undefined;
    }
    parent?.removeEventListener("abort", forwardAbort);
  };

  const forwardAbort = () => {
    if (settled) return;
    settled = true;
    cleanup();
    controller.abort(parent?.reason);
  };

  if (parent?.aborted) {
    settled = true;
    controller.abort(parent.reason);
    return {
      signal: controller.signal,
      cleanup: () => undefined,
      didTimeout: () => false,
    };
  }
  parent?.addEventListener("abort", forwardAbort, { once: true });

  timeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    timeout = undefined;
    parent?.removeEventListener("abort", forwardAbort);
    timedOut = true;
    controller.abort(new Error(`Timed out after ${timeoutSeconds}s`));
  }, timeoutSeconds * 1000);

  return {
    signal: controller.signal,
    cleanup,
    didTimeout: () => timedOut,
  };
}

export function parsePositiveNumber(value: unknown, name: string, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }
  return parsed;
}

export function parseTimeoutSeconds(value: unknown, name: string, defaultValue: number): number {
  const parsed = parsePositiveNumber(value, name, defaultValue);
  if (parsed > MAX_TIMEOUT_SECONDS) {
    throw new Error(`${name} must be <= ${MAX_TIMEOUT_SECONDS}.`);
  }
  return parsed;
}
