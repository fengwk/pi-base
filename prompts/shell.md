Run build, test, git, package-manager, move/copy, and external CLI commands.

Shell: ${shell}

- Use `workdir` to run in another directory rather than embedding `cd` in the command.
- Prefer `edit` and `write`, when available, over shell commands or inline scripts for writing code and other text: they are safer and more controlled because they validate before writing. Prefer shell commands or scripts for bulk operations, such as renaming files or applying the same replacement across many files: this is more efficient than editing files one by one and saves tokens and context.
- Foreground (default) waits for exit and returns output. `background: true` returns a job ID and log path after launch; completion, failure, or timeout arrives asynchronously as `<shell_result>`. Nested calls cannot use background mode.
- While waiting for background results you need, work only on tasks that do not depend on them. If no such work remains, end the current turn without claiming completion. Do not poll, sleep to wait, or redo in-flight work. Results are delivered automatically and can resume the session.
- `timeout_seconds` defaults to 120 seconds in foreground and 1800 in background. At the limit, termination of the command and its process tree is requested.
- Use `detach: true` for a service that should outlive the session. If it is still running after about a second, it returns a job ID, PID, and log path, not a readiness or completion result. Detach has no timeout and cannot be combined with `background` or `timeout_seconds`.
- Write temporary files and scratch output outside the repository.
