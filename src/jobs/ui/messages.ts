import type { ExtensionAPI, MessageEndEvent, Theme } from "@earendil-works/pi-coding-agent";
import { styleMuted, styleOutput, styleToolTitle } from "../../render.js";
import { unescapeXml } from "../../xml.js";
import { shortId } from "../ids.js";
import {
  JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE, JOB_SNAPSHOT_ENTRY, JOB_STEER_MESSAGE, readJobResults, readJobSnapshot,
  type JobResultDetails, type JobResultSummary,
} from "../records.js";
import { reminderReceipt } from "./reminder.js";
import { duration, firstLine, plainText } from "./format.js";
import { JobReceipt, type ReceiptStyle, type ReceiptTitle } from "./receipt.js";

export { JobReceipt };
type CustomMessage = Extract<MessageEndEvent["message"], { role: "custom" }>;
type Stop = Partial<JobResultDetails> | undefined;
const jobMessageTypes: readonly string[] = [JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE, JOB_STEER_MESSAGE];
const resultLabels = { completed: "completed", failed: "failed", timed_out: "timed out", cancelled: "stopped", unknown: "unknown" };
const sections = {
  command: "Command", output: "Output", task: "Task", steer: "Steer", result: "Result",
  error: "Error", partial_result: "Partial result (incomplete)", detached: "Detached processes",
};

function resultLabel(job: JobResultSummary, stop: Stop): string {
  if (job.cleanup === "unconfirmed") return "stop unconfirmed";
  if (job.cleanup === "deferred_on_quit") return "stop requested on exit";
  if (job.outcome === "cancelled" && stop?.reason === "session_closed") {
    if (stop.cause === "switch") return "stopped on session switch";
    if (stop.cause === "reload" || stop.cause === "fork") return `stopped on ${stop.cause}`;
  }
  return resultLabels[job.outcome];
}

function resultTitle(jobs: JobResultSummary[], stop: Stop, body: string): ReceiptTitle {
  if (!jobs.length) return { type: "Job result" };
  if (jobs.length > 1) {
    const counts = new Map<string, number>();
    for (const job of jobs) {
      const label = resultLabel(job, stop);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const labels = [...counts].map(([label, n]) => `${n} ${label}`);
    const priority = ["stop unconfirmed", "stop requested on exit", "failed", "timed out"].find(label => counts.has(label));
    return { type: "Jobs", status: labels.join(" · "), priority: priority && `${counts.get(priority)} ${priority}` };
  }
  const job = jobs[0];
  const header = body.match(/<shell_result job_id="([^"]+)" state="(\w+)" exit_code="(-?\d+)">/);
  const code = job.kind === "shell" && header?.[1] === job.id && header[2] === job.outcome ? header[3] : undefined;
  return {
    type: job.kind === "shell" ? "Shell" : "Subagent",
    role: firstLine(job.agentType ?? ""), summary: firstLine(job.summary), status: resultLabel(job, stop),
    exit: code && `exit ${code}`, elapsed: job.durationMs === undefined ? undefined : duration(0, job.durationMs),
    id: job.id ? `jb_${shortId(firstLine(job.id))}` : undefined,
  };
}

// Only format our receipt envelope. Decode field values *after* matching so quoted tags stay data.
// Match the log path in the same pass so a line inside a report is never decoded twice.
function expandedReceipt(text: string, jobs: JobResultSummary[], stop: Stop, theme: Theme): string {
  const byId = new Map(jobs.map(job => [job.id, job]));
  const block = /<(shell|subagent)_result job_id="([^"]+)"(?: session_id="([^"]*)")? state="(\w+)"(?: exit_code="(-?\d+)")?>\n([\s\S]*?)\n<\/\1_result>/g;
  return text.replace(block, (raw, kind: string, id: string, session: string | undefined, state: string, code: string | undefined, body: string) => {
    const job = byId.get(id);
    if (job?.kind !== kind || job.outcome !== state) return raw;
    const elapsed = job.durationMs === undefined ? "" : ` · ${duration(0, job.durationMs)}`;
    const header = [styleToolTitle(theme, `${id} ${firstLine(job.agentType ?? job.kind)} · ${resultLabel(job, stop)}${elapsed}`)];
    if (session) header.push(`${styleMuted(theme, "Session")} ${unescapeXml(session)}`);
    if (code) header.push(`${styleMuted(theme, "Exit code")} ${code}`);
    let steer = 0;
    const fields = body.replace(/<(command|output|task|steer|result|error|partial_result|detached)>([^<]*)<\/\1>|^Log: .*$/gm,
      (field, tag: keyof typeof sections | undefined, value: string) => {
        if (!tag) return unescapeXml(field);
        const label = tag === "steer" ? `Steer ${++steer}` : sections[tag];
        const content = unescapeXml(tag === "command" ? value : value.replace(/^\n|\n$/g, ""));
        const output = tag === "output" && !content.trim() ? "(no output)" : content;
        return `${styleMuted(theme, label)}\n${styleOutput(theme, output)}`;
      });
    return `${header.join("\n")}\n${fields}`;
  });
}

export function createJobMessageComponent(
  { customType, content, details }: Pick<CustomMessage, "customType" | "content" | "details">,
  expanded: boolean, style: ReceiptStyle,
): JobReceipt | undefined {
  if (!jobMessageTypes.includes(customType)) return undefined;
  const text = plainText(typeof content === "string" ? content : content
    .flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"));
  if (customType === JOB_STEER_MESSAGE) {
    return new JobReceipt({ type: "Steer from parent" }, () => text, style, expanded);
  }
  if (customType === JOB_REMINDER_MESSAGE) return reminderReceipt(text, expanded, style);
  const body = text.replace(/^<system_reminder>\n|\n<\/system_reminder>$/g, "");
  const jobs = readJobResults(details);
  const stop = details as Stop;
  return new JobReceipt(resultTitle(jobs, stop, body), () => expandedReceipt(body, jobs, stop, style.theme), style, expanded);
}

export function registerJobMessageRenderers(pi: Pick<ExtensionAPI, "registerMessageRenderer" | "registerEntryRenderer">): void {
  // The projection in the model request is not a second transcript message.
  pi.registerEntryRenderer(JOB_SNAPSHOT_ENTRY, ({ data }, options, theme) => {
    const snapshot = readJobSnapshot(data);
    if (snapshot) return reminderReceipt(snapshot.text, options.expanded, { theme, padding: 1 }, true);
  });
  for (const type of jobMessageTypes) {
    pi.registerMessageRenderer<unknown>(type, (message, options, theme) =>
      createJobMessageComponent({ ...message, customType: type }, options.expanded, { theme, padding: options.outputPad }));
  }
}
