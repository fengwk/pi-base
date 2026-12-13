Delegate one task to a subagent in its own session.

- A new session requires a `subagent_type` from `<available_subagents>` and a self-contained `prompt`.
- Give new or resumed work a short, one-line `title` for job lists and receipts. It is optional; the first line of `prompt` is the fallback. Steering does not rename a running job.
- Direct calls dispatch in the background. The report arrives automatically in <subagent_result> after the subagent and its background jobs finish. Calls nested inside another tool return the result synchronously instead.
- `session_id` takes a full session ID (se_…), not a job ID (jb_…). Omit `subagent_type` to keep the role or specify another allowed role to switch while retaining context.
- Only the delegating agent can steer its running job, by direct call. Switching roles during a steer requires permission for both roles. A delivered steer keeps the job ID; the original task and delivered steers share one report. A stopping job cannot accept steers. Resuming an ended session starts a new job with its earlier context.
- Results go to the caller. They include the task, delivered steers and report or failure details. `completed` means the run finished; the report may still describe partial or blocked work.
- `jobs` lists or cancels jobs by job ID.
