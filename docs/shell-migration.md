<p align="center">
  🌐 <a href="shell-migration.md">English</a> · <a href="shell-migration.zh-CN.md">简体中文</a>
</p>

# Migrating from `bash` to `shell`

**Upgrade pi-base and its configuration together.** Finish active work and close sessions using the old version before renaming keys. Otherwise the old version can lose its command permission rules. Back up both [configuration scopes](configuration.md#configuration-files) and your Markdown Agents; restore them together if rolling back.

## Checklist

Update global and project `pi-base.json` before starting the new version. The old tool name is not an alias. Keep existing values and rule order; if both names occur, review conflicts rather than overwriting rules.

| Before | After |
|---|---|
| `permission.bash` | `permission.shell` for foreground, background and detached commands |
| `toolModels.bash` | `toolModels.shell` |
| `render.collapsedToolResultLines.bash` | `render.collapsedToolResultLines.shell` |
| `render.collapsedToolResultMaxChars.bash` | `render.collapsedToolResultMaxChars.shell` |
| `contextCompression.tools` containing `"bash"` | Replace that item with `"shell"` |
| Agent frontmatter `tools: [read, bash]` | `tools: [read, shell]` |

Update tool calls, prompts and host tool filters too. Do **not** rename the Bash executable, command patterns or startup files. Review matching `toolModels` rules even for Agents with explicit allowlists: a match can grant an ordinary tool not listed there.

## Check access after upgrading

- `job_list` and `job_cancel` follow the final availability of `shell` or `task` independently. Listing them alone grants nothing, and legacy `"jobs"` in Agent `tools:` warns and is ignored. If you previously passed `--exclude-tools jobs` on the host CLI, update it manually to `--exclude-tools job_list,job_cancel`.
- `permission.jobs` is rejected (no silent fallback to `allow`). Copy the rule to `permission.job_list` and `permission.job_cancel`, and replace `"jobs"` in `contextCompression.tools` and `render.collapsedToolResult*`.
- `toolModels.jobs`, `toolModels.job_list`, and `toolModels.job_cancel` are rejected, even as `[]`. Move model restrictions to `toolModels.shell` and/or `toolModels.task` as appropriate. To restrict calls without hiding the tools, use `permission.job_list` and `permission.job_cancel` instead.
- Restart Pi and check the active Agent and model. Try a harmless command such as `pwd` and verify that your expected permission decision still applies. Use `/reload` after further configuration edits.

Leave session files intact. Historical `bash` calls still render and retain error handling; compression uses the `shell` policy for them. Resuming or navigating with `/tree` does not make `bash` callable again.

On resume, for an Agent without a tool allowlist, pi-base keeps the host-activated `shell` if the branch still has `bash` selected and has not recorded the newer tool. If the previous migration bug already recorded the removal of `bash`, reopen once with `pi --session <session-id> --tools +shell` to restore the command tool.

See [shell modes](tools/shell.md), [job management](tools/jobs.md) and [delegation](tools/task.md).
