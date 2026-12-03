/** Name of the LLM-callable delegation tool. Kept as `task` for Claude Code / OpenCode parity. */
export const TASK_TOOL_NAME = "task";

/** Marks tools registered by an in-process pi-base module instance. */
export const PI_BASE_MODULE_INSTANCE_MARKER = Symbol.for("pi-base.module-instance");
