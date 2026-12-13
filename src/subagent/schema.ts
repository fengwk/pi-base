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
  title: Type.Optional(Type.String({
    description: "Short job label, not instructions. Long titles are accepted and shortened for display. Defaults to the first prompt line on dispatch or resume. Ignored when steering.",
  })),
  max_turns: Type.Optional(Type.Integer({
    minimum: 1,
    description: "Soft turn budget for requesting a phase report; omit to use the configured default. A delivered steer restarts the count.",
  })),
  session_id: Type.Optional(Type.String({
    description: "Session ID (se_…) of an existing subagent, from the reply that dispatched it or from its <subagent_result>.",
  })),
});
