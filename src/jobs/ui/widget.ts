import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { isJobWakePaused } from "../delivery.js";
import { jobRegistry, type DetachedProcess, type Job } from "../registry.js";
import { duration, firstLine, jobTree, withJobSummary } from "./format.js";
import { readLogTail } from "./tail.js";

export const JOBS_WIDGET_KEY = "pi-base-jobs";
const MAX_WIDGET_LINES = 10;

function visibleRows(jobs: readonly Job[], detachedCount: number) {
  const limit = MAX_WIDGET_LINES - 1 - Number(detachedCount > 0);
  return jobTree(jobs).slice(0, limit);
}

export function renderJobsWidget(
  jobs: readonly Job[],
  detached: readonly DetachedProcess[],
  isWaiting: (sessionId: string) => boolean,
  lastLogLine: (job: Extract<Job, { kind: "shell" }>) => string | undefined,
  now: number,
  width: number,
  wakePaused = false,
): string[] {
  if (!jobs.length && !detached.length) return [];
  const stopping = jobs.filter((job) => job.state === "stopping").length;
  const running = jobs.length - stopping;
  const hint = wakePaused && jobs.length ? " · /jobs to manage · auto-wake paused until your next message" : "";
  const lines = [`⟳ ${running} job${running === 1 ? "" : "s"} running${stopping ? ` · ${stopping} stopping` : ""}${hint}`];
  const rows = visibleRows(jobs, detached.length);
  for (const { job, prefix, childCount } of rows) {
    const elapsed = duration(job.startedAt, now);
    if (job.kind === "shell") {
      const command = `${prefix}$ ${firstLine(job.command)}`;
      const stopping = job.state === "stopping";
      const log = stopping ? undefined : lastLogLine(job);
      lines.push(`${command}${stopping ? " · stopping" : ""} · ${elapsed}${log ? ` · ${log}` : ""}`);
    } else if (job.state === "stopping") {
      lines.push(withJobSummary(`${prefix}${job.agentType} · stopping · ${elapsed}`, job.summary, width));
    } else if (isWaiting(job.sessionId)) {
      const row = `${prefix}${job.agentType} · waiting for ${childCount} job${childCount === 1 ? "" : "s"} · ${elapsed}`;
      lines.push(withJobSummary(row, job.summary, width));
    } else {
      const row = `${prefix}${job.agentType} · ${elapsed} · turns ${job.turns} · tools ${job.toolCount}`;
      const activity = job.lastActivity?.replace(/\s+/g, " ").trim();
      lines.push(withJobSummary(row, job.summary, width) + (activity ? ` · ${activity}` : ""));
    }
  }
  // As in the previous widget, the overflow marker is outside the ten-line content cap.
  if (rows.length < jobs.length) lines.push("... (widget truncated)");
  if (detached.length) {
    const pending = detached.filter((entry) => entry.stopping).length;
    const failed = detached.filter((entry) => !entry.stopping && entry.cleanupError).length;
    lines.push(`⧉ ${detached.length} detached process${detached.length === 1 ? "" : "es"}${pending ? ` · ${pending} stopping` : ""}${failed ? ` · ${failed} stop unconfirmed` : ""} · /jobs to manage`);
  }
  return lines.map((line) => truncateToWidth(firstLine(line), Math.max(0, width), "…"));
}

export function mountJobsWidget(ui: Pick<ExtensionContext["ui"], "setWidget">, rootId: string): () => void {
  let throttle: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let samples = new Map<string, { at: number; line: string | undefined }>();
  const render = () => {
    const jobs = jobRegistry.forRoot(rootId);
    const detached = jobRegistry.detachedForRoot(rootId);
    const now = Date.now();
    const logs = new Map(visibleRows(jobs, detached.length).flatMap(({ job }) => {
      if (job.kind !== "shell") return [];
      const sample = samples.get(job.id);
      return [[job.id, sample && now - sample.at < 1000 ? sample : { at: now, line: readLogTail(job.outputPath, 1)[0] }] as const];
    }));
    samples = logs;
    ui.setWidget(JOBS_WIDGET_KEY, jobs.length || detached.length ? () => ({
      render: (width) => renderJobsWidget(jobs, detached, (id) => jobRegistry.isWaiting(id),
        (job) => logs.get(job.id)?.line, now, width, isJobWakePaused(rootId)),
      invalidate() {},
    }) : undefined);
    clearTimeout(poll);
    const nextPoll = Math.min(...Array.from(logs.values(), ({ at }) => at + 1000));
    poll = logs.size ? setTimeout(render, nextPoll - now) : undefined;
  };
  const unsubscribe = jobRegistry.onChange(() => {
    throttle ??= setTimeout(() => {
      throttle = undefined;
      render();
    }, 50);
  });
  render();
  return () => {
    unsubscribe();
    clearTimeout(throttle);
    clearTimeout(poll);
    ui.setWidget(JOBS_WIDGET_KEY, undefined);
  };
}
