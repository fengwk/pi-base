import type { ExtensionAPI, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { shortId } from "../ids.js";
import { JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE, JOB_STEER_MESSAGE, readJobResults } from "../records.js";
import { duration, firstLine, plainText } from "./format.js";

type CustomMessage = Extract<MessageEndEvent["message"], { role: "custom" }>;

const jobMessageTypes: readonly string[] = [JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE, JOB_STEER_MESSAGE];
const resultLabels = { completed: "completed", failed: "failed", timed_out: "timed out", cancelled: "stopped" };

export function createJobMessageComponent(type: string, content: CustomMessage["content"], details: unknown, expanded: boolean): Text | undefined {
  if (!jobMessageTypes.includes(type)) return undefined;
  const text = typeof content === "string" ? content : content
    .flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
  if (expanded) return new Text(plainText(text), 0, 0);
  const line = firstLine(text.replace(/^<system_reminder>\r?\n/, ""));
  if (type === JOB_REMINDER_MESSAGE) return new Text(`ℹ ${line}`, 0, 0);
  if (type === JOB_STEER_MESSAGE) {
    const prompt = text.replace(/^New input from the delegating agent for your current task:\r?\n\r?\n/, "");
    return new Text(`↪ steer from parent: ${firstLine(prompt)}`, 0, 0);
  }
  const results = readJobResults(details);
  if (!results.length) return new Text(line, 0, 0);
  if (details && typeof details === "object" && "reason" in details && details.reason === "user") {
    const stopped = results.filter(({ outcome }) => outcome === "cancelled").length;
    const failed = results.filter(({ outcome }) => outcome === "failed").length;
    const count = (n: number) => `${n} job${n === 1 ? "" : "s"}`;
    const risk = failed ? ` · ${count(failed)} may still be running` : "";
    return new Text(`■ you stopped ${count(stopped)}${risk}`, 0, 0);
  }
  return new Text(results.map(({ id, summary, agentType, outcome, durationMs }) => {
    const icon = outcome === "completed" ? "✓" : outcome === "cancelled" ? "■" : "✗";
    const elapsed = durationMs === undefined ? "" : ` · ${duration(0, durationMs)}`;
    return `${icon} jb_${firstLine(shortId(id))} ${firstLine(agentType ?? summary)} ${resultLabels[outcome]}${elapsed}`;
  }).join("\n"), 0, 0);
}

export function registerJobMessageRenderers(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  for (const type of jobMessageTypes) {
    pi.registerMessageRenderer<unknown>(type, ({ content, details }, { expanded }) =>
      createJobMessageComponent(type, content, details, expanded));
  }
}
