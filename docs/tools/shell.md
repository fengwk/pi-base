<p align="center">
  🌐 <a href="shell.md">English</a> · <a href="shell.zh-CN.md">简体中文</a>
</p>

# `shell`

[← Tool index](README.md) · [Shared architecture](../architecture.md)

## Purpose

Runs shell commands in a specified working directory and streams stdout/stderr.

## Entry point

- Registration: [`src/bash-renderer-register.ts`](../../src/bash-renderer-register.ts)
- Child process adaptation: [`src/bash-operations.ts`](../../src/bash-operations.ts)
- Call/result rendering: [`src/bash-renderer-core.ts`](../../src/bash-renderer-core.ts)
- Schema: [`src/schemas/shell.ts`](../../src/schemas/shell.ts)
- Prompt: [`prompts/shell.md`](../../prompts/shell.md)

## Parameters

| Parameter | Required | Default | Description |
|-----------|----------|---------|-------------|
| `command` | yes | — | Shell command |
| `workdir` | no | session cwd | Directory in which the command runs |
| `timeout_seconds` | no | `120` foreground / `1800` background | Maximum runtime in seconds; the command and its child processes are killed at the limit. Must be positive and is not allowed with `detach`. |
| `background` | no | `false` | Start a managed background job; returns a job ID immediately and delivers a `<shell_result>` when it ends. Cannot be used in nested tool calls. |
| `detach` | no | `false` | Start a process that outlives the session; returns a job ID, PID, and log path. No timeout or result; cannot be combined with `background`. |

## Execution chain

```text
Resolve workdir and validate mode
  -> Get cwd-scoped `shell` tool
  -> getShellConfig
  -> Foreground: spawn, stream output, wait for exit / timeout / abort
  -> Background: spawn managed job, write log, deliver `<shell_result>` on exit
  -> Detach: spawn independent process, write log, return PID and log path
  -> `shell` renderer
```

The registration layer reuses the Bash tool contract of `@earendil-works/pi-coding-agent` but injects the local `createGracefulBashOperations` to unify process-tree termination and inherited stdio handling.

## Shell selection

The shell configuration is determined by Pi's `getShellConfig`.

On Linux/macOS, when `$SHELL` is Bash or Zsh, the renderer builds host shell options and loads the following startup files:

- Bash: `.bash_profile`, `.bash_login`, `.profile`, `.bashrc`
- Zsh: `.zshenv`, `.zprofile`, `.zshrc`

Windows uses the platform default shell configuration.

The local operations follow the command transport selected by `getShellConfig`: argv (the default), stdin, or env. Pi 1.8 uses env transport for native Windows Bash: the command is passed in Pi's designated environment variable rather than appended to the shell's arguments.

## Execution modes and child processes

- **Foreground (default):** waits for the command and returns its output. The default timeout is 120 seconds. A timed-out command and its process tree are terminated; timeout results include the configured limit.
- **Background (`background: true`):** returns immediately with a `jb_` job ID. The default timeout is 1800 seconds. Output is appended to a per-job log under the system temporary directory; completion or failure is delivered asynchronously as a `<shell_result>` receipt. Background mode is rejected for nested tool calls because they cannot receive later messages.
- **Detach (`detach: true`):** starts a process independent of the session, waits about one second, then returns a `jb_` ID, PID, and log path if it is still running. It has no timeout and sends no completion result. Use `jobs` to cancel it. It cannot be combined with `background` or `timeout_seconds`.
- Non-Windows managed processes use a detached process group. Foreground stdout and stderr go into the same stream; timeout and abort terminate the process tree.
- After the foreground shell exits, the tool waits at most one second for remaining output. If a descendant still holds the pipes open, later output is discarded without closing the pipes or keeping Pi alive.

The foreground implementation relies on [`src/process-termination.ts`](../../src/process-termination.ts) and the internal `waitForChildProcess` helper.

## Permission

The `shell` tool does not match by path; it first goes through [`src/bash-command-analyzer.ts`](../../src/bash-command-analyzer.ts).

The analyzer splits the command on the following top-level separators:

- `&&`
- `||`
- `|`
- `|&`
- `&`
- `;`
- Newlines

The analyzer recognizes quotes, redirections, and heredocs. `command`, `env`, `exec`, `nohup`, `eval`, `source`, `.`, `sh`, `bash`, `dash`, `zsh`, `ksh`, `ksh93`, `mksh`, and `fish` are marked as dynamic wrappers.

Dynamic command heads, command substitution, process substitution, control flow, or shell constructs that cannot be conservatively analyzed are not treated as safely parsed; without an explicit deny, they fall back to `ask`. See the [architecture notes](../architecture.md#paths-and-file-writes) for the public Permission boundaries.

## Result and rendering

The `shell` renderer:

- The streaming status shows elapsed time.
- The completed status shows total duration.
- Collapsed successful results keep trailing output first.
- Errors keep a limited amount of diagnostics even when configured for zero lines.
- When the upstream result already contains `fullOutputPath` or a truncation footer, the renderer does not add similar information again.

## Error

- Invalid mode combinations, non-positive timeouts, and nested background calls are rejected before execution.
- Spawn errors are converted to `Error: ...`.
- Foreground timeout uses the `timeout:<seconds>` marker inside the operations and is converted into a user result by the upstream Bash tool, with the actual timeout limit included.
- Background completion reports the exit status and a bounded output tail; the full output remains in the job log.
- Abort uses the `aborted` marker.
- Non-zero foreground command exits are returned by the upstream Bash tool with the exit code and output.

## Related tests

- [`tests/bash-index.test.ts`](../../tests/bash-index.test.ts)
- [`tests/bash-operations.test.ts`](../../tests/bash-operations.test.ts)
- [`tests/bash-renderer-behavior.test.ts`](../../tests/bash-renderer-behavior.test.ts)
- [`tests/bash-command-analyzer.test.ts`](../../tests/bash-command-analyzer.test.ts)
- [`tests/permission.test.ts`](../../tests/permission.test.ts)
- [`tests/process-termination.test.ts`](../../tests/process-termination.test.ts)
