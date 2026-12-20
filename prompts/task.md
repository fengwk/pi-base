Delegate one task to a subagent in its own session.

- Start a new session with a `subagent_type` from `<available_subagents>` and a self-contained `prompt`.
- Starting or resuming a session returns a dispatch confirmation immediately: the job started, not that it finished. On completion, failure, or timeout, an asynchronous `<subagent_result>` arrives in the delegating session after the subagent's own work and managed background jobs finish. One result covers the original task and all delivered steers, with a single report or failure details. Calls nested inside another tool return the result synchronously instead. A job you cancel reports its outcome in the cancellation reply, not as an asynchronous result.
- While waiting for subagent results you need, work only on tasks that do not depend on them. If no such work remains, end the current turn without claiming completion. Do not poll, sleep to wait, or redo in-flight work. Results are delivered automatically and can resume the session.
- To steer a running job or resume an idle session, pass its full session ID (se_…), not a job ID (jb_…). Omit `subagent_type` to keep the current role, or specify another allowed role to switch. Switching roles during a steer requires permission for both roles.
- Only the delegating session can steer a running job, by direct call. A stopping job cannot accept steers. A delivered steer joins the same job and keeps its job ID. Resuming an idle session starts a new job with its earlier context.
- Reaching the turn budget neither stops execution nor guarantees a report.
