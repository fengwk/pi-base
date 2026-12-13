import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import type { DetachedProcess, Job } from "../registry.js";

export type DetachedEntry = DetachedProcess & { kind?: never };

export function detachedState(entry: DetachedProcess): string {
  if (entry.stopping) return "stopping";
  return entry.cleanupError ? `stop unconfirmed: ${entry.cleanupError}` : "running";
}

export function plainText(text: string): string {
  return stripVTControlCharacters(text).replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

export const firstLine = (text: string): string => plainText(text.split("\n", 1)[0]);

/** Pi 1.2 does not pass keybinding hints to renderers. An explicitly unbound key stays hidden. */
export function expandHint(context?: object, prefix = " · "): string {
  const hints = context as { keyText?(id: "app.tools.expand"): string } | undefined;
  const key = hints?.keyText?.("app.tools.expand") ?? "ctrl+o";
  return key ? `${prefix}${key} to expand` : "";
}

export function duration(start: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  if (minutes) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${seconds}s`;
}

export function withJobSummary(row: string, summary: string, width: number): string {
  const separator = " · ";
  const available = width - visibleWidth(row) - visibleWidth(separator);
  if (available < 3) return row; // Leave room for a wide character and the ellipsis.
  const label = firstLine(summary).replace(/\s+/g, " ").trim();
  return label ? row + separator + truncateToWidth(label, Math.min(32, available), "…") : row;
}

export function jobTree(jobs: readonly Job[]) {
  const sessions = new Set(jobs.flatMap((job) => job.kind === "subagent" ? [job.sessionId] : []));
  const children = new Map<string, Job[]>();
  for (const job of jobs) {
    const siblings = children.get(job.ownerSessionId) ?? [];
    siblings.push(job);
    children.set(job.ownerSessionId, siblings);
  }
  const rows: { job: Job; prefix: string; depth: number; childCount: number }[] = [];
  const visited = new Set<string>();
  const visit = (siblings: readonly Job[], prefix: string, depth: number): void => {
    siblings.forEach((job, i) => {
      if (visited.has(job.id)) return;
      visited.add(job.id);
      const last = i === siblings.length - 1;
      const nested = job.kind === "subagent" ? children.get(job.sessionId) ?? [] : [];
      rows.push({ job, depth, prefix: prefix + (last ? "└─ " : "├─ "), childCount: nested.length });
      visit(nested, prefix + (last ? "   " : "│  "), depth + 1);
    });
  };
  visit(jobs.filter((job) => !sessions.has(job.ownerSessionId)), "", 0);
  visit(jobs.filter((job) => !visited.has(job.id)), "", 0);
  return rows;
}

export function frame(width: number, title: string, body: readonly string[], footer: string): string[] {
  if (width < 4) return [truncateToWidth(firstLine(title), Math.max(0, width), "…")];
  const fit = (text: string, fill: string) => {
    const clipped = truncateToWidth(firstLine(text), width - 2, "…");
    return clipped + fill.repeat(Math.max(0, width - 2 - visibleWidth(clipped)));
  };
  return [
    `┌${fit(` ${title} `, "─")}┐`,
    ...body.map((line) => `│${fit(` ${line}`, " ")}│`),
    `└${fit(` ${footer} `, "─")}┘`,
  ];
}
