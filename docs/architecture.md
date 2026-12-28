<p align="center">
  🌐 <a href="architecture.md">English</a> · <a href="architecture.zh-CN.md">简体中文</a>
</p>

# Architecture

## RPC job status

In `ctx.mode === "rpc"`, the root session publishes `ctx.ui.setStatus("pi-base:jobs", json)` through Pi's `extension_ui_request` / `setStatus` event. The JSON contract is:

```json
{"v":1,"jobs":[{"id":"jb_example","kind":"subagent","status":"running","turns":3,"toolCalls":7,"activity":"read","model":"provider/model"}]}
```

Only running managed jobs started directly by the root session appear. Jobs started by subagents are excluded because their results go to that subagent, so a host could not observe them ending. Detached processes are also excluded. `kind` is `shell` or `subagent`. Counters, activity and model are optional. Activity reuses the widget's live tool name (single line, at most 200 characters), without raw arguments or stale monitor previews; shell activity is omitted. Updates are deduplicated and throttled to one per second. The UTF-8 JSON is limited to 8 KiB: activity is removed first, then newest jobs are omitted. When all jobs finish, the status is cleared immediately with `undefined`; session close clears it and releases the unreferenced timer and subscription. TUI, print, JSON and child sessions do not publish this key.

## Extension entry point

The package entry is [`index.ts`](../index.ts); the actual initialization is done by `piBaseExtension` in [`src/index-impl.ts`](../src/index-impl.ts).

```text
Pi
  -> index.ts
  -> piBaseExtension(pi, options)
     -> Load runtime configuration
     -> Register base tools
     -> Register Agent / job support / Notify
     -> Register Subagent / Permission
     -> Register lifecycle hooks (integrating with Pi native MCP)
```

`package.json` points to `index.ts` via `pi.extensions`. The extension runs inside Pi and mounts its capabilities onto the current session. Background shell jobs can use a separate process guardian on POSIX.

## Initialization order

`piBaseExtension` registers components in the following order:

1. Register compaction model support.
2. Create an LSP resolver factory that loads configuration by working directory.
3. Register session startup and reload handling.
4. Register base tools:
   - `read`
   - `grep`
   - `find`
   - `shell`
   - `job_list`, `job_cancel`
   - `edit`
   - `write`
   - three LSP tools
5. Register the Markdown Agents and the `--agent` flag.
6. Register background-job support (`src/jobs/index.ts`), then LSP shutdown.
7. Register Notify and Subagent (MCP tools are provided natively by Pi via `~/.pi/agent/mcp.json`).
8. Register the Permission guard, `/yolo`, `/resume-all`, `/jobs`, and `/subagent`.
9. Register context compression, provider request, and the unified `tool_result` hooks.

Registration order is constrained by the following dependencies: Permission reuses Notify's permission callback; Subagent is registered after the Agent catalog can provide allowlists.

## Modules

| Module | Responsibility |
|--------|----------------|
| [`src/index-impl.ts`](../src/index-impl.ts) | Extension wiring, tool registration, and lifecycle orchestration |
| [`src/config.ts`](../src/config.ts) | Configuration parsing, validation, path normalization, and merging |
| [`src/runtime-settings.ts`](../src/runtime-settings.ts) | Cached runtime configuration and YOLO state scoped by `(agentDir, globalSettingsPath, cwd)` |
| [`src/agent-support.ts`](../src/agent-support.ts) | Markdown Agent loading, switching, and tool and skill allowlists |
| [`src/subagent/`](../src/subagent/) | `task`, session creation/resumption, concurrency, permission relay, and UI |
| [`src/jobs/`](../src/jobs/) | IDs and the active job registry (`ids`, `registry`), transcript records (`records`), start/stop control (`control`), receipt delivery (`delivery`), lifecycle and reminders (`lifecycle`, `reminders`), shell execution and process cleanup (`shell-jobs`, `guardian`), and the `job_list` / `job_cancel` tools (`jobs-tool`) |
| [`src/jobs/ui/`](../src/jobs/ui/) | [Job tree, panels, and message renderers](background-jobs-design.zh-CN.md#11-界面) |
| [`src/lsp/`](../src/lsp/) | LSP discovery, client pool, and tool implementations |
| [`src/permission.ts`](../src/permission.ts) | Tool call permission matching and confirmation |
| [`src/context-compression.ts`](../src/context-compression.ts) | Compression of old tool results and file anchor cleanup |
| [`src/tool-output-core.ts`](../src/tool-output-core.ts) | Unified output truncation and full-result persistence |
| [`src/render.ts`](../src/render.ts) | Common call/result rendering and collapsing |

## Session lifecycle

### session_start

At root session startup or reload:

- Load or invalidate the `pi-base.json` cache.
- Clear the LSP resolver cache; close existing LSP clients on reload.
- Restore the current Agent and runtime state.
- Pi native MCP establishes per-session server connections in the background.
- Restore the Agent policy without warning merely for not-yet-ready MCP tools.
- Register the root session's diagnostic relay. A root with a UI also handles Subagent permission requests and displays the live job tree.

Subagent sessions carry their own depth, root session id, and Agent state, and do not duplicate root UI resources.

### session_shutdown

- The session disables automatic wake and stops managed jobs before the root closes shared LSP clients. A late result cannot restart the outgoing session during LSP shutdown.
- Native MCP per-session connections terminate upon session disposal.
- Clean up notifications, permission hosts, widgets, and the diagnostics host.
- Reload and terminal shutdown use different cleanup paths; reload does not release resources that continue to be reused after the reload.

### before_agent_start

pi-base owns the default system prompt and uses Pi's structured renderer. The Agent module updates `event.systemPromptOptions` in place instead of returning an opaque `systemPrompt`:

- The preamble comes from the active Agent's Markdown body, then the configured prompt (`--system-prompt` or `SYSTEM.md`), then [`prompts/default-system.md`](../prompts/default-system.md). This skips Pi's default identity, tool summaries, generic rules, and documentation links.
- Each run appends the trimmed contents of [`prompts/base.md`](../prompts/base.md) to the preamble. The file itself supplies the `<runtime>` tags around the shared harness and Agent Loop description; the loader does not create a separate section. An empty or missing file adds nothing. For personal additions, use Pi's `APPEND_SYSTEM.md` or `globalAgentsFile`, since `pi update` resets managed package clones. A forced prompt is never changed. Tool usage lives in the tool declarations, with no separate usage section. Before each model request, pi-base refreshes its `<rules>` and `<subagents>` sections from the final tool declarations and contributed guidelines. Explicit sections and forced prompts from other extensions are left intact.
- `<subagents>` contains the same [delegation policy](../prompts/task-system.md) at any depth where `task` is available, plus the current role's `<available_subagents>`. An agent that cannot delegate has no `<subagents>` section.
- Wait guidance for jobs lives in the `shell` and `task` descriptions; `<rules>` dynamically loads built-in tool guidance (preferring declared dedicated file tools over `shell` except for bulk changes across many files, and running `shell` commands that may exceed the ~120s default foreground timeout with `background: true` from [`prompts/shell-background.md`](../prompts/shell-background.md)), tool-contributed `promptGuidelines` in deterministic canonical/ASCII order for prompt-cache stability, message provenance ([`prompts/job-messages.md`](../prompts/job-messages.md)), and in subagent sessions (`depth > 1`), the single-line delivery note ([`prompts/subagent-report.md`](../prompts/subagent-report.md)) without imposing a report template. A request carrying a job result or reminder retains the source and trust rules even after tool restrictions remove the job tools.
- pi-base replaces Pi's global context file with the [configured global instructions](configuration.md#globalagentsfile). Pi still discovers project context files and renders the combined context, appended instructions, and filtered skills. `<cwd>` contains the normalized, XML-escaped path.
- When [`systemPrompt.includeModel`](configuration.md#systemprompt) is `false`, pi-base strips Pi's generated `<model>` section (and model-only patches within a session) during `context_with_system` before provider requests, while preserving explicit `sections.model` overrides and `forceSystemPrompt`.

Extensions can still contribute other sections before or after this hook. An explicit `forceSystemPrompt` continues to override the rendered text.

`contextFiles` remain raw shared inputs so later extensions can inspect and modify them. Pi renders the file paths and contents verbatim; the XML wrappers do not sanitize them.

### turn_start

Synchronize the Agent's tool selection with current registrations at
`before_agent_start` and `turn_start`. This is not an initial-MCP-connection callback.

### Background jobs

The session that starts a background shell command or directly delegates a Subagent owns the job across Pi runs. Results are routed to the owner subject to delivery and branch checks. Interrupting the root run, pressing Esc on the idle main editor, calling RPC `abort` while idle, or confirming Stop all in `/jobs` pauses automatic root wake-ups while receipts continue to be recorded quietly; stop-all also stops managed jobs, whereas interruption never stops already dispatched jobs. Only fresh delivered user input re-arms automatic wake-ups. Explicit stops apply recursively to managed children. Detached processes live outside the job tree.

[Background job architecture](background-jobs-design.zh-CN.md) (in Chinese) covers [Subagent scheduling](background-jobs-design.zh-CN.md#6-子代理调度), [delivery and wake-ups](background-jobs-design.zh-CN.md#7-回执送达与唤醒), [stops and session lifecycle](background-jobs-design.zh-CN.md#8-停止与会话生命周期), and [branch reconciliation and compaction](background-jobs-design.zh-CN.md#9-分支对账与压缩).

### tool_call

The pi-base Markdown Agent execution guard checks authorization at the tool-call
entry, including MCP calls routed through wrappers. This is separate from the
Permission guard and is not a general official SDK `tools` guarantee.
The Permission guard then applies operation rules before execution:

```text
tool args
  -> target description or `shell` command analysis
  -> global/tool-specific rules
  -> allow / ask / deny
  -> optional root UI confirmation
```

Permission evaluation is skipped when YOLO is enabled.

### tool_result

All tool results eventually go through the same processing chain:

```text
tool result
  -> infer/fix isError
  -> detect upstream truncation
  -> apply the final 2000-line / 50 KiB limit
  -> save full text when necessary
```

The implementation is in [`src/tool-result.ts`](../src/tool-result.ts), [`src/tool-error-marker.ts`](../src/tool-error-marker.ts), and [`src/tool-output-core.ts`](../src/tool-output-core.ts).

## Runtime commands

| Command | Purpose | Details |
|---------|---------|---------|
| `/agent [name]` | Select or switch the Markdown Agent; `/agent default` restores the built-in default Agent | [Markdown Agents](agents.md) |
| `/mcp` | Manage Pi native MCP servers, inspect tools, reconnect, OAuth sign-in, and toggle exposure | [MCP tools](tools/mcp.md) |
| `/jobs` | View and stop background jobs or detached processes in the root TUI | [Jobs panel](background-jobs-design.zh-CN.md#112-jobs) |
| `/subagent [id-or-prefix]` | Without arguments, opens `/jobs`; with an ID or prefix, opens that Subagent session view directly | [Subagent session viewer](background-jobs-design.zh-CN.md#114-子代理会话视图) |
| `/yolo` | Toggle the current runtime's Permission bypass without writing back to configuration | [Configuration reference](configuration.md#yolo) |
| `/resume-all` | Pick a session across projects in the current Agent directory, or from the explicitly configured flat session directory | [`src/resume-all.ts`](../src/resume-all.ts) |

### Resuming a session across projects

`/resume-all` remembers the selected session ID, not just the path. [The switch adapter](../src/resume-session.ts) checks it when the picker closes and again when Pi opens the file after `session_before_switch`. If the file moved, was replaced by another session, or has no verifiable header in the first 1 MiB, the current session stays open. Reopen the picker to refresh the list.

In an SDK profile, the effective working directory at open time determines where future sessions are stored. This includes Pi's recovery choice for a missing directory. An imported session remains discoverable before its project's storage directory exists. Explicit flat storage stays flat.

## Shared tool structure

Static tools share the following execution layering:

```text
schema
  -> register function
  -> prepareArguments
  -> renderCall
  -> execute
  -> renderResult
  -> error marker
  -> global tool_result hook
```

Related shared modules:

- Schema: [`src/schemas/`](../src/schemas/)
- Prompt: [`prompts/`](../prompts/)
- Paths: [`src/path-utils.ts`](../src/path-utils.ts)
- Argument aliases: [`src/tool-arg-aliases.ts`](../src/tool-arg-aliases.ts)
- Runtime abort: [`src/runtime.ts`](../src/runtime.ts)
- Timeout: [`src/timeout.ts`](../src/timeout.ts)
- Text encoding: [`src/text-codec.ts`](../src/text-codec.ts)
- Line endings: [`src/line-endings.ts`](../src/line-endings.ts)

## Paths and file writes

Path-based tools support:

- Relative paths, based on `workdir` or the current session cwd.
- Absolute paths.
- A leading `@` in `path` or `workdir` is literal. Use `@team` directly, not `@@team`.
- `~/`, `$HOME/`, `${HOME}/`.
- When `path` is absent, exactly one of `file`, `filePath`, or `file_path` can supply it.

Permission checks preserve leading and trailing spaces in paths. For LSP tools, the guard checks both the `file://` URL and the decoded local path used for execution.

`edit` and `write` serialize read-modify-write operations in a process-local file change queue keyed by the resolved path. The queue is not a cross-process lock. Different hard-link names do not share a queue; use one path and make changes in sequence. Existing targets are decoded with the shared replacement decoder: invalid byte sequences become U+FFFD (�), while binary files and unsupported declared encodings are rejected. A declaration is written in ASCII bytes, so labels that would rewrite them (for example UTF-7) are unsupported and a BOM-less explicit UTF-16/32 byte order is a conflict. `edit` keeps the file's encoding (a change that would convert it is refused) and preserves its BOM and line endings; `write` keeps an existing BOM and encoding, while a declaration in `content` may convert a file without a BOM. Both write in place to the target path after validation. A symlink is followed and the resolved file's inode is kept, so hard links, owner/group, and ordinary file permissions follow normal in-place semantics. Validation failures do not write; a crash or full disk during the write can leave partial content. Use the `shell` tool to delete or move files.

`permission` is a lexical safeguard against accidental misuse, not a filesystem sandbox. When security isolation is required, containers, restricted accounts, or OS-level boundaries must be used.

## Dynamic tools

### Default file modification tools

All models use `edit` and `write` as the default file modification tools. Explicitly configured Agent tools are used as declared. Use the `shell` tool to delete or move files.

### MCP

Pi native MCP is the sole MCP implementation, configured via `~/.pi/agent/mcp.json` (global) or `<project>/.pi/mcp.json` (trusted project).

pi-base recommends explicit `direct` exposure, independent of `codemode` registration. Root and child sessions own independent
connections. SDK children supply the public `createMcpExtension()`, `createCodemodeExtension()`, and `createToolSearchExtension()` factories to the native resource loader as `builtin: true`, `replaceable: true` entries named `mcp`, `codemode`, and `tool-search`. The loader honors global and trusted-project `settings.json` extension enable/disable settings; pi-base does not force these tools active or override `defaultTools`. `codemode` has `defaultActive=false`; see the [native settings example](tools/mcp.md#native-discovery-settings).
Markdown Agent tool
selection is synchronized at `before_agent_start` / `turn_start`, with authorization
checked at execution entry. `tools: []` leaves the ordinary allowlist empty;
`task` is still injected only when its conditions are met.
See [Native MCP tools](tools/mcp.md) for names, configuration, and the call chain.

### Subagent

`task` requires a valid, non-empty `subagents` allowlist, remaining delegation depth, and an eligible model. `/agent` completions and the picker preview definitions without applying them until a switch succeeds. `task` reloads definitions when checking delegation. If the current Agent is missing or invalid, delegation fails without weakening the active tool restrictions. `/tree` restores the destination branch's Agent and recalculates the tool set. See [tool selection and authorization](background-jobs-design.zh-CN.md#4-工具选择与授权).

Child sessions resolve native tools from their own settings and registrations, not a copied parent active-tool list. The child Agent's explicit allowlist still applies; omitted `tools` preserves the current default policy.

Historical tool cards whose tool definition is no longer available use the SDK's default expandable renderer.

## Process-level and session-level state

| State | Scope |
|-------|-------|
| Configuration cache | In-process, per `(agentDir, globalSettingsPath, cwd)` |
| LSP manager | In-process client pool |
| `JobRegistry` | Startup reservations and active jobs by owner and root; ended jobs leave the registry. Read history from the session branch. |
| Detached processes | Live handles and original ownership survive reload in the same Pi process, not a restart |
| Job start/end records and compaction snapshots | Session entries |
| Agent state | session entry |
| YOLO | Runtime `(agentDir, globalSettingsPath, cwd)` configuration snapshot |

The process-level configuration cache, YOLO snapshots, and LSP client pool assume one independently active root session per Node.js process. A root session and its Subagent delegation tree are supported; multiple unrelated root sessions in one server/SDK process are not currently supported.

## Third-party boundaries

[`src/internal/pi-coding-agent-utils.ts`](../src/internal/pi-coding-agent-utils.ts) contains internal helpers derived from `pi-coding-agent`. Sources and licenses are in [`THIRD_PARTY_NOTICES`](../THIRD_PARTY_NOTICES).
