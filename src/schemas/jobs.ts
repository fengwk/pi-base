import { Type } from "typebox";

export const JOB_LIST_TOOL_NAME = "job_list";
export const JOB_CANCEL_TOOL_NAME = "job_cancel";
export const JOB_WAIT_TOOL_NAME = "job_wait";

export const JOB_TOOL_NAMES = [
  JOB_LIST_TOOL_NAME,
  JOB_CANCEL_TOOL_NAME,
  JOB_WAIT_TOOL_NAME,
] as const;

export type JobToolName = (typeof JOB_TOOL_NAMES)[number];

export const jobListSchema = Type.Object({}, { additionalProperties: false });

export const jobCancelSchema = Type.Object(
  {
    ids: Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      description: "One or more full job IDs (jb_…), or full running subagent session IDs (se_…), to cancel.",
    }),
  },
  { additionalProperties: false },
);

export const jobWaitSchema = Type.Object(
  {
    ids: Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      description: "One or more full job IDs (jb_…) for your own background shell or subagent jobs.",
    }),
  },
  { additionalProperties: false },
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strict raw argument validation for `job_list`.
 * Reused in `prepareArguments` (before pi-schema coercion) and in direct `execute()` calls.
 */
export function validateJobListArgs(args: unknown): Record<string, never> {
  if (!isPlainObject(args)) {
    throw new Error(`${JOB_LIST_TOOL_NAME} takes no arguments; pass an empty object {}.`);
  }
  const extraKeys = Object.keys(args);
  if (extraKeys.length > 0) {
    throw new Error(`${JOB_LIST_TOOL_NAME} does not accept arguments: ${extraKeys.join(", ")}.`);
  }
  return {};
}

/**
 * Strict raw argument validation for `job_cancel` and `job_wait`.
 * Rejects scalar/null/number coercion, extra keys, empty arrays, and blank or
 * leading/trailing-whitespace strings without mutating the original arguments object.
 * Deduplicates valid IDs while preserving first-seen order.
 */
export function validateJobIdsArgs(
  toolName: typeof JOB_CANCEL_TOOL_NAME | typeof JOB_WAIT_TOOL_NAME,
  args: unknown,
): { ids: string[] } {
  if (!isPlainObject(args)) {
    throw new Error(`${toolName} arguments must be an object with a non-empty "ids" array.`);
  }
  const extraKeys = Object.keys(args).filter((key) => key !== "ids");
  if (extraKeys.length > 0) {
    throw new Error(`${toolName} does not accept unexpected parameter(s): ${extraKeys.join(", ")}. Only "ids" is allowed.`);
  }
  if (!Array.isArray(args.ids)) {
    throw new Error(`${toolName} requires "ids" to be a non-empty array of strings.`);
  }
  if (args.ids.length === 0) {
    throw new Error(`${toolName} requires at least one ID in "ids".`);
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < args.ids.length; i++) {
    const item = args.ids[i];
    if (typeof item !== "string" || item.length === 0 || item !== item.trim()) {
      throw new Error(`${toolName} ids[${i}] must be a non-empty string without leading or trailing whitespace.`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  return { ids: deduped };
}
