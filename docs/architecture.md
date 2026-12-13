<p align="center">
  🌐 <a href="architecture.md">English</a> · <a href="architecture.zh-CN.md">简体中文</a>
</p>

# Architecture

## Extension entry point

The package entry is [`index.ts`](../index.ts); the actual initialization is done by `piBaseExtension` in [`src/index-impl.ts`](../src/index-impl.ts).

```text
Pi
  -> index.ts
  -> piBaseExtension(pi, options)
     -> Load runtime configuration
     -> Register base tools
     -> Register Agent / job support / Goal / Notify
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
   - `jobs`
   - `edit`
   - `write`
   - three LSP tools
5. Register the Markdown Agents and the `--agent` flag.
6. Register background-job support (`src/jobs/index.ts`), then LSP shutdown.
7. Register Goal, Notify, and Subagent (MCP tools are provided natively by Pi via `~/.pi/agent/mcp.json`).
8. Register the Permission guard, `/yolo`, `/resume-all`, `/jobs`, and `/subagent`.
9. Register context compression, provider request, and the unified `tool_result` hooks.

Registration order is constrained by the following dependencies: Goal's settled handler is registered before Notify; Permission reuses Notify's permission callback; Subagent is registered after the Agent catalog can provide allowlists.

## Modules

| Module | Responsibility |
|--------|----------------|
| [`src/index-impl.ts`](../src/index-impl.ts) | Extension wiring, tool registration, and lifecycle orchestration |
| [`src/config.ts`](../src/config.ts) | Configuration parsing, validation, path normalization, and merging |
| [`src/runtime-settings.ts`](../src/runtime-settings.ts) | Per-cwd cached runtime configuration and YOLO state |
| [`src/agent-support.ts`](../src/agent-support.ts) | Markdown Agent loading, switching, and tool and skill allowlists |
| [`src/subagent/`](../src/subagent/) | `task`, session creation/resumption, concurrency, permission relay, and UI |
| [`src/jobs/`](../src/jobs/) | IDs and the active job registry (`ids`, `registry`), transcript records (`records`), start/stop control (`control`), receipt delivery (`delivery`), lifecycle and reminders (`lifecycle`, `reminders`), shell execution and process cleanup (`shell-jobs`, `guardian`), and the `jobs` tool (`jobs-tool`) |
| [`src/jobs/ui/`](../src/jobs/ui/) | Job tree widget, `/jobs` panel, command panel, and job message renderers; see [design §11](background-jobs-design.zh-CN.md#11-界面) |
| [`src/goal/`](../src/goal/) | Persistent Goals, budget, auto-resume, and control tools |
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
- Restore the current Agent, Goal, and runtime state.
- Pi native MCP establishes per-session server connections in the background.
- Restore the Agent policy without warning merely for not-yet-ready MCP tools.
- Register the Subagent permission host, diagnostics host, and live tree widget on the UI root session.

Subagent sessions carry their own depth, root session id, and Agent state, and do not duplicate root UI resources.

### session_shutdown

- The session disables automatic wake and stops managed jobs before the root closes shared LSP clients. A late result cannot restart the outgoing session during LSP shutdown.
- Native MCP per-session connections terminate upon session disposal.
- Clean up notifications, permission hosts, widgets, and the diagnostics host.
- Reload and terminal shutdown use different cleanup paths; reload does not release resources that continue to be reused after the reload.

### before_agent_start

pi-base owns the default conversation prompt and uses Pi's structured renderer. The Agent module updates `event.systemPromptOptions` in place instead of returning an opaque `systemPrompt`:

- The preamble comes from the active Agent's Markdown body, then the configured prompt (`--system-prompt` or `SYSTEM.md`), then [`prompts/system.md`](../prompts/system.md). This skips Pi's default identity, tool summaries, generic rules, and documentation links.
- `<tools>` contains usage guidance, not the tool declarations. Before each model request, pi-base refreshes its `<tools>`, `<rules>`, and `<subagents>` sections from the final tool declarations and contributed guidelines. Explicit sections and forced prompts from other extensions are left intact.
- `<subagents>` contains delegation instructions and `<available_subagents>` when `task` is available under the Agent and depth policies.
- pi-base replaces Pi's global context file with the [configured global instructions](configuration.md#globalagentsfile). Pi still discovers project context files and renders the combined context, appended instructions, and filtered skills. `<cwd>` contains the normalized, XML-escaped path.

Extensions can still contribute other sections before or after this hook. An explicit `forceSystemPrompt` continues to override the rendered text.

`contextFiles` remain raw shared inputs so later extensions can inspect and modify them. Pi renders the file paths and contents verbatim; the XML wrappers do not sanitize them.

### turn_start

Synchronize the Agent's tool selection with current registrations at
`before_agent_start` and `turn_start`. This is not an initial-MCP-connection callback.

### Background jobs

- Each session attaches to job delivery on `session_start`. Receipts are checked against the current branch's start records before delivery.
- `turn_end` appends queued receipts to the turn and may request another turn. `agent_before_settle` can hold a `print` or `json` run, including Subagent sessions in `print` mode, while it owns unfinished jobs. In TUI and RPC, after a normal run, pending and later receipts can wake the idle root.
- [Interrupting the active root run](tools/jobs.md#user-controls) pauses root wake-ups at `agent_settled`, not dispatched jobs. Queued and later receipts still reach the branch once. Idle Esc and idle RPC `abort` leave this state unchanged. Manual compaction's preliminary abort does not set the pause.
- `message_end` for a `user` message restores future wake-ups. This includes Pi's `sendUserMessage()` and queued steers or follow-ups once delivered. Opening `/jobs`, intercepted input and custom triggers do not. Setting a Goal, editing an active objective or resuming a Goal also restores wake-ups on success. A plain message does not resume a paused Goal; use `/goal resume`.
- Each binding has its own outbox. A draft is not delivery: confirm the entry on the branch. After manual compaction or navigation, recheck the binding and branch at idle. Pending wake-ups count as work for Goal and Notify.
- The first confirmed end reason wins. Stop children before parents. On switch, fork or reload, await managed cleanup and record failures in the old session without waking it. Only actual Pi exit can hand off termination without confirming it. `/tree` stops work missing a start record on the new path.
- Direct model cancellation records `details.endedJobIds`. Pi does not persist nested tool results separately, so nested cancellation appends a model-invisible `pi-base-job-end` custom entry (`reason: "model"`, owned ended IDs and outcomes) before returning. Neither path sends an extra receipt.
- On session start and `/tree`, lost-job detection finds unfinished managed jobs no longer tracked by the runtime. The next `before_agent_start` adds a reminder if they are still missing. Compaction can save a snapshot of jobs and visible detached processes; context reconstruction can insert its reminder after the compaction summary.

See the [background jobs design record](background-jobs-design.zh-CN.md) (in Chinese).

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
| `/goal ...` | Create, view, pause, resume, or end a long-term Goal | [Goal tools](tools/goal-tools.md) |
| `/mcp` | Manage Pi native MCP servers, inspect tools, reconnect, OAuth sign-in, and toggle exposure | [MCP tools](tools/mcp.md) |
| `/jobs` | View and stop background jobs or detached processes in the root TUI | [Design §11.2](background-jobs-design.zh-CN.md#112-jobs) |
| `/subagent [id-or-prefix]` | Without arguments, opens `/jobs`; with an ID or prefix, opens that Subagent session view directly | [Design §11.2](background-jobs-design.zh-CN.md#112-jobs) |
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
- One optional leading `@` in `path` or `workdir`. To name a directory that literally starts with `@`, use `./@team` or `@@team`.
- `~/`, `$HOME/`, `${HOME}/`.
- Compatible alias mapping from `filePath` to `path`.

`edit` and `write` use a file change queue to serialize the read-modify-write process for the same target. Existing targets are decoded with the shared replacement decoder: invalid byte sequences become U+FFFD (�), while binary files and unsupported declared encodings are rejected. A declaration is written in ASCII bytes, so labels that would rewrite them (for example UTF-7) are unsupported and a BOM-less explicit UTF-16/32 byte order is a conflict. `edit` keeps the file's encoding (a change that would convert it is refused) and preserves its BOM and line endings; `write` keeps an existing BOM and encoding, while a declaration in `content` may convert a file without a BOM. Both write in place to the target path after validation. A symlink is followed and the resolved file's inode is kept, so hard links, owner/group, and ordinary file permissions follow normal in-place semantics. Validation failures do not write; a crash or full disk during the write can leave partial content. Use the `shell` tool to delete or move files.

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
checked at execution entry. `tools: []` leaves the ordinary allowlist empty; existing
`task` and Goal runtime injection hooks retain their own conditions.
See [Native MCP tools](tools/mcp.md) for names, configuration, and the call chain.

### Subagent

`task` is injected only when the current Agent declares a non-empty `subagents` and the depth has not reached the limit. Direct `task` calls start or resume Subagents as background jobs; nested tool calls (such as through code mode) wait for the result. The final tool set automatically includes `jobs` when it includes `shell` or `task`.

Child sessions resolve native tools from their own settings and registrations, not a copied parent active-tool list. The child Agent's explicit allowlist still applies; omitted `tools` preserves the current default policy.

Historical tool cards whose tool definition is no longer available use the SDK's default expandable renderer.

### Goal

The root session can obtain `create_goal`; once a Goal is active, `get_goal` and `update_goal` are injected according to the Agent tool policy. Goal tools are not injected into Subagents.

Pi 1.2.0 runs both user prompts and idle custom `triggerTurn` starts through `before_agent_start`. Agent system-prompt setup applies to both. Goal guidance is not added again when the starting message is pi-base's own valid control message for the current goal; user and unrelated custom starts still receive it.

## Process-level and session-level state

| State | Scope |
|-------|-------|
| Configuration cache | In-process, per cwd |
| LSP manager | In-process client pool |
| `JobRegistry` | Startup reservations and active jobs by owner and root; ended jobs leave the registry. Read history from the session branch. |
| Detached processes | Live handles and original ownership survive reload in the same Pi process, not a restart |
| Job start/end records and compaction snapshots | Session entries |
| Agent state | session entry |
| Goal state | root session entry |
| YOLO | Runtime cwd configuration snapshot |

The process-level configuration cache, YOLO snapshots, and LSP client pool assume one independently active root session per Node.js process. A root session and its Subagent delegation tree are supported; multiple unrelated root sessions in one server/SDK process are not currently supported.

## Third-party boundaries

[`src/internal/pi-coding-agent-utils.ts`](../src/internal/pi-coding-agent-utils.ts) contains internal helpers derived from `pi-coding-agent`. Sources and licenses are in [`THIRD_PARTY_NOTICES`](../THIRD_PARTY_NOTICES).
