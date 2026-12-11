// Intent: shell operations preserve existing execution behavior and cap only foreground waits on live descendants.
import { constants as osConstants } from "node:os";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGracefulBashOperations } from "../src/bash-operations.js";

const { shellConfigState, commandEnvVar } = vi.hoisted(() => ({
  shellConfigState: {
    override: undefined as { shell: string; args: string[]; commandTransport?: "stdin" | "env" } | undefined,
  },
  commandEnvVar: "PI_BASE_TEST_SHELL_COMMAND",
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    get SHELL_COMMAND_ENV_VAR() {
      // The real Windows Bash runner reads Pi's key, not the probe's key.
      if (shellConfigState.override?.commandTransport === "env") return commandEnvVar;
      return "SHELL_COMMAND_ENV_VAR" in actual ? actual.SHELL_COMMAND_ENV_VAR : undefined;
    },
    getShellConfig: (shellPath?: string) => shellConfigState.override ?? actual.getShellConfig(shellPath),
  };
});

afterEach(() => {
  shellConfigState.override = undefined;
});

describe("createGracefulBashOperations", () => {
  it("captures stdout and stderr while returning the shell exit code", async () => {
    // Intent: bash rendering and permission layers depend on this adapter to
    // preserve both output streams from the actual shell process.
    const operations = createGracefulBashOperations();
    const chunks: Buffer[] = [];

    const result = await operations.exec(
      "printf stdout; printf stderr >&2",
      process.cwd(),
      {
        onData: (chunk) => chunks.push(chunk),
        timeout: 2,
        env: { ...process.env, PI_BASE_BASH_OPS_TEST: "1" },
      },
    );

    const output = Buffer.concat(chunks).toString("utf8");
    expect(result.exitCode).toBe(0);
    expect(output).toContain("stdout");
    expect(output).toContain("stderr");
  });

  it.skipIf(process.platform === "win32")("reports signal terminations as 128 + signal number", async () => {
    // Intent: Pi 0.86 treats a null exit code as a generic failed command, so a signal-terminated
    // shell must report `128 + signal number` to preserve which signal ended the command instead of
    // collapsing it into that generic failure.
    const operations = createGracefulBashOperations({ shellPath: "/bin/sh" });

    const result = await operations.exec("kill -TERM $$", process.cwd(), {
      onData: () => undefined,
      timeout: 5,
    });

    expect(result.exitCode).toBe(128 + osConstants.signals.SIGTERM);
  });

  it("rejects with a timeout marker when the shell exceeds the requested timeout", async () => {
    // Intent: command timeout is user-facing behavior; callers convert this
    // marker into a clear bash tool error.
    const operations = createGracefulBashOperations();

    await expect(operations.exec("sleep 1", process.cwd(), {
      onData: () => undefined,
      timeout: 0.05,
    })).rejects.toThrow("timeout:0.05");
  });

  it("rejects timer-overflow timeouts before launching a shell", async () => {
    // Intent: direct adapter callers must receive the same bounded timer contract as the
    // registered bash wrapper instead of Node silently clamping the timeout to 1ms.
    const operations = createGracefulBashOperations({ shellPath: "/definitely/missing/pi-base-shell" });

    await expect(operations.exec("printf should-not-run", process.cwd(), {
      onData: () => undefined,
      timeout: 3_000_000,
    })).rejects.toThrow("timeout must be <=");
  });

  it("rejects when the caller aborts a running shell command", async () => {
    // Intent: agent cancellation must stop the child process and surface an
    // aborted result instead of waiting for the command to finish naturally.
    const operations = createGracefulBashOperations();
    const controller = new AbortController();
    const pending = operations.exec("sleep 1", process.cwd(), {
      onData: () => undefined,
      signal: controller.signal,
    });

    controller.abort();

    await expect(pending).rejects.toThrow("aborted");
  });

  it("does not launch a shell when the caller is already aborted", async () => {
    // Intent: a pre-aborted request must short-circuit before shell resolution or spawn; the
    // missing path makes any accidental setup work observable instead of cancellation.
    const operations = createGracefulBashOperations({ shellPath: "/definitely/missing/pi-base-shell" });
    const controller = new AbortController();
    controller.abort();

    await expect(operations.exec("printf should-not-run", process.cwd(), {
      onData: () => undefined,
      signal: controller.signal,
    })).rejects.toThrow("aborted");
  });

  it("writes commands to stdin when the shell configuration requires stdin transport", async () => {
    // Intent: legacy WSL bash uses `bash -s`; appending the command to argv silently executes
    // nothing, while Pi's public shell contract requires writing the command to stdin.
    shellConfigState.override = { shell: getShellConfig().shell, args: ["-s"], commandTransport: "stdin" };
    const operations = createGracefulBashOperations();
    const chunks: Buffer[] = [];

    const result = await operations.exec("printf stdin-transport", process.cwd(), {
      onData: (chunk) => chunks.push(chunk),
      timeout: 2,
    });

    expect(result.exitCode).toBe(0);
    expect(Buffer.concat(chunks).toString("utf8")).toBe("stdin-transport");
  });

  it.skipIf(process.platform === "win32").each([
    { name: "quiet sleeping descendant", command: "sleep 30 & echo done; echo __PI_SHELL_PID__=$$; echo __PI_DESC_PID__=$!" },
    { name: "chatty descendant", command: "(while :; do echo tick; sleep 0.05; done) & echo done; echo __PI_SHELL_PID__=$$; echo __PI_DESC_PID__=$!" },
  ])("returns after the foreground cap while the $name remains live", async ({ command }) => {
    // Intent: real descendant processes reproduce inherited stdout/stderr handles; cleanup must kill the group even after the shell exits.
    const operations = createGracefulBashOperations({ shellPath: "/bin/sh", maxPostExitWaitMs: 1_000 });
    const chunks: Buffer[] = [];
    const startedAt = Date.now();
    const pending = operations.exec(command, process.cwd(), {
      onData: (chunk) => chunks.push(Buffer.from(chunk)),
      timeout: 10,
    });
    let deadline: NodeJS.Timeout | undefined;
    let result: Awaited<typeof pending> | undefined;
    let shellPid: number | undefined;
    let descendantPid: number | undefined;
    try {
      result = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error("shell foreground wait exceeded 2 seconds")), 2_000);
        }),
      ]);
      clearTimeout(deadline);
      const output = Buffer.concat(chunks).toString("utf8");
      shellPid = Number(output.match(/__PI_SHELL_PID__=(\d+)/)?.[1]);
      descendantPid = Number(output.match(/__PI_DESC_PID__=(\d+)/)?.[1]);
      expect(result.exitCode).toBe(0);
      expect(output).toContain("done");
      expect(Number.isInteger(shellPid) && shellPid > 0).toBe(true);
      expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(() => process.kill(descendantPid!, 0)).not.toThrow();
    } finally {
      if (deadline) clearTimeout(deadline);
      const finalOutput = Buffer.concat(chunks).toString("utf8");
      shellPid ??= Number(finalOutput.match(/__PI_SHELL_PID__=(\d+)/)?.[1]);
      descendantPid ??= Number(finalOutput.match(/__PI_DESC_PID__=(\d+)/)?.[1]);
      if (shellPid && Number.isInteger(shellPid)) {
        try { process.kill(-shellPid, "SIGTERM"); } catch { /* the group may have exited between the assertion and cleanup */ }
        try { process.kill(-shellPid, "SIGKILL"); } catch { /* group cleanup is best-effort after SIGTERM */ }
      }
      if (descendantPid && Number.isInteger(descendantPid)) {
        try { process.kill(descendantPid, "SIGKILL"); } catch { /* it may already have exited */ }
      }
      await pending.catch(() => undefined);
    }
  });

  it("passes commands only through the host-selected environment variable in env mode", async () => {
    // Probe the actual child boundary without requiring a Windows Bash installation.
    // The payload exceeds the native Windows Bash argv limit and must arrive literally.
    const probe = `process.stdout.write(JSON.stringify({
      argc: process.argv.length - 1,
      firstArg: process.argv[1],
      command: process.env[${JSON.stringify(commandEnvVar)}],
      caller: process.env.PI_BASE_TEST_CALLER,
    }))`;
    shellConfigState.override = {
      shell: process.execPath,
      args: ["-e", probe, "--", "runner-arg"],
      commandTransport: "env",
    };
    const command = "printf '%s\\n' \"$HOME\" 'literal `text`'\n".repeat(288);
    const env = Object.freeze({ ...process.env, [commandEnvVar]: "stale", PI_BASE_TEST_CALLER: "preserved" });
    const chunks: Buffer[] = [];

    const result = await createGracefulBashOperations().exec(command, process.cwd(), {
      onData: (chunk) => chunks.push(chunk),
      timeout: 2,
      env,
    });

    expect(result.exitCode).toBe(0);
    const output = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    expect(output.argc).toBe(1);
    expect(output.firstArg).toBe("runner-arg");
    expect(output.command).toBe(command);
    expect(output.caller).toBe("preserved");
  });
});
