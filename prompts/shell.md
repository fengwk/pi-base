Run build, test, git, package-manager, move/copy, and external CLI commands.

Shell: ${shell}

Usage:
- Use `shell` for commands, not as the default way to read, search, or edit repository files.
- `workdir` defaults to the agent's current working directory. If `workdir` is provided, the command runs from that directory. Prefer `workdir` over embedding `cd ... &&` inside `command` when you need a different directory.
- Commands run in a shell environment intended to be close to the user's terminal.
- By default, the call waits for the command to exit and returns its output.
- `timeout_seconds` is the longest a command may run: 120 seconds by default, or 1800 with `background: true`. At the limit, the harness requests termination of the command and its process tree. Pass a larger value for commands that may run longer, such as builds, tests, migrations, `mvn`, `gradle`, or `docker build`.
- Set `background: true` for a command that may take minutes. The call returns at once with a job ID, and the result arrives later in a <shell_result> message, even after you end your turn. Meanwhile, continue with work that does not depend on it, or end your turn; do not poll, sleep, or rerun it.
- Set `detach: true` for a server or watcher that should keep running. The call returns within about a second with a job ID, PID, and output file. The process has no time limit, sends no result, and keeps running after this session ends; cancel it with `jobs` when you no longer need it.
- Before a command creates repository files or directories, confirm the target parent location with the file tools.
- Quote file paths that contain spaces.
- When commands are independent, prefer separate parallel tool calls. When one shell step depends on a previous step, chain them with `&&`; use `;` only when failure of earlier steps does not matter.
- Use a temporary directory outside the repository for downloads, generated artifacts, temporary clones, and other non-target side effects unless the user explicitly wants files created in the project.

Examples:
- `shell({ command: "npm test", workdir: "packages/web" })`
- `shell({ command: "mvn -q verify", workdir: "services/java", timeout_seconds: 900 })`
- `shell({ command: "npm run e2e", workdir: "packages/web", background: true })`
- `shell({ command: "npm run dev", workdir: "packages/web", detach: true })`
- `shell({ command: "git status --short" })`
- `shell({ command: "mkdir -p build && cp \"source file.txt\" build/", workdir: "packages/app" })`
- `shell({ command: "mv src/old.ts src/archive/old.ts", workdir: "services/api" })`
- `shell({ command: "cp \"source file.txt\" \"target file.txt\"", workdir: "/tmp/anydir" })`
