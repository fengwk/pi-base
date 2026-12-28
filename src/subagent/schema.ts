import { Type } from "typebox";

/**
 * `task` delegation tool schema.
 *
 * `subagent_type` selects a role for a new session. An existing session keeps its role by default.
 */
export const taskSchema = Type.Object({
  subagent_type: Type.Optional(Type.String({
    description: "A name from <available_subagents>. Required for a new session; with session_id, omit it to keep the current role.",
  })),
  prompt: Type.String({
    description: "Self-contained instructions for a new session, or new input for the session identified by session_id.",
  }),
  title: Type.Optional(Type.String({
    description: "Short, clear one-line title for the task. Provide one on dispatch or resume; when steering, update it if the task changes, or omit to keep the current title.",
  })),
  max_turns: Type.Optional(Type.Integer({
    minimum: 1,
    description: "Soft turn budget for requesting a phase report; omit to use the configured default on dispatch or resume, or to keep the current budget when steering. A delivered steer restarts the count.",
  })),
  session_id: Type.Optional(Type.String({
    description: "Full subagent session ID (se_…) from the dispatch confirmation or <subagent_result>. Steers a running job or resumes an idle session.",
  })),
});
