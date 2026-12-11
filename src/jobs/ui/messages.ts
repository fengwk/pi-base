import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { shortId } from "../ids.js";
import { JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE, JOB_STEER_MESSAGE, readJobResults } from "../records.js";
import { firstLine } from "./format.js";

const resultLabels = { completed: "completed", failed: "failed", timed_out: "timed out", cancelled: "stopped" };

export function registerJobMessageRenderers(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  for (const type of [JOB_RESULT_MESSAGE, JOB_REMINDER_MESSAGE, JOB_STEER_MESSAGE]) {
    pi.registerMessageRenderer<unknown>(type, (message, { expanded }) => {
      const text = typeof message.content === "string" ? message.content : message.content
        .flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
      if (expanded) return new Text(text, 0, 0);
      const line = firstLine(text.replace(/^<system_reminder>\r?\n/, ""));
      if (type === JOB_REMINDER_MESSAGE) return new Text(`ℹ ${line}`, 0, 0);
      if (type === JOB_STEER_MESSAGE) {
        const prompt = text.replace(/^New input from the delegating agent for your current task:\r?\n\r?\n/, "");
        return new Text(`↪ steer from parent: ${firstLine(prompt)}`, 0, 0);
      }
      const { details } = message;
      const results = readJobResults(details);
      if (!results.length) return new Text(line, 0, 0);
      if (details && typeof details === "object" && "reason" in details && details.reason === "user") {
        return new Text(`■ you stopped ${results.length} jobs`, 0, 0);
      }
      return new Text(results.map(({ id, summary, outcome }) =>
        `${outcome === "completed" ? "✓" : outcome === "cancelled" ? "■" : "✗"} ${shortId(id)} ${firstLine(summary)} ${resultLabels[outcome]}`,
      ).join("\n"), 0, 0);
    });
  }
}
