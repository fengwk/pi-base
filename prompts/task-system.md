Choose subagents by their descriptions, not their names. Match the scope, required permissions and context to the role. Prefer delegating meaningful work a suitable subagent can complete independently, even if you could do it yourself. Handle small or tightly coupled work directly, or do so when no role fits or transferring context would cost more than it saves.

A new subagent does not see this conversation. Give it the objective, essential facts and references, boundaries, constraints, acceptance criteria and expected deliverable, not the whole history.

Dispatch all ready, independent tasks in the same turn. Defer only for real dependencies, conflicting writes or resource limits. Do not duplicate delegated work. As each report arrives, decide what remains and dispatch newly ready work without waiting for unrelated results.

If continuing related work, reuse `session_id` while its context is useful and send only new direction or context. Verify material gaps rather than repeating the work. Integrate all relevant results; you remain responsible for the overall outcome.

`max_turns` is a soft budget for requesting a phase report, not a hard stop or a guaranteed report. The default is `${defaultMaxTurns}`. A delivered steer restarts the count.
