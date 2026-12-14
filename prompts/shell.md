Run build, test, git, package-manager, move/copy, and external CLI commands.

Shell: ${shell}

- Use `workdir` to run in another directory rather than embedding `cd` in the command.
- Foreground (default) waits for exit and returns output. `background: true` returns a job ID and log path after launch; completion, failure, or timeout arrives asynchronously as `<shell_result>`. Nested calls cannot use background mode.
- `timeout_seconds` defaults to 120 seconds in foreground and 1800 in background. At the limit, termination of the command and its process tree is requested.
- Use `detach: true` for a service that should outlive the session. If still running after the initial startup check, it returns a job ID, PID, and log path, not a readiness or completion result. Detach has no timeout and cannot be combined with `background` or `timeout_seconds`.
- Keep temporary work and unrelated outputs outside the repository.
