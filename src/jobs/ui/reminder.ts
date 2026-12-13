import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { styleMuted, styleToolTitle } from "../../render.js";
import { unescapeXml } from "../../xml.js";
import { shortId } from "../ids.js";
import { plainText } from "./format.js";

const NOTICE_KEY = "pi-base-job-recovery";

/** Present the same saved reminder on replay, never today's registry in place of a snapshot. */
export function reminderText(text: string, expanded: boolean, hint: string, theme?: Theme, snapshot = false): string {
  const body = unescapeXml(plainText(text).replace(/^<system_reminder>\n|\n<\/system_reminder>$/g, ""));
  if (expanded) return body;
  const lines = body.split("\n");
  const jobs = lines.filter(line => line.startsWith("- jb_"));
  if (!jobs.length) return `ℹ ${lines[0]}`;
  const count = `${jobs.length} job${jobs.length === 1 ? "" : "s"}`;
  const title = snapshot ? `Jobs at compaction (${jobs.length})` : lines[0];
  const rows = jobs.slice(0, 4).map(line => {
    const row = line.replace(/^- jb_(\S+)(?: subagent se_(\S+))?/, (_, id: string, session?: string) =>
      `  jb_${shortId(id)}${session ? ` subagent se_${shortId(session)}` : ""}`);
    return truncateToWidth(row, 100, "…");
  });
  if (jobs.length > rows.length) rows.push(`  … ${jobs.length - rows.length} more`);
  if (!snapshot) rows.unshift(`  ${count} will not report here:`);
  return [styleToolTitle(theme, `ℹ ${title}`) + styleMuted(theme, hint), ...rows].join("\n");
}

/** Pi clears the transcript after tree navigation. Keep the notice above the editor until committed. */
export function showJobNotice(ctx: ExtensionContext, text: string | undefined): void {
  if (!ctx.hasUI) return;
  if (ctx.mode !== "tui") {
    if (text) ctx.ui.notify(reminderText(text, false, ""), "warning");
    return;
  }
  if (!text) return ctx.ui.setWidget(NOTICE_KEY, undefined);
  const lines = reminderText(text, false, "").split("\n");
  ctx.ui.setWidget(NOTICE_KEY, () => ({
    render: width => lines.map(line => truncateToWidth(line, width, "…")),
    invalidate() {},
  }));
}
