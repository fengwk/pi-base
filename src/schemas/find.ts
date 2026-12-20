import { Type } from "typebox";

/**
 * `find` schema for pi-base.
 *
 * Upstream `pi-coding-agent` declares `path` as optional, with an implicit
 * default of `"."` resolved against `ctx.cwd`. That default is a hidden
 * search-scope decision the model never made explicitly, and it is a
 * frequent source of agent hallucinations: a call like
 * `find({ pattern: "*.ts" })` quietly searches the session cwd, not the
 * directory the model is "thinking about".
 *
 * pi-base overrides this: `path` is required. The model must state the
 * directory it wants to search. Use `"."` if the intent really is the
 * current working directory. There is no implicit fallback.
 */
export const findSchema = Type.Object({
  pattern: Type.String({
    description: "Nonblank file or directory glob. '*.ts' matches names at any depth. Relative path globs start at path: 'src/*.ts' matches direct entries in the search root's src, while '**/src/*.ts' includes nested src directories. A leading './' is ignored and does not limit depth.",
  }),
  path: Type.String({
    description: "Directory to search in. Required. Use '.' for the current working directory. There is no implicit default — the model must always state the search root.",
  }),
  workdir: Type.Optional(Type.String({
    description: "Working directory for resolving relative paths. Defaults to the agent's current working directory. If provided, relative paths resolve from that directory.",
  })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of results to return. Defaults to 1000. Values below 1 are clamped to 1 and positive decimals are rounded down." })),
  timeout_seconds: Type.Optional(Type.Union([Type.Number(), Type.String()], { description: "Positive timeout in seconds. No timeout is applied by default." })),
});
