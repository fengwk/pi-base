import { stripVTControlCharacters } from "node:util";
import { sessionRef } from "../jobs/ids.js";
import { jobRegistry, type SubagentJob } from "../jobs/registry.js";
import { escapeXml } from "../xml.js";
import { bounded } from "./monitor.js";
import type { RunResult } from "./runner.js";

function escape(text: string) {
  return escapeXml(stripVTControlCharacters(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ""));
}

export function formatRunResult(result: RunResult, prompt = "", job?: SubagentJob, steers: readonly string[] = []): string {
  const state = result.state === "error" ? "failed" : result.state;
  const block = (tag: string, text: string) => `<${tag}>\n${escape(text)}\n</${tag}>`;
  const id = result.sessionId ? sessionRef(result.sessionId) : "";
  const lines = [`<subagent_result${job ? ` job_id="${escape(job.id)}"` : ""} session_id="${escape(id)}" state="${state}">`,
    block("task", prompt), ...steers.map(text => block("steer", text))];
  if (state === "completed") lines.push(block("result", result.report ?? "(no textual report produced)"));
  else {
    if (result.error || state === "failed") lines.push(block("error", result.error ?? state));
    if (result.partialReport) lines.push(block("partial_result", bounded(result.partialReport)));
  }
  const detached = job && jobRegistry.detachedForJob(job.id);
  if (detached?.length) lines.push(block("detached", detached.map(proc =>
    `- ${proc.id} PID ${proc.pid}: \`${proc.command}\`. Output: ${proc.outputPath}`).join("\n")));
  return [...lines, "</subagent_result>"].join("\n");
}
