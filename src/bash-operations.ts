import { spawn, type ChildProcess } from "node:child_process";
import { constants as osConstants } from "node:os";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { getShellEnv, waitForChildProcess } from "./internal/pi-coding-agent-utils.js";
import { createGracefulTerminator, DEFAULT_FORCE_KILL_AFTER_MS } from "./process-termination.js";
import { registerProcessGroup } from "./jobs/guardian.js";
import { parseTimeoutSeconds } from "./timeout.js";

export interface BashOperations {
  exec: (
    command: string,
    cwd: string,
    options: {
      onData: (data: Buffer) => void;
      signal?: AbortSignal;
      timeout?: number;
      env?: NodeJS.ProcessEnv;
    },
  ) => Promise<{ exitCode: number | null }>;
}

/**
 * Pi 0.86's `BashOperations` contract treats a null exit code as a generic failed command and asks
 * executors to report signal terminations as `128 + signal number`. Mapping the signal here keeps
 * the signal identity in the reported status instead of collapsing it into that generic failure;
 * a signal without a known number still falls back to the generic failure code. Mirrors Pi's own
 * local shell operations.
 */
export function resolveSignalExitCode(signalCode: NodeJS.Signals | null): number {
  const signalNumber = signalCode ? osConstants.signals[signalCode] : undefined;
  return signalNumber === undefined ? 1 : 128 + signalNumber;
}

export function spawnShellCommand(command: string, cwd: string, options: {
  shellPath?: string;
  env?: NodeJS.ProcessEnv;
  detached: boolean;
  output: "pipe" | number;
}): ChildProcess {
  const config = piCodingAgent.getShellConfig(options.shellPath);
  const transport: string = config.commandTransport ?? "argv";
  let env = options.env ?? getShellEnv();
  if (transport === "env") {
    if (!("SHELL_COMMAND_ENV_VAR" in piCodingAgent) || typeof piCodingAgent.SHELL_COMMAND_ENV_VAR !== "string") {
      throw new Error("Pi selected shell env transport without exporting SHELL_COMMAND_ENV_VAR");
    }
    env = { ...env, [piCodingAgent.SHELL_COMMAND_ENV_VAR]: command };
  }
  const child = spawn(config.shell, transport === "stdin" || transport === "env" ? config.args : [...config.args, command], {
    cwd, detached: options.detached, env,
    stdio: [transport === "stdin" ? "pipe" : "ignore", options.output, options.output],
    windowsHide: true,
  });
  if (transport === "stdin") {
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(command);
  }
  return child;
}

export function createGracefulBashOperations(options?: { shellPath?: string; maxPostExitWaitMs?: number }): BashOperations {
  return {
    exec: (command: string, cwd: string, { onData, signal, timeout, env }: {
      onData: (data: Buffer) => void;
      signal?: AbortSignal;
      timeout?: number;
      env?: NodeJS.ProcessEnv;
    }) =>
      new Promise<{ exitCode: number }>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        if (timeout !== undefined) {
          try {
            timeout = parseTimeoutSeconds(timeout, "timeout", timeout);
          } catch (error) {
            reject(error);
            return;
          }
        }
        const child = spawnShellCommand(command, cwd, {
          shellPath: options?.shellPath, env, detached: process.platform !== "win32", output: "pipe",
        });
        const unregister = child.pid ? registerProcessGroup(child.pid) : () => undefined;

        let timedOut = false;
        let timeoutHandle: NodeJS.Timeout | undefined;
        const terminator = createGracefulTerminator(child, { killTree: true });
        const drainController = new AbortController();
        const onAbort = () => {
          if (drainController.signal.aborted) return;
          drainController.abort();
          terminator.terminate();
          // Keep the guardian registration through TERM-to-KILL escalation even
          // if the foreground result returns as soon as the leader exits.
          setTimeout(unregister, DEFAULT_FORCE_KILL_AFTER_MS + 100).unref();
        };

        if (timeout !== undefined && timeout > 0) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            onAbort();
          }, timeout * 1000);
        }

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);

        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }

        const cleanup = () => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          signal?.removeEventListener("abort", onAbort);
          child.stdout?.removeListener("data", onData);
          child.stderr?.removeListener("data", onData);
          if (!drainController.signal.aborted) unregister();
          terminator.cleanup();
        };

        waitForChildProcess(child, drainController.signal, options?.maxPostExitWaitMs)
          .then((code: number | null) => {
            cleanup();
            if (signal?.aborted) {
              reject(new Error("aborted"));
              return;
            }
            if (timedOut) {
              reject(new Error(`timeout:${timeout}`));
              return;
            }
            resolve({ exitCode: code ?? resolveSignalExitCode(child.signalCode) });
          })
          .catch((error: Error) => {
            cleanup();
            reject(error);
          });
      }),
  };
}
