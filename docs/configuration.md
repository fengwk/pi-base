<p align="center">
  🌐 <a href="configuration.md">English</a> · <a href="configuration.zh-CN.md">简体中文</a>
</p>

# Configuration Reference

See [`examples/pi-base.json`](../examples/pi-base.json) for a complete example.

> **Upgrading?** Follow the [`bash` → `shell` migration checklist](shell-migration.md) when installing the new version. There is no alias.

## Configuration files

| Scope | Path |
|-------|------|
| Global | `pi-base.json` in Pi's configuration directory, `~/.pi/agent/pi-base.json` by default |
| Project | Nearest `<repo>/.pi/pi-base.json` found by searching upward from cwd |

The global `pi-base.json` path is resolved in the following precedence order (for all runtime settings, including permissions, YOLO, `toolModels`, notifications, compaction, subagents, and `globalAgentsFile`):

1. Explicit `PI_BASE_GLOBAL_SETTINGS_PATH` environment variable (highest precedence, overrides all other sources);
2. Session `agentDir/pi-base.json`: auto-detected when the session uses Pi's `DefaultResourceLoader`; for custom `ResourceLoader` implementations (Pi's public `ResourceLoader` interface does not guarantee exposing `agentDir`), pass `piBaseExtension(pi, { contextFilePolicy: { agentDir, noContextFiles } })` explicitly;
3. Process-level fallback: when no session `agentDir` is detected or supplied, follows Pi's `--agent-dir` (Pi 1.7+) or `PI_CODING_AGENT_DIR`, defaulting to `~/.pi/agent/pi-base.json`.

If your custom directory previously relied on `~/.pi/agent/pi-base.json`, copy the file into that directory or set `PI_BASE_GLOBAL_SETTINGS_PATH` to keep sharing the original. For terminal session resume, prefer placing the file in the custom directory: the resume command preserves `--agent-dir` but does not replay temporary environment variables.

Runtime configuration is cached in-process per `(agentDir, globalSettingsPath, cwd)` scope. Run `/reload` after modifying it. `globalAgentsFile` follows the same path precedence and its contents are read separately at the start of each run.

Project `pi-base.json` is treated as trusted runtime configuration and is not gated by Pi's project-trust state. It can define executable LSP commands, so use project configuration only in repositories you trust. (MCP servers are configured separately in `.pi/mcp.json` or `~/.pi/agent/mcp.json` under Pi's native project-trust model).

## Validation

Configuration must be a JSON object. Only the following top-level keys are allowed:

- `lsp`
- `permission`
- `toolModels`
- `render`
- `notify`
- `yolo`
- `compactionModel`
- `compactionThinkingLevel`
- `contextCompression`
- `subagent`
- `systemPrompt`
- `defaultAgent`
- `globalAgentsFile` (global only)

Unknown fields produce an error and are not silently ignored.

## Merge rules

Project configuration and global configuration are merged field by field:

| Field | Rule |
|-------|------|
| `lsp.servers` | When the project declares `servers`, the global server map is replaced entirely |
| `permission` | Rule arrays are merged per tool, with project rules appended after global rules |
| `toolModels` | For each tool named in the project config, the project allowlist replaces the global allowlist |
| `render` | Defaults and per-tool mappings are merged |
| `notify` | Shallow merge; project fields override global fields |
| `yolo` | Project value overrides |
| `compactionModel` | Project value overrides |
| `compactionThinkingLevel` | Project value overrides |
| `contextCompression` | Scalars override item by item; arrays are replaced as a whole |
| `subagent` | Each field overrides item by item |
| `systemPrompt` | Shallow merge; project fields override global fields |
| `defaultAgent` | Project value overrides |
| `globalAgentsFile` | Global only; setting it at project scope is an error |

> **Note**: MCP is no longer configured in `pi-base.json`. Pi native MCP uses `~/.pi/agent/mcp.json` or `.pi/mcp.json` with standard `mcpServers` format. See the [MCP Migration Guide](mcp-migration.md) for migrating existing configs.

## `globalAgentsFile`

By default, pi-base adds `~/.agents/AGENTS.md` as the global file in `<project_context>` for both the main session and subagents. It replaces the context file from the session's agent directory, even when that directory is also an ancestor of the working directory. Other project and ancestor files keep their original order. If the default file is missing, no global file is added. There is no fallback to `~/.pi/agent/AGENTS.md`.

Set `globalAgentsFile` in the session's `agentDir/pi-base.json`. If `PI_BASE_GLOBAL_SETTINGS_PATH` is set, that file takes precedence:

```json
{
  "globalAgentsFile": "~/dotfiles/AGENTS.md"
}
```

Use an absolute path or a path starting with `~/`, `$HOME/`, or `${HOME}/`. Use `null` to skip global instructions without disabling project instructions. The CLI's `--no-context-files` and the SDK's `DefaultResourceLoader({ noContextFiles: true })` both skip global and project instructions, including in subagents. An SDK host with a custom resource loader can pass `contextFilePolicy: { agentDir, noContextFiles }` as a pi-base extension option. An explicit `noContextFiles: true` clears only the context files present when pi-base runs its hook; other prompt sections are unchanged. Without a policy, pi-base leaves the custom loader's context unchanged.

## `toolModels`

```json
{
  "toolModels": {
    "web_search": ["xai/grok-4.7", "google/gemini-4-*"],
    "url_context": []
  }
}
```

Keys are exact names of tools registered with Pi. An omitted tool keeps its normal behavior. An empty list disables that tool for every model. Patterns match the active model's full `provider/model` identifier, case-sensitively; `*` matches zero or more characters.

Pi-base adds matching registered `direct` and `model-only` tools without requiring them in Agent `tools:` lists. It hides them and blocks calls on nonmatching models even if an Agent lists them or YOLO mode is on. The policy also applies after `/model` and in subagent sessions.

This does not install a tool, check provider capability, activate unloaded `codemode`/`deferred` tools, or bypass permission rules. Runtime-owned tools such as `task` can be restricted by the model rules, but still require their normal activation conditions.

`toolModels.jobs`, `toolModels.job_list`, and `toolModels.job_cancel` are configuration errors. Both job tools follow `shell` or `task` after filtering. Restrict those source tools by model or use `permission.job_list` and `permission.job_cancel` to control calls.

## `lsp`

```json
{
  "lsp": {
    "servers": {
      "typescript": {
        "command": ["typescript-language-server", "--stdio"],
        "extensions": [".ts", ".tsx", ".js", ".jsx"],
        "firstMatchMarkers": [".git", "package.json", "tsconfig.json"],
        "requestTimeoutMs": 60000
      }
    }
  }
}
```

Server fields:

| Field | Required | Description |
|-------|----------|-------------|
| `command` | Yes | Executable and arguments; the first item must be on PATH or an absolute path |
| `extensions` | Yes | File extensions the server handles |
| `rootMarkers` | No | Root markers for multi-module projects; the topmost match wins |
| `firstMatchMarkers` | No | The first match wins when searching upward |
| `requestTimeoutMs` | No | Per-request timeout, default 60000 |
| `workspaceData` | No | jdtls workspace data configuration |

`workspaceData`:

```json
{
  "mode": "stable",
  "baseDir": "/absolute/path/to/jdtls-workspaces"
}
```

- `stable`: uses a stable hash directory for the same project.
- `process`: the directory name additionally includes the PID.
- `disabled`: does not automatically add `-data`.

Command paths support `~/`, `$HOME/`, and `${HOME}/`. Other environment variables are not interpolated.

## `permission`

Supports `allow`, `ask`, and `deny`.

```json
{
  "permission": {
    "*": "allow",
    "edit": "ask",
    "write": "ask",
    "shell": {
      "*": "ask",
      "git status*": "allow"
    }
  }
}
```

Rules can be strings or `pattern -> action` objects. Global rules (`*`) run before tool-specific rules, and within each scope the last matching rule wins. When a target can be resolved and no rule matches, the default action remains `allow`; writing only `allow` rules does not create a deny-by-default allowlist unless preceded by `"*": "ask"` or `"*": "deny"`.

Path tools reuse the tool's real path resolution (literal `@`, `~`/`$HOME`/`${HOME}`, spaces, platform separators, and LSP `file://` URLs). `workdir` affects file localization only and never shifts the trusted authorization root, which is the directory of the loaded project `.pi/pi-base.json` (or the session `cwd` when no project config exists):

- **`allow` rules** match only the canonical real target (`realpath`-resolved absolute path, or nearest existing ancestor directory plus remaining segments for new paths): only the global `"*"` matches any resolved target, absolute rules (starting with `/`, `~`/`$HOME`/`${HOME}`, or a Windows drive `[A-Za-z]:/` / UNC prefix) match only the canonical absolute path, and relative rules (including leading wildcards such as `"*.md"` or `"*/docs/*.md"`) match only the normalized relative path when the canonical target is strictly contained inside the trusted root. Different drives, UNC shares, parent traversal (`..`), outside `workdir` aliases, and symlink escapes cannot satisfy relative `allow` rules; authorize targets outside the trusted root with explicit absolute rules.
- **Restrictive (`deny` / `ask`) rules** match both the canonical target and legacy input/workdir/lexical aliases (including raw LSP `file://` URLs) so existing restrictions are never silently weakened. Untrusted aliases neither grant `allow` nor trigger an extra `ask` when no restrictive rule matches.
- **Unresolvable targets** (broken symlinks, symlink loops, inaccessible directories, non-directory parents, malformed `workdir`, or malformed `file://` URLs) preserve explicit `deny` rules and otherwise fall back to `ask` (blocked without interactive UI or subagent relay) whenever restrictive rules apply.

Spaces at either end of a path are significant. Wildcards also match line breaks in file names.

> **Path migration notes:** Relative `allow` rules (such as `"src/*.ts": "allow"`) no longer match calls targeting another directory via `workdir`, traversal spellings like `src/../secret.ts`, or symlinks pointing outside the trusted root. Anchor relative `allow` rules to the trusted root (for example `"repo/src/*.ts": "allow"`) or use explicit absolute rules for targets outside the root. Existing `deny` and `ask` rules remain compatible.

The `shell` tool applies the same static command analysis across foreground, `background`, and `detach` modes. Shell rules trim outer whitespace and match case-sensitively without path slash replacement or `HOME` expansion:

- **`allow` rules** match only the complete normalized command segment. Extra arguments require an explicit wildcard (for example `"git status*"` or `"git *"` rather than bare `"git status"`), and candidates obtained by stripping environment assignments, executable paths/quoting, or trailing arguments do not grant extra `allow`.
- **Restrictive (`deny` / `ask`) rules** still match both the complete segment and stripped/normalized compatibility candidates (such as environment-prefixed, quoted, escaped, or absolute-path invocations and bare command prefixes) so legacy restrictions are never downgraded.
- Composite commands merge segment decisions with `deny > ask > allow`. Commands that cannot be conservatively analyzed (such as `$((...))`, `((...))`, `[[...]]`, unquoted `{`/`}`, `$'...'`/`$"..."`, complex `${...}`, `builtin`/wrapper launchers, FD-prefixed or unterminated heredocs, or substitutions) keep explicit `deny` rules (including on already-parsed segments) and otherwise fall back to `ask` whenever restrictive rules apply.

> **Shell migration notes:** Exact `allow` rules without `*` (such as `"git status": "allow"`) now match only the exact command without extra arguments, `"npm *": "allow"` requires a space and argument (and no longer auto-allows `NODE_ENV=test npm test` or `/usr/bin/npm test`), and shell syntax like `$((...))`, `((...))`, `[[...]]`, unquoted `{...}`, or `builtin` now falls back to `ask` unless explicitly denied. Add explicit wildcards (such as `"git status*"`) or explicit prefixed rules (such as `"NODE_ENV=test npm *"`) where intended. Existing `deny` and `ask` rules remain compatible.

> **Job tool migration notes (`jobs` → `job_list`, `job_cancel`):** The legacy `permission.jobs` key is rejected in both global and project configs (including when mixed with the new keys) so existing restrictions never silently fall back to `allow`. Copy your previous `permission.jobs` rule to `permission.job_list` and `permission.job_cancel` (each evaluates against target `"*"`, then refine per tool if needed). Similarly, replace `"jobs"` in `contextCompression.tools`, `render.collapsedToolResultLines`, `render.collapsedToolResultMaxChars`, and host CLI filters (for example `--exclude-tools job_list,job_cancel`).

Permission guards against accidental operations; it is not a security sandbox.

## `render`

```json
{
  "render": {
    "collapsedToolResultLines": {
      "*": 20,
      "read": 10,
      "grep": 15,
      "lsp_*": 5
    },
    "collapsedToolResultMaxChars": {
      "*": 10000,
      "shell": 4000
    }
  }
}
```

- Numeric values represent the global default.
- Objects support exact tool names, wildcards, and `*`.
- Match priority: exact name > wildcard > `*`.
- Setting a line count to 0 hides successful content; errors keep a limited diagnostic preview.
- These limits apply to tool calls, not [background receipts](tools/jobs.md) and compaction snapshots. Those always collapse to one line.

If a known display option has an invalid value, Pi warns and ignores the `render` block in that file. A project then inherits valid global display settings, or uses the built-in defaults. Other settings in the file still apply if valid. Malformed JSON, an invalid `render` object, unknown keys, and invalid non-display settings are still rejected. The `loadPiBaseSettings` API also rejects invalid display values.

## `notify`

```json
{
  "notify": {
    "permissionAsked": true,
    "agentEnd": true,
    "suppressCompletedAfterRejectionMs": 5000
  }
}
```

| Field | Default | Description |
|-------|---------|-------------|
| `permissionAsked` | `false` | Notify before a permission prompt |
| `agentEnd` | `false` | Notify once on completion or final error, after retries finish. Cancelled runs and retry waits stay silent. |
| `suppressCompletedAfterRejectionMs` | `5000` | Suppress completed notifications after a permission rejection |

Desktop notifications are supported on Linux desktop and WSL. A tmux jump targets stable session, window, and pane IDs, compares the selected client’s current state in that order, and changes only the levels that differ. It stops on failure and verifies what the same client displays. Window and pane selections are shared by tmux, so other clients displaying the same session or a linked window can see those changes without being switched to another session.

### GNOME Wayland

Install and enable [Activate Window By Title](https://extensions.gnome.org/extension/5021/activate-window-by-title/) (`activate-window-by-title@lucaswerkmeister.de`) for your GNOME Shell version. The focus action needs `tmux`, `gdbus`, and `python3` with PyGObject (`python3-gi` on Ubuntu); Linux notifications also require `notify-send`. In the **host tmux** configuration set:

```tmux
set -g set-titles on
set -g set-titles-string '#S:#I:#W [pi-tmux:#{pid}:#{client_pid}]'
```

The terminal must preserve the `[pi-tmux:<server>:<client>]` suffix **at the end** of its GNOME window title. Click the notification body to jump. The D-Bus helper keeps the same connection open from sending the notification until the click, dismissal, or `PI_NOTIFY_ACTION_TIMEOUT_SEC` seconds (default `600`). This lets it receive clicks that GNOME directs back to the sender. Without PyGObject, notification action support, or a safe tmux target, Pi sends a plain notification instead.

When a notification is created, Pi records the source server, pane, session, and attached client candidates. It prefers clients viewing the source pane, then other clients in its session, breaking ties by numeric PID. A client from another session is eligible as a fallback only if exactly one was attached outside the source session at creation time. A client that changes sessions remains eligible; clients attached later or with a reused tty are not. The pane must belong to just one session and remain in that session, but it can move to another window there.

On click, the extension must match a candidate’s exact title suffix before tmux is changed. This skips SSH clients without a matching local window. After the jump, the script requests activation again; an extension match means it asked GNOME to activate the window, not that focus was observed. A stale target, missing window, or failed activation or jump reports the failing stage on stderr.

For an opt-in focus smoke test, run `python3 scripts/test-gnome-focus.py --run` from Alacritty. It opens temporary windows on an isolated tmux server and checks focus and pane selection. It does not test clicking a desktop notification.

To roll back, remove the two `set-titles` lines and **restore the previous `set-titles` and `set-titles-string` values in the running tmux server**. Reloading the configuration alone does not clear those settings. You can disable the extension and still receive plain notifications.

### WSL and other Linux desktops

WSL uses the Windows notification helper. Other Linux desktops use `notify-send` for the Jump action and do not require PyGObject. The jump resolves the original pane ID on its captured tmux server, even after renumbering or moving the pane. If the pane is linked to several sessions but is no longer in the captured session, it stops rather than guessing. It prefers the captured terminal, then a client in the target session. Otherwise it only falls back to a sole terminal client and refuses to guess between several. Older Windows notifications carrying `session:window.pane` still work if those names and indexes still match.

## `yolo`

Boolean, default `false`. When enabled, the permission guard is skipped.

`/yolo` only toggles the runtime state in the current process; it does not write back to the JSON.

## `mcp` (Native MCP)

MCP is configured separately in `~/.pi/agent/mcp.json`, or `.pi/mcp.json` for a
trusted project. Project entries replace same-name global entries. It is not a
`pi-base.json` field. Use explicit `direct` exposure:

```json
{
  "mcpServers": {
    "local-server": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    },
    "remote-server": {
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${DOCS_TOKEN}"
      },
      "timeout": 60,
      "exposure": "direct"
    }
  }
}
```

`command` and `args` configure stdio; `url` configures streamable HTTP.
`timeout` is in seconds. Keep literal credentials out of checked-in files.
`exposure: "direct"` is independent of `codemode` registration or activation.
Native discovery extensions and `defaultTools` are configured in Pi's
`settings.json`, not as new `pi-base.json` fields; see the
[Pi 1.0 settings example](tools/mcp.md#native-discovery-settings) to enable
`codemode` and disable tool search.
See [Native MCP tools](tools/mcp.md) for Agent policy and session behavior, and
the [migration guide](mcp-migration.md) for the one-time CLI and safety rules.

## `subagent`

```json
{
  "subagent": {
    "maxDepth": 2,
    "maxConcurrency": 10,
    "maxTotalConcurrency": 20,
    "idleTimeoutMs": 300000,
    "modelMaxRetries": 2,
    "maxTurns": 50
  }
}
```

| Field | Default | Description |
|-------|---------|-------------|
| `maxDepth` | `2` | Root depth is 1; `task` is not injected once the limit is reached |
| `maxConcurrency` | `10` | Limit on Subagent startup reservations and unfinished Subagent jobs directly owned by one parent session |
| `maxTotalConcurrency` | Not enabled | Limit on Subagent startup reservations and unfinished Subagent jobs across the root delegation tree |
| `idleTimeoutMs` | Not enabled | Timeout when there is no session activity; pauses during tool execution, waits for child jobs and shutdown |
| `modelMaxRetries` | Inherit Pi `retry.maxRetries` | Automatic model-call retries for each delegated session; `0` disables them |
| `maxTurns` | `50` | Default turn budget at dispatch or resume for requesting a phase report, not a hard stop. A delivered steer restarts the count and keeps the current budget unless `max_turns` is specified. |

## `contextCompression`

Off by default. When `contextCompression` is not configured, no historical tool results are replaced. Before a provider request, the feature projects the messages and replaces the content of qualifying old `toolResult`s with short placeholder text, reducing the historical tool output sent to the model; it does not generate conversation summaries and does not enlarge the model's context window.

There are two independent ways to enable it:

- `anchorHygiene: true`: after a file is later modified successfully, earlier successful `read` and `edit` results for the same path are replaced. Failed results and `write` acknowledgements are not replaced by this mechanism.
- `tools` with a non-empty array: age compression is applied to the listed tools. Only successful results that are both outside the retention window and match a listed tool name are replaced; `read` results for skill files are kept.

When neither is enabled, `contextCompression` has no effect. Compression only replaces the content of tool results sent to the model; it does not replace user messages, assistant messages, tool call arguments, or tool errors. The placeholder indicates that content was omitted. It does not repeat the operation or authorize a retry. Consider side effects and cost when choosing which tools to compress.

Enable it only in long sessions with dense tool calls that show clear context pressure. Keep it off for short sessions, tasks that still need full debug output, or commands that cannot be safely replayed.

```json
{
  "contextCompression": {
    "anchorHygiene": true,
    "tools": ["read", "grep", "find", "shell", "edit", "write"],
    "retainedUserMessageRounds": 2,
    "retainedAssistantTurns": 4,
    "enabledProviders": ["openai"],
    "disabledProviders": ["xai"]
  }
}
```

- `anchorHygiene`: enables stale file context cleanup; default `false`.
- `tools`: tool names allowed to undergo age compression; age compression is off when missing or an empty array.
- `retainedUserMessageRounds` / `retainedAssistantTurns`: together define the age threshold at which results enter the age compression scope; defaults are `2` and `4` respectively once age compression is enabled.
- `enabledProviders`: takes effect only for the listed providers; an empty array disables it for all.
- `disabledProviders`: explicitly excludes providers; it cannot be an empty array.

## `compactionModel`

```json
{
  "compactionModel": "google/gemini-2.5-flash",
  "compactionThinkingLevel": "high"
}
```

`compactionModel` must use the `provider/model` format. `compactionThinkingLevel` takes effect only when `compactionModel` is also configured.

Custom compaction streams through the session's model registry, preserving request-time provider authentication and configured endpoints/headers. Resolved OAuth tokens are not replayed as explicit API keys. If the model is unavailable or the request fails, pi-base warns and falls back to Pi's current-model compaction.

Allowed thinking level values:

- `off`
- `minimal`
- `low`
- `medium`
- `high`
- `xhigh`
- `max`

## `defaultAgent`

```json
{
  "defaultAgent": "reviewer"
}
```

Agent selection priority at session startup:

```text
Agent persisted in the current session
  > --agent
  > defaultAgent
  > built-in default
```

The first item exists only in sessions that restored or inherited agent state; fresh sessions start evaluating from `--agent`.

## `systemPrompt`

```json
{
  "systemPrompt": {
    "includeModel": false
  }
}
```

| Field | Default | Description |
|-------|---------|-------------|
| `includeModel` | `true` | Controls whether Pi's generated `<model>` identity section is sent in model requests |

Set `false` to omit Pi's generated `<model>` identity from requests in both root sessions and subagents. A model switch no longer leaves an empty system message when only this section changes. On hosts that do not generate an identity, this setting adds nothing.

Only the outgoing request changes. The saved transcript, model selection, tool declarations, explicit `sections.model` overrides and `forceSystemPrompt` are unaffected. Historical sections have no provenance, so pi-base recognizes Pi's standard identity format; it does not scan user messages or other prompt text. Use `/reload` after editing.
