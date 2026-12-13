<p align="center">
  🌐 <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

# pi-base Documentation

This directory contains pi-base configuration, architecture, tool implementation, and development documentation. For installation and feature entry points, see the [README](../README.md) at the repository root.

## Documentation index

- [Migrating from `bash` to `shell`](shell-migration.md)
- [Architecture](architecture.md)
  - Extension startup order
  - Lifecycle events
  - Shared tool execution chain
  - Relationships between Agent, native MCP, LSP, Goal, and Subagent
- [Background job architecture](background-jobs-design.zh-CN.md) (in Chinese)
  - Shell process management, Subagent scheduling, and the job tree
  - Receipt delivery, wake-ups, recursive stops, and branch reconciliation
- [Markdown Agents](agents.md)
  - Agent file format
  - Tool, skill, and subagent allowlists
  - Startup priority and switching
- [Developer guide](development.md)
  - Local development
  - Repository structure
  - Adding or modifying tools
  - Testing and release checks
- [Configuration reference](configuration.md)
  - Configuration paths
  - Merge rules
  - All top-level configuration options
- [MCP Migration Guide](mcp-migration.md)
  - Migration from pi-base custom MCP to Pi native MCP
  - `migrate-mcp.mjs` script usage and configuration mapping
- [Configuration examples](../examples/README.md)
  - `pi-base.json`
  - Markdown Agent
- [Tool implementation index](tools/README.md)
  - Basic file tools
  - LSP tools
  - Shell, background jobs, Subagent, Goal, and native MCP tools

## Maintenance principles

- Check behavior against schemas, configuration validation, and tests. [Architecture](architecture.md) covers shared mechanisms. [Background job architecture](background-jobs-design.zh-CN.md) defines how the job components work together.
- The [Tool implementation index](tools/README.md) is the only complete inventory of tool documentation; each tool page only describes behavior specific to that tool.
- When changing public parameters, defaults, error semantics, or lifecycle, update the corresponding documentation accordingly.
