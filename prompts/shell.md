Run build, test, git, package-manager, move/copy, and external CLI commands.

Shell: ${shell}

Usage:
- Use `shell` for commands, not as the default way to read, search, or edit repository files.
- `workdir` defaults to the agent's current working directory. If `workdir` is provided, the command runs from that directory. Prefer `workdir` over embedding `cd ... &&` inside `command` when you need a different directory.
- Commands run in a shell environment intended to be close to the user's terminal.
- Long-running commands (e.g. builds, tests, large migrations, `mvn`, `gradle`, `docker build`) must explicitly pass a larger `timeout_seconds` if they may exceed the default.
- Before a command creates repository files or directories, confirm the target parent location with the file tools.
- Quote file paths that contain spaces.
- When commands are independent, prefer separate parallel tool calls. When one shell step depends on a previous step, chain them with `&&`; use `;` only when failure of earlier steps does not matter.
- Use a temporary directory outside the repository for downloads, generated artifacts, temporary clones, and other non-target side effects unless the user explicitly wants files created in the project.

Examples:
- `shell({ command: "npm test", workdir: "packages/web" })`
- `shell({ command: "mvn -q test", workdir: "services/java", timeout_seconds: 120 })`
- `shell({ command: "git status --short" })`
- `shell({ command: "mkdir -p build && cp \"source file.txt\" build/", workdir: "packages/app" })`
- `shell({ command: "mv src/old.ts src/archive/old.ts", workdir: "services/api" })`
- `shell({ command: "cp \"source file.txt\" \"target file.txt\"", workdir: "/tmp/anydir" })`
