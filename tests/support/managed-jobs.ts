import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { startJob, stopJobs } from "../../src/jobs/control.js";
import { detachSession } from "../../src/jobs/delivery.js";
import { newJobId } from "../../src/jobs/ids.js";
import { registerJobSupport } from "../../src/jobs/index.js";
import { registerJobsTools } from "../../src/jobs/jobs-tool.js";
import { jobRegistry, type ShellJob } from "../../src/jobs/registry.js";
import { cleanups } from "./offline-session.js";

export function makeShellJob(owner: string, root: string, id = newJobId(), summary = "bg cmd"): ShellJob {
  return {
    id,
    kind: "shell",
    state: "running",
    ownerSessionId: owner,
    rootSessionId: root,
    startedAt: Date.now() - 5_000,
    summary,
    command: summary,
    workdir: "/tmp",
    pid: 1001,
    outputPath: `/tmp/${id}.log`,
    deadlineAt: Date.now() + 60_000,
  };
}

export function registerManagedJobHarness(pi: ExtensionAPI, startedIds: string[], opts?: { onStart?: (job: ShellJob) => void }) {
  registerJobsTools(pi);
  registerJobSupport(pi);
  pi.on("session_start", (_e, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    cleanups.unshift(() => {
      detachSession(id);
      jobRegistry.removeForRoot(id);
    });
  });
  pi.registerTool({
    name: "shell",
    label: "shell",
    description: "Start a test background shell job.",
    parameters: Type.Object({ label: Type.Optional(Type.String()) }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const owner = ctx.sessionManager.getSessionId();
      const id = newJobId();
      const job = makeShellJob(owner, owner, id, params.label ?? `job-${startedIds.length + 1}`);
      startJob(job, { stop: async () => `<shell_result job_id="${id}" state="cancelled">stopped</shell_result>` });
      startedIds.push(id);
      cleanups.unshift(async () => { await stopJobs([id], "model"); });
      opts?.onStart?.(job);
      return {
        content: [{ type: "text", text: `Started background job ${id}.` }],
        details: { job: { id, kind: "shell", summary: job.summary, outputPath: job.outputPath } },
      };
    },
  });
}
