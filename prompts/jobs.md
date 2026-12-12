List or cancel your jobs (jb_ IDs): shell commands run with `background: true` or `detach: true`, and subagent work started with `task`. Detached processes started by your subagents are included.

- Use `list` to see what is still running. Results arrive on their own, so do not call it repeatedly to wait.
- `cancel` requests a stop for all selected jobs at once. Its reply tells you which jobs it stopped and whether cleanup failed. Jobs stopped by this call send no separate result. If a job finished or timed out first, its own result still arrives. Stopping a subagent also stops its background jobs, but not its detached processes. You can resume its session with `task`.
- To see a shell job's output so far, read the output file shown in its reply or in `list`.
