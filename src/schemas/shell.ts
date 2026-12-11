import { Type } from "typebox";

export const shellSchema = Type.Object({
  command: Type.String({ description: "Shell command to execute." }),
  workdir: Type.Optional(Type.String({ description: "Working directory for the command. Defaults to the agent's current working directory. If provided, the command runs from that directory and relative paths in the command resolve from it. Prefer this over embedding `cd ... &&` in `command`." })),
  timeout_seconds: Type.Optional(Type.Union([Type.Number(), Type.String()], { description: "Longest the command may run, in seconds, before it and all processes it started are killed. Positive. Default 120, or 1800 with background. Not allowed with detach." })),
  background: Type.Optional(Type.Boolean({ description: "Run as a background job: return a job ID at once; the result arrives later in a <shell_result> message. Default false." })),
  detach: Type.Optional(Type.Boolean({ description: "Start a server or watcher that keeps running after this session: return a job ID within about a second, with no time limit and no result. Not allowed with background. Default false." })),
});
