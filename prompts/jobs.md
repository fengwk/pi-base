List or cancel your jobs (jb_ IDs): shell commands run with `background: true` or `detach: true`, and subagent work started with `task`. Detached processes started by your subagents are included.

- Use `list` to see what is still running. Results arrive on their own, so do not call it repeatedly to wait.
- `cancel` stops the given jobs at once, and cancelled jobs send no result. Cancelling a subagent's job also stops the background jobs that subagent started, but not its detached processes. The subagent keeps its session, so you can resume it with `task`.
- To see a shell job's output so far, read the output file shown in its reply or in `list`.
