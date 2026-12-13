import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { unescapeXml } from "../../xml.js";
import { shortId } from "../ids.js";
import { plainText } from "./format.js";
import { JobReceipt, type ReceiptStyle } from "./receipt.js";

const NOTICE_KEY = "pi-base-job-recovery";
const jobCount = (n: number) => `${n} job${n === 1 ? "" : "s"}`;
const reminderBody = (text: string) => plainText(text).replace(/^<system_reminder>\n|\n<\/system_reminder>$/g, "");

/** Count the saved sections, not the jobs still visible in the current registry. */
export function reminderReceipt(text: string, expanded: boolean, style: ReceiptStyle, snapshot = false): JobReceipt {
  const body = reminderBody(text);
  let jobs = 0;
  let detached = 0;
  let inDetached = false;
  let state: string | undefined;
  for (const line of body.split("\n")) {
    if (line === "Detached processes (no result):") inDetached = true;
    if (!line.startsWith("- jb_")) continue;
    if (inDetached) detached++;
    else jobs++;
    if (!snapshot) state ??= line.match(/, (untracked|not inherited):/)?.[1];
  }
  const counts = [jobs && jobCount(jobs), detached && `${detached} detached`].filter(Boolean).join(" · ");
  const type = snapshot ? "Jobs at compaction" : "Jobs";
  const status = state ? `${jobs} ${state}` : counts;
  return new JobReceipt({ type, status }, () => unescapeXml(body), style, expanded);
}

function noticeText(text: string): string {
  const lines = unescapeXml(reminderBody(text)).split("\n");
  const jobs = lines.filter(line => line.startsWith("- jb_"));
  if (!jobs.length) return `ℹ ${lines[0]}`;
  const rows = jobs.slice(0, 4).map(line => {
    const row = line.replace(/^- jb_(\S+)(?: subagent se_(\S+))?/, (_, id: string, session?: string) =>
      `  jb_${shortId(id)}${session ? ` subagent se_${shortId(session)}` : ""}`);
    return truncateToWidth(row, 100, "…");
  });
  if (jobs.length > rows.length) rows.push(`  … ${jobs.length - rows.length} more`);
  return [`ℹ ${lines[0]}`, `  ${jobCount(jobs.length)} will not report here:`, ...rows].join("\n");
}

/** Pi clears the transcript after tree navigation. Keep the notice above the editor until committed. */
export function showJobNotice(ctx: ExtensionContext, text: string | undefined): void {
  if (!ctx.hasUI) return;
  if (ctx.mode !== "tui") {
    if (text) ctx.ui.notify(noticeText(text), "warning");
    return;
  }
  if (!text) return ctx.ui.setWidget(NOTICE_KEY, undefined);
  const lines = noticeText(text).split("\n");
  ctx.ui.setWidget(NOTICE_KEY, () => ({
    render: width => lines.map(line => truncateToWidth(line, width, "…")),
    invalidate() {},
  }));
}
