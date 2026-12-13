import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getActiveWaitTargetCount, isJobWakePaused } from "../delivery.js";
import { jobRegistry, type DetachedProcess, type Job } from "../registry.js";
import { duration, firstLine, jobTree, plainText, withJobSummary } from "./format.js";
import { readLogTail } from "./tail.js";

export const JOBS_WIDGET_KEY = "pi-base-jobs";
const MAX_WIDGET_LINES = 10;

export interface SubagentWidgetLiveInfo {
  activeTool?: string;
  model?: string;
}

export interface RenderJobsWidgetOptions {
  rootWaitCount?: number;
  getWaitTargetCount?: (sessionId: string) => number | undefined;
  getSubagentLiveInfo?: (sessionId: string) => SubagentWidgetLiveInfo | undefined;
}

export interface MountJobsWidgetOptions {
  getSubagentLiveInfo?: (sessionId: string) => SubagentWidgetLiveInfo | undefined;
}

function visibleRows(jobs: readonly Job[], detachedCount: number) {
  const limit = MAX_WIDGET_LINES - 1 - Number(detachedCount > 0);
  return jobTree(jobs).slice(0, limit);
}

function nextDurationChangeDelay(startedAt: number, now: number): number {
  const elapsedMs = Math.max(0, now - startedAt);
  const step = elapsedMs < 3_600_000 ? 1000 : 60_000;
  return step - (elapsedMs % step);
}

function formatShellWidgetRow(
  prefix: string,
  command: string,
  stopping: boolean,
  elapsed: string,
  log: string | undefined,
  width: number,
): string {
  const head = `${prefix}$ `;
  const cmd = firstLine(command);
  const status = `${stopping ? " · stopping" : ""} · ${elapsed}`;
  const logSuffix = log ? ` · ${firstLine(log)}` : "";
  const full = `${head}${cmd}${status}${logSuffix}`;
  if (visibleWidth(full) <= width) return full;
  const fixedWidth = visibleWidth(head) + visibleWidth(status);
  if (fixedWidth >= width) return full;
  if (!logSuffix) {
    return `${head}${truncateToWidth(cmd, Math.max(1, width - fixedWidth), "…")}${status}`;
  }
  const minCmd = Math.min(visibleWidth(cmd), 12);
  const maxLogBudget = Math.max(0, width - fixedWidth - minCmd);
  const logShown = maxLogBudget >= 6 ? truncateToWidth(logSuffix, maxLogBudget, "…") : "";
  const cmdBudget = Math.max(1, width - fixedWidth - visibleWidth(logShown));
  return `${head}${truncateToWidth(cmd, cmdBudget, "…")}${status}${logShown}`;
}

function formatLiveSubagentWidgetRow(
  prefix: string,
  job: Extract<Job, { kind: "subagent" }>,
  liveInfo: SubagentWidgetLiveInfo,
  elapsed: string,
  width: number,
): string {
  const activity = plainText(liveInfo.activeTool ?? "").replace(/\s+/g, " ").trim() || "running";
  const head = `${prefix}${job.agentType}`;
  const tail = ` · ${activity} · ${elapsed}`;
  const model = plainText(liveInfo.model ?? "").replace(/\s+/g, " ").trim();
  const modelSuffix = model ? ` · ${model}` : "";
  const title = firstLine(job.summary).replace(/\s+/g, " ").trim();

  // Prioritize role · short title · verified active tool · elapsed; append model only on wider screens.
  const baseWithModel = `${head}${tail}${modelSuffix}`;
  if (title) {
    const withTitleAndModel = `${head} · ${truncateToWidth(title, 32, "…")}${tail}${modelSuffix}`;
    if (modelSuffix && visibleWidth(withTitleAndModel) <= width) return withTitleAndModel;
    const spare = width - visibleWidth(head) - visibleWidth(tail) - 3;
    if (spare >= 3) {
      return `${head} · ${truncateToWidth(title, Math.min(32, spare), "…")}${tail}`;
    }
  } else if (modelSuffix && visibleWidth(baseWithModel) <= width) {
    return baseWithModel;
  }
  return `${head}${tail}`;
}

export function renderJobsWidget(
  jobs: readonly Job[],
  detached: readonly DetachedProcess[],
  isWaiting: (sessionId: string) => boolean,
  lastLogLine: (job: Extract<Job, { kind: "shell" }>) => string | undefined,
  now: number,
  width: number,
  wakePaused = false,
  options: RenderJobsWidgetOptions = {},
): string[] {
  if (!jobs.length && !detached.length) return [];
  const lines: string[] = [];
  if (jobs.length) {
    const stopping = jobs.filter((job) => job.state === "stopping").length;
    const running = jobs.length - stopping;
    const waitHint = options.rootWaitCount && options.rootWaitCount > 0
      ? ` · waiting for any of ${options.rootWaitCount}`
      : "";
    const hint = wakePaused ? " · /jobs to manage · auto-wake paused until your next message" : "";
    lines.push(`⟳ ${running} job${running === 1 ? "" : "s"} running${stopping ? ` · ${stopping} stopping` : ""}${waitHint}${hint}`);
  }
  const rows = visibleRows(jobs, detached.length);
  for (const { job, prefix, childCount } of rows) {
    const elapsed = duration(job.startedAt, now);
    if (job.kind === "shell") {
      const stopping = job.state === "stopping";
      const log = stopping ? undefined : lastLogLine(job);
      lines.push(formatShellWidgetRow(prefix, job.command, stopping, elapsed, log, width));
    } else if (job.state === "stopping") {
      lines.push(withJobSummary(`${prefix}${job.agentType} · stopping · ${elapsed}`, job.summary, width));
    } else if (isWaiting(job.sessionId)) {
      const explicitWait = options.getWaitTargetCount?.(job.sessionId);
      const waitingLabel = explicitWait && explicitWait > 0
        ? `waiting for any of ${explicitWait}`
        : childCount > 0
          ? `waiting for ${childCount} job${childCount === 1 ? "" : "s"}`
          : "waiting";
      const row = `${prefix}${job.agentType} · ${waitingLabel} · ${elapsed}`;
      lines.push(withJobSummary(row, job.summary, width));
    } else {
      const liveInfo = options.getSubagentLiveInfo?.(job.sessionId);
      if (liveInfo) {
        lines.push(formatLiveSubagentWidgetRow(prefix, job, liveInfo, elapsed, width));
      } else {
        const row = `${prefix}${job.agentType} · ${elapsed} · turns ${job.turns} · tools ${job.toolCount}`;
        const activity = plainText(job.lastActivity ?? "").replace(/\s+/g, " ").trim();
        const activitySuffix = activity ? ` · ${activity}` : "";
        lines.push(withJobSummary(row, job.summary, width - visibleWidth(activitySuffix)) + activitySuffix);
      }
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

export function mountJobsWidget(
  ui: Pick<ExtensionContext["ui"], "setWidget">,
  rootId: string,
  options: MountJobsWidgetOptions = {},
): () => void {
  let throttle: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let samples = new Map<string, { at: number; line: string | undefined }>();
  const render = () => {
    const jobs = jobRegistry.forRoot(rootId);
    const detached = jobRegistry.detachedForRoot(rootId);
    const now = Date.now();
    const rows = visibleRows(jobs, detached.length);
    const logs = new Map(rows.flatMap(({ job }) => {
      if (job.kind !== "shell" || job.state === "stopping") return [];
      const sample = samples.get(job.id);
      return [[job.id, sample && now - sample.at < 1000 ? sample : { at: now, line: readLogTail(job.outputPath, 1)[0] }] as const];
    }));
    samples = logs;
    ui.setWidget(JOBS_WIDGET_KEY, jobs.length || detached.length ? () => ({
      render: (width) => renderJobsWidget(jobs, detached, (id) => jobRegistry.isWaiting(id),
        (job) => logs.get(job.id)?.line, Date.now(), width, isJobWakePaused(rootId), {
          rootWaitCount: getActiveWaitTargetCount(rootId),
          getWaitTargetCount: getActiveWaitTargetCount,
          getSubagentLiveInfo: options.getSubagentLiveInfo,
        }),
      invalidate() {},
    }) : undefined);
    clearTimeout(poll);
    const delays = [
      ...Array.from(logs.values(), ({ at }) => Math.max(1, at + 1000 - now)),
      ...rows.map(({ job }) => nextDurationChangeDelay(job.startedAt, now)),
    ];
    poll = delays.length ? setTimeout(render, Math.min(...delays)) : undefined;
    poll?.unref?.();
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
