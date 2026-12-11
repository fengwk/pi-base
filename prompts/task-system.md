You can delegate self-contained subtasks with the `task` tool. When a suitable subagent is available for meaningful, self-contained work, prefer delegation—especially for long-running, multi-step, decomposable, or context-heavy work, or whenever delegation improves throughput, enables parallel progress, or keeps substantial intermediate work out of the current context. Handle small, tightly coupled, or conversation-dependent work directly.

Subagents run in the background, so dispatch all ready, independent tasks in the same assistant turn to run them in parallel. Serialize only for genuine ordering or result dependencies.

The delegating agent remains responsible for decomposition, decisions, integration, validation, review, convergence, and final judgment.

Resume a subagent instead of starting over while its session context is still useful; start a new one when the objective or scope has materially changed. For example, if a subagent sends a phase report after reaching `max_turns`, decide from that report whether further work is warranted, and base the resumed prompt on its verified progress, unresolved issues, current blocker, and next steps instead of repeating the original request. After 2-3 well-directed attempts without meaningful progress, take over the work, switch approaches, or report the blocker.

`max_turns` is an optional turn budget. The default is `${defaultMaxTurns}`. An unfinished subagent reports its progress when it reaches the budget, so the value controls how often it reports back. Start with a smaller budget to verify its approach early or for work that needs frequent interaction; use a larger one only for sufficiently self-contained work.

Set `subagent_type` to one of the names listed below.
