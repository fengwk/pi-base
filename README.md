<p align="center">
  🌐 <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

# pi-base

`pi-base` is a plugin package for [Pi](https://github.com/earendil-works/pi) that provides file read/write, code search, command execution, LSP, MCP, Agent, and Subagent capabilities. This toolset has been validated in real-world internet development production environments.

> **Less is More.** Pursue a simple, stable set of tools.

More and more people inject large numbers of rules and tools into agents, believing it makes them smarter. In practice, the opposite is true. Agents are already smart; over-constraining a smart person makes them lazy, and the same applies to agents. We should let agents understand what and why, provide only a few tools that help them discover how, instead of stacking how, how, how...

## Built-in tools

`pi-base` provides the following built-in tools.

| Tool | Purpose |
|------|------|
| `read` | Read text, directories, and supported images |
| `grep` | Search for content in files or directories |
| `find` | Find files and directories by glob |
| `shell` | Replaces `bash`; runs commands in the foreground, in the background, or detached |
| `edit` | Precisely replace existing text |
| `write` | Create new files or rewrite entire files |
| `lsp_goto_definition` | Look up symbol definitions |
| `lsp_workspace_symbols` | Search workspace symbols |
| `lsp_java_decompile` | Decompile external Java classes in the JDTLS workspace |
| `task` | Start, resume, or steer Subagents; direct delegations run in the background |
| `job_list` | List this session's active background jobs and visible detached processes; derived when `shell` or `task` is available |
| `job_cancel` | Request cancellation for active background jobs or visible detached processes; derived when `shell` or `task` is available |
| `job_wait` | Yield until any specified background job ends or new input resumes work; model-only, derived when `shell` or `task` is available |

All models default to `edit` and `write` for file changes. Use `shell` to delete or move files. An Agent's `tools` list is not a hard limit: matching `toolModels` rules can also grant ordinary tools outside the list. See the [Agent tool policy](docs/agents.md).

Run long commands as background jobs with `shell` (`background: true`), or delegate with a direct `task` call. The session can keep working, call `job_wait` when nothing else can progress, and receive job results automatically. Detached commands (`detach: true`) do not send completion results.

See the [tool documentation](docs/tools/README.md) for parameters and usage boundaries.

## Installation

Upgrading from `bash`? [Migrate configuration and Agent allowlists](docs/shell-migration.md) with the installation, not while the old version is running.

Requires [Pi](https://github.com/earendil-works/pi) `^1.2.0` (1.x, starting with 1.2.0). Development dependencies and compatibility tests target Pi `1.9.1`.

```bash
pi install git:github.com/fengwk/pi-base
```

Install into the current project:

```bash
pi install git:github.com/fengwk/pi-base -l
```

## Optional configuration

The configuration file supports two scopes: global and project.

| Scope | Path |
|--------|------|
| Global | `pi-base.json` in Pi's configuration directory, `~/.pi/agent/pi-base.json` by default |
| Current project | `<repo>/.pi/pi-base.json` |

Ready-to-copy global configuration and Agent examples are in [`examples`](examples/); see the [Configuration Reference](docs/configuration.md) for all fields, default values, and merge rules. Run `/reload` after modifying the configuration.

## Agents and extensions

- Define [Markdown Agents](docs/agents.md) in `~/.pi/agent/agents/**/*.md` and use them with `pi --agent <name>` or `/agent <name>`.
- Declare delegable Agents in an Agent's `subagents` to enable [`task`](docs/tools/task.md).
- Configure MCP servers in `~/.pi/agent/mcp.json` or `.pi/mcp.json` to use [native MCP tools](docs/tools/mcp.md) (named `mcp__server__tool`, managed via `/mcp` or `pi mcp`; see the [MCP Migration Guide](docs/mcp-migration.md)).
- Use `/mcp` to view MCP status and `/jobs` to view and stop background jobs and detached processes in the root TUI. `/subagent` without arguments opens the same panel; `/subagent <id-or-prefix>` opens that Subagent session directly.

## Notes

- [Context compression](examples/#context-compression) is disabled by default; it replaces some old tool results sent to the model with placeholder text, and should be enabled only when a long session with dense tool output has created clear context pressure.
- Desktop notifications are supported on Linux and WSL; notifications are not enabled on other platforms.
- When the system lacks `fd` or `rg`, it attempts to download them from their GitHub Releases; set `PI_OFFLINE=1` to disable the download.
- `permission` reduces the risk of accidental operations; it is not a security sandbox. For strong isolation, use containers, restricted accounts, or system-level sandboxes.

See [docs/](docs/) for architecture, development, configuration, and tool implementation documentation.

## License

This project is licensed under the [MIT License](LICENSE), except for third-party components that are separately attributed.

See [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) and [LICENSES](LICENSES/) for the sources, copyrights, and applicable licenses of third-party components.
