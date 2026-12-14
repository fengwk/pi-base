Delegate one task to a subagent in its own session.

- Start a new subagent session with a `subagent_type` from `<available_subagents>` and a self-contained `prompt`. Give each new job a short `title` when useful.
- Direct calls start a background job or steer a running job. A dispatch confirmation means the job started, not that it finished. On completion, failure, or timeout, expect an asynchronous <subagent_result> in the delegating session. If the cancellation tool stops the job, it reports the outcome directly instead. Calls nested inside another tool return the result synchronously.
- To steer or resume, pass a full session ID (se_…), not a job ID (jb_…). Omit `subagent_type` to keep the current role, or specify another allowed role to switch.
- Only the delegating session can steer a running job, by direct call. Switching roles during a steer requires permission for both roles. A delivered steer keeps the job ID. A stopping job cannot accept steers. Resuming an idle session starts a new job with its earlier context.
- Reaching the turn budget neither stops execution nor guarantees a report.
- A subagent normally reports after its own work and managed background jobs finish. The result includes the original task, delivered steers and one report or failure details. `completed` means the job ended normally; the report may still describe partial or blocked work.
