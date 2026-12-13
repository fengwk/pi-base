import type { ExtensionAPI, MessageEndEvent, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { RenderConfig } from "../../config.js";
import { resolveToolPatternValue, styleMuted, styleOutput, styleToolTitle } from "../../render.js";
import { loadRuntimePiBaseSettings } from "../../runtime-settings.js";
import { unescapeXml } from "../../xml.js";
import { shortId } from "../ids.js";
import {
  JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE, JOB_SNAPSHOT_ENTRY, JOB_STEER_MESSAGE, readJobResults, readJobSnapshot,
  type JobResultDetails, type JobResultSummary,
} from "../records.js";
import { reminderText } from "./reminder.js";
import { duration, expandHint, firstLine, plainText } from "./format.js";

type CustomMessage = Extract<MessageEndEvent["message"], { role: "custom" }>;
interface MessageStyle {
  theme: Theme;
  hint: string;
  padding?: number;
  render?: RenderConfig;
}

const jobMessageTypes: readonly string[] = [JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE, JOB_STEER_MESSAGE];
const resultLabels = { completed: "completed", failed: "failed", timed_out: "timed out", cancelled: "stopped" };
const PREVIEW_LINES = 3;
const PREVIEW_CHARS = 480;
const sections = {
  command: "Command", output: "Output", task: "Task", steer: "Steer", result: "Result",
  error: "Error", partial_result: "Partial result (incomplete)", detached: "Detached processes",
};

function resultLabel(job: JobResultSummary, details: unknown): string {
  const stop = details as Partial<JobResultDetails> | undefined;
  if (stop?.reason === "session_closed") {
    if (job.outcome === "failed") return "stop unconfirmed";
    if (stop.cause === "quit") return "stop requested on exit";
    if (stop.cause === "switch") return "stopped on session switch";
    if (stop.cause === "reload") return "stopped on reload";
    if (stop.cause === "fork") return "stopped on fork";
  }
  return resultLabels[job.outcome];
}

function heading(job: JobResultSummary, details: unknown, expanded: boolean, theme: Theme): string {
  const { id, outcome, durationMs, agentType, summary } = job;
  const icon = outcome === "completed" ? "✓" : outcome === "cancelled" ? "■" : "✗";
  const elapsed = durationMs === undefined ? "" : ` · ${duration(0, durationMs)}`;
  const ref = expanded ? id : `jb_${shortId(id)}`;
  const label = expanded ? firstLine(agentType ?? job.kind) : truncateToWidth(firstLine(agentType ?? summary), 64, "…");
  const status = `${icon} ${firstLine(ref)} ${label} ${resultLabel(job, details)}`;
  return styleToolTitle(theme, status) + styleMuted(theme, elapsed);
}

// Only format our receipt envelope. Decode field values *after* matching so quoted tags stay data.
// Unrecognized text (including stop explanations, timeout advice and log paths) stays in place.
function expandedReceipt(text: string, jobs: JobResultSummary[], details: unknown, theme: Theme): string {
  const byId = new Map(jobs.map(job => [job.id, job]));
  const block = /<(shell|subagent)_result job_id="([^"]+)"(?: session_id="([^"]*)")? state="(\w+)"(?: exit_code="(-?\d+)")?>\n([\s\S]*?)\n<\/\1_result>/g;
  return text.replace(block, (raw, kind: string, id: string, session: string | undefined, state: string, code: string | undefined, body: string) => {
    const job = byId.get(id);
    if (job?.kind !== kind || job.outcome !== state) return raw;
    const header = [heading(job, details, true, theme)];
    if (session) header.push(`${styleMuted(theme, "Session")} ${unescapeXml(session)}`);
    if (code) header.push(`${styleMuted(theme, "Exit code")} ${code}`);
    let steer = 0;
    const fields = body.replace(/<(command|output|task|steer|result|error|partial_result|detached)>([^<]*)<\/\1>/g,
      (_field, tag: keyof typeof sections, value: string) => {
        const label = tag === "steer" ? `Steer ${++steer}` : sections[tag];
        const content = unescapeXml(tag === "command" ? value : value.replace(/^\n|\n$/g, ""));
        const output = tag === "output" && !content.trim() ? "(no output)" : content;
        return `\n${styleMuted(theme, label)}\n${styleOutput(theme, output)}`;
      });
    return `${header.join("\n")}\n${fields}`;
  });
}

function preview(text: string, job: JobResultSummary, { theme, render }: MessageStyle): string {
  const field = text.match(/<(output|result|error|partial_result)>([^<]*)<\/\1>/);
  if (!field) return "";
  const tool = job.kind === "shell" ? "shell" : "task";
  const diagnostic = job.outcome === "failed" || job.outcome === "timed_out";
  const lines = Math.min(PREVIEW_LINES, resolveToolPatternValue(render?.collapsedToolResultLines, tool) ?? PREVIEW_LINES);
  const chars = Math.min(PREVIEW_CHARS, resolveToolPatternValue(render?.collapsedToolResultMaxChars, tool) ?? PREVIEW_CHARS);
  if (!chars || (!lines && !diagnostic)) return "";
  const body = unescapeXml(field[2]).trim();
  const tail = field[1] === "output";
  if (!body) return tail ? styleMuted(theme, "(no output)") : "";
  const limit = lines || PREVIEW_LINES;
  const parts = body.split("\n");
  const visible = Array.from((tail ? parts.slice(-limit) : parts.slice(0, limit)).join("\n"));
  const cut = parts.length > limit || visible.length > chars;
  const snippet = tail ? (cut ? "…" : "") + visible.slice(-chars).join("")
    : visible.slice(0, chars).join("") + (cut ? "…" : "");
  const label = field[1] === "partial_result" ? "Partial result: " : field[1] === "error" ? "Error: " : "";
  return styleOutput(theme, label + snippet);
}

function summary(jobs: JobResultSummary[], details: unknown, theme: Theme): string {
  if ((details as { reason?: unknown } | undefined)?.reason === "user") {
    const stopped = jobs.filter(({ outcome }) => outcome === "cancelled").length;
    const failed = jobs.filter(({ outcome }) => outcome === "failed").length;
    const count = (n: number) => `${n} job${n === 1 ? "" : "s"}`;
    const risk = failed ? ` · ${count(failed)} may still be running` : "";
    return styleToolTitle(theme, `■ you stopped ${count(stopped)}${risk}`);
  }
  return jobs.map(job => heading(job, details, false, theme)).join("\n");
}

export function createJobMessageComponent(
  { customType, content, details }: Pick<CustomMessage, "customType" | "content" | "details">,
  expanded: boolean, style: MessageStyle,
): Text | undefined {
  if (!jobMessageTypes.includes(customType)) return undefined;
  const text = plainText(typeof content === "string" ? content : content
    .flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"));
  const render = (value: string) => new Text(value, style.padding ?? 0, 0);
  if (customType === JOB_STEER_MESSAGE) {
    const prompt = text.replace(/^New input from the delegating agent for your current task:\n\n/, "");
    return render(expanded ? text : `↪ steer from parent: ${firstLine(prompt)}`);
  }
  if (customType === JOB_REMINDER_MESSAGE) return render(reminderText(text, expanded, style.hint, style.theme));
  const body = text.replace(/^<system_reminder>\n|\n<\/system_reminder>$/g, "");
  const jobs = readJobResults(details);
  if (expanded) return render(expandedReceipt(body, jobs, details, style.theme));
  if (!jobs.length) return render(firstLine(body));
  const header = summary(jobs, details, style.theme);
  if (!/<(?:shell|subagent)_result job_id="/.test(body)) return render(header);
  const snippet = jobs.length === 1 ? preview(body, jobs[0], style) : "";
  return render([header + styleMuted(style.theme, style.hint), snippet].filter(Boolean).join("\n"));
}

export function registerJobMessageRenderers(pi: Pick<ExtensionAPI, "registerMessageRenderer" | "registerEntryRenderer" | "on">): void {
  // The projection in the model request is not a second transcript message.
  pi.registerEntryRenderer(JOB_SNAPSHOT_ENTRY, ({ data }, options, theme) => {
    const snapshot = readJobSnapshot(data);
    if (snapshot) return new Text(reminderText(snapshot.text, options.expanded, expandHint(options), theme, true), 1, 0);
  });
  let render: RenderConfig | undefined;
  pi.on("session_start", (_event, ctx) => { render = loadRuntimePiBaseSettings(ctx.cwd).settings.render; });
  for (const type of jobMessageTypes) {
    pi.registerMessageRenderer<unknown>(type, (message, options, theme) =>
      createJobMessageComponent({ ...message, customType: type }, options.expanded, {
        theme, hint: expandHint(options), padding: options.outputPad, render,
      }));
  }
}
