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
| `timeout_seconds` | no | `120` foreground / `1800` background | Maximum runtime in seconds; reaching the limit requests termination. Must be positive and is not allowed with `detach`. |
| `background` | no | `false` | Start a managed background job; returns a job ID immediately and reports natural exit or timeout via `<shell_result>`. Cannot be used in nested tool calls. |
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

- **Foreground (default):** waits for the command and returns its output. The default timeout is 120 seconds. Timeout requests termination and reports the effective limit. The tool never switches modes automatically.
- **Background (`background: true`):** returns a `jb_` job ID and log path after launch and registration. The default timeout is 1800 seconds. Output is appended to a per-job log under the system temporary directory; completion or failure is delivered asynchronously as a `<shell_result>` receipt. Background mode is rejected for nested tool calls because they cannot receive later messages.
- **Detach (`detach: true`):** starts a process independent of the session, waits about one second, then returns a `jb_` ID, PID, and log path if it is still running. This does not establish readiness. It has no timeout and sends no completion result. Use `job_cancel` to stop it. It cannot be combined with `background` or `timeout_seconds`.
- Nested calls may use detach. If the process exits during startup, the reply includes its exit code and output instead of a running record. Nonzero exit, signal termination and spawn failure are errors.
- A normal exit follows the shell leader. Plain `&` does not register a service. With `detach`, run the service in the foreground of its own shell: a launcher that exits can leave an untracked child. When stopping a background command, Pi requests termination of the group (tree on Windows), escalates after 3 seconds and waits up to 5 seconds total. Unconfirmed cleanup means the process may still be running. Model cancellation reports directly through [`job_cancel`](jobs.md).
- After the foreground shell exits, the tool waits at most one second for remaining output. If a descendant still holds the pipes open, later output is discarded without closing the pipes or keeping Pi alive.

Detached processes survive session switches and `/reload`. The launching session and its original ancestors can manage them again within the same Pi process. A fork or a new parent does not inherit access. Restarting Pi loses management handles, not necessarily the processes.

The foreground implementation relies on [`src/process-termination.ts`](../../src/process-termination.ts) and the internal `waitForChildProcess` helper.

## Permission

Foreground, `background`, and `detach` modes all use `permission.shell` with the same policy evaluation. The `shell` tool does not match by path and does not apply path slash normalization or `HOME` expansion to shell rules; it first goes through [`src/bash-command-analyzer.ts`](../../src/bash-command-analyzer.ts).

The analyzer handles line continuations, comments, and quotes in a single lexical pass and splits the command on the following top-level separators:

- `&&`
- `||`
- `|`
- `|&`
- `&`
- `;`
- Newlines

The analyzer recognizes standard quotes, ordinary redirections, and standard standalone heredocs. `builtin`, `command`, `env`, `exec`, `nohup`, `eval`, `source`, `.`, `sh`, `bash`, `dash`, `zsh`, `ksh`, `ksh93`, `mksh`, and `fish` are marked as dynamic wrappers.

Dynamic command heads, command substitution, process substitution, arithmetic expansion/commands (`$((...))`, `((...))`), double-bracket tests (`[[...]]`), unquoted braces (`{`/`}`), special quotes (`$'...'`, `$"..."`), complex parameter expansions (`${...}`), FD-prefixed/attached or unterminated heredocs, control flow, or other shell constructs that cannot be conservatively analyzed are not treated as safely parsed; whenever restrictive rules apply, explicit `deny` rules take precedence (including on already-parsed segments) and everything else falls back to `ask`.

For parsed segments:

- Exact `allow` rules match only the complete segment; allowing extra arguments requires an explicit wildcard (`*`). Stripping environment prefixes, executable paths/quoting, or trailing arguments never grants additional `allow`.
- Restrictive (`deny` / `ask`) rules continue to match stripped and normalized compatibility candidates so existing restrictions are not weakened.
- Multi-segment commands merge decisions as `deny > ask > allow`.

> **Migration note:** If an existing `permission.shell` config relied on bare exact `allow` rules matching extra arguments (such as `"git status": "allow"` for `git status --short`), or on `"npm *": "allow"` matching `NODE_ENV=test npm test` or `/usr/bin/npm test`, update those entries to explicit wildcards (such as `"git status*"`) or explicit prefixed rules (such as `"NODE_ENV=test npm *"`). See [`permission` in Configuration](../configuration.md#permission) and the [architecture notes](../architecture.md#paths-and-file-writes) for full Permission boundaries.

## Result and rendering

The `shell` renderer:

- Appends `⟳` to the call header for `background` calls and `⧉` for `detach` calls, keeping full job IDs, PIDs, and log paths in the result body.
- The streaming status shows elapsed time.
- The completed status shows total duration.
- Collapsed successful results keep trailing output first.
- Errors keep a limited amount of diagnostics even when configured for zero lines.
- When the upstream result already contains `fullOutputPath` or a truncation footer, the renderer does not add similar information again.

Background [receipts](jobs.md) appear separately in the originating session. The collapsed title shows the command and status on one line, without output or diagnostics. Click the title in full-screen mode or use the view-wide shortcut (default `Ctrl+O`) for the full job ID, command, captured output and any exit code, timeout, stop status or log path. Expanding does not fetch omitted output.

## Error

- Invalid mode combinations, non-positive timeouts, and nested background calls are rejected before execution.
- Spawn errors are converted to `Error: ...`.
- Foreground timeout uses the `timeout:<seconds>` marker inside the operations and is converted into a user result by the upstream Bash tool, with the actual timeout limit included.
- Background receipts read only a bounded tail (up to 2,000 lines / 50 KiB of output). Large logs show a path instead of an estimated line count. Unreadable output is flagged separately from exit status. Startup cleanup skips linked directories and logs for jobs still tracked in this Pi process. After a restart, a detached service can keep running even if cleanup removes its log after seven days without output.
- Abort uses the `aborted` marker.
- Non-zero foreground command exits are returned by the upstream Bash tool with the exit code and output.

## Related tests

- [`tests/bash-index.test.ts`](../../tests/bash-index.test.ts)
- [`tests/bash-operations.test.ts`](../../tests/bash-operations.test.ts)
- [`tests/bash-renderer-behavior.test.ts`](../../tests/bash-renderer-behavior.test.ts)
- [`tests/bash-command-analyzer.test.ts`](../../tests/bash-command-analyzer.test.ts)
- [`tests/permission.test.ts`](../../tests/permission.test.ts)
- [`tests/process-termination.test.ts`](../../tests/process-termination.test.ts)
