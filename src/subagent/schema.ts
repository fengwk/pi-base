import { Type } from "typebox";

/**
 * `task` delegation tool schema.
 *
 * `subagent_type` is required for a new subagent, and optional when `session_id` is given
 * to keep the existing session's current type.
 */
export const taskSchema = Type.Object({
  subagent_type: Type.Optional(Type.String({
    description: "A type from <available_subagents>. Required for a new subagent; with session_id, omit it to keep the current type.",
  })),
  prompt: Type.String({
    description: "Instructions for a new subagent, or the new prompt for the subagent given by session_id.",
  }),
  max_turns: Type.Optional(Type.Integer({
    minimum: 1,
    description: "Turn budget for this work; omit to use the configured default. When it is reached, the subagent wraps up and reports its progress. A steer restarts the count.",
  })),
  session_id: Type.Optional(Type.String({
    description: "Session ID (se_…) of an existing subagent, from the reply that dispatched it or from its <subagent_result>.",
  })),
});
