import { sessionRef } from "../jobs/ids.js";
import { jobRegistry, type JobOutcome, type SubagentJob } from "../jobs/registry.js";
import { escapeJobText as escapeAttr, escapeJobXmlText as escapeText } from "../xml.js";
import { bounded } from "./monitor.js";
import type { RunResult } from "./runner.js";

export function formatRunResult(result: RunResult, prompt = "", job?: SubagentJob, steers: readonly string[] = []): string {
  // The watchdog claims timeout before aborting Pi, which itself only reports an error.
  const timedOut = result.cleanup !== "unconfirmed"
    && (result.timedOut === true || (job?.outcome ?? job?.ending?.intent.kind) === "timed_out");
  const state: JobOutcome = result.outcome ?? (timedOut ? "timed_out" : result.state === "error" ? "failed" : result.state);
  const block = (tag: string, text: string) => `<${tag}>\n${escapeText(text)}\n</${tag}>`;
  const id = result.sessionId ? sessionRef(result.sessionId) : "";
  const lines = [`<subagent_result${job ? ` job_id="${escapeAttr(job.id)}"` : ""} session_id="${escapeAttr(id)}" state="${state}">`,
    block("task", prompt), ...steers.map(text => block("steer", text))];
  if (state === "completed") lines.push(block("result", result.report ?? "(no textual report produced)"));
  else {
    if (result.error || state === "failed" || state === "unknown") lines.push(block("error", result.error ?? state));
    if (result.partialReport) lines.push(block("partial_result", bounded(result.partialReport)));
  }
  const detached = job && jobRegistry.detachedForJob(job.id);
  if (detached?.length) lines.push(block("detached", detached.map(proc =>
    `- ${proc.id} PID ${proc.pid}: \`${proc.command}\`. Output: ${proc.outputPath}`).join("\n")));
  return [...lines, "</subagent_result>"].join("\n");
}
