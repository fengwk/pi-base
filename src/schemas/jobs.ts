import { Type } from "typebox";

export const jobsSchema = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("cancel")], { description: '"list" or "cancel".' }),
  ids: Type.Optional(Type.Array(Type.String(), { description: 'Job IDs (jb_…) to cancel. Required for cancel.' })),
}, { additionalProperties: false });
