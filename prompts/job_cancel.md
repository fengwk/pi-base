Request cancellation for one or more active background jobs or visible detached processes.

- Pass `ids` with one or more full job IDs (`jb_…`), or full session IDs (`se_…`) for your currently running direct subagent jobs.
- Requests a stop for all selected targets at once and reports per-target outcomes and any unconfirmed cleanup.
- Jobs stopped by this call send no separate result. If a job finished, failed, or timed out first, its own result still arrives separately.
- Stopping a subagent also stops its background jobs, but not its detached processes.
