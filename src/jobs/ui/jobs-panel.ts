import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { sessionRef, shortId } from "../ids.js";
import { jobRegistry, type Job } from "../registry.js";
import { detachedState, duration, firstLine, frame, jobTree, plainText, withJobSummary, type DetachedEntry } from "./format.js";
import { viewportDelta, type ViewportKeybindings } from "./overlay.js";

export interface JobsStopActions {
  stopJobs(ids: string[]): Promise<unknown>;
  stopDetached(id: string): Promise<unknown>;
  pauseWake?(rootId: string): void;
}

type Entry = Job | DetachedEntry;
type Disposable = Component & { dispose(): void };
interface PanelOptions extends JobsStopActions {
  rootId: string;
  viewportKeybindings?: ViewportKeybindings;
  ui: Pick<ExtensionContext["ui"], "confirm" | "notify">;
  requestRender(): void;
  height(): number;
  open(entry: Entry, stop: () => void): Disposable | undefined;
  close(): void;
}

function renderEntry(entry: Entry, depth: number, selected: boolean, now: number, width: number): string {
  const label = !entry.kind ? `$ ${firstLine(entry.command)} · PID ${entry.pid}`
    : entry.kind === "shell" ? `$ ${firstLine(entry.command)}`
    : `${entry.agentType} · ${sessionRef(shortId(entry.sessionId))}`;
  const state = entry.kind ? entry.state : detachedState(entry);
  const waiting = entry.kind === "subagent" && entry.state === "running" && jobRegistry.isWaiting(entry.sessionId);
  const row = `${selected ? "▸ " : "  "}${"  ".repeat(depth)}${label} · ${waiting ? "waiting" : state} ${duration(entry.startedAt, now)}`;
  return entry.kind === "subagent" ? withJobSummary(row, entry.summary, width) : row;
}

export function createJobsPanel(options: PanelOptions): Disposable {
  let selected = 0;
  let selectedId: string | undefined;
  let detail: Disposable | undefined;
  let pending = false;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const unsubscribe = jobRegistry.onChange(options.requestRender);

  const stop = async (entry?: Entry) => {
    if (pending || signal.aborted) return;
    const rows = jobTree(jobRegistry.forRoot(options.rootId)).filter(({ job }) => job.state === "running");
    pending = true;
    try {
      if (!entry) {
        if (!rows.length) return;
        const message = `Stop ${rows.length} background job${rows.length === 1 ? "" : "s"}? Detached processes are not affected.`;
        if (!await options.ui.confirm("Stop all jobs?", message, { signal }) || signal.aborted) return;
        options.pauseWake?.(options.rootId);
        const ids = rows.filter(({ job }) => job.state === "running" && jobRegistry.get(job.id) === job).map(({ job }) => job.id);
        if (ids.length) await options.stopJobs(ids);
      } else if (!entry.kind) {
        if (!entry.stopping && jobRegistry.getDetached(entry.id) === entry) await options.stopDetached(entry.id);
      } else {
        const row = rows.find(({ job }) => job === entry);
        if (!row) return;
        if (row.childCount && !await options.ui.confirm("Stop job and its children?", "Child jobs will also be stopped.", { signal })) return;
        if (!signal.aborted && entry.state === "running" && jobRegistry.get(entry.id) === entry) await options.stopJobs([entry.id]);
      }
    } catch (error) {
      if (!signal.aborted) options.ui.notify(`Could not stop job: ${plainText(String(error))}`, "error");
    } finally {
      pending = false;
    }
  };

  const rows = () => {
    const jobs = jobTree(jobRegistry.forRoot(options.rootId)).map(({ job, depth }) => ({ entry: job, depth }));
    const detached = jobRegistry.detachedForRoot(options.rootId).map((entry) => ({ entry, depth: 0 }));
    const all = [...jobs, ...detached];
    const match = all.findIndex(({ entry }) => entry.id === selectedId);
    selected = match >= 0 ? match : Math.max(0, Math.min(selected, all.length - 1));
    return { all, jobs: jobs.length };
  };

  return {
    render(width) {
      if (detail) return detail.render(width);
      const { all, jobs } = rows();
      selectedId = all[selected]?.entry.id;
      const now = Date.now();
      const body = all.map(({ entry, depth }, index) => renderEntry(entry, depth, index === selected, now, width - 3));
      if (all.length > jobs) body.splice(jobs, 0, "Detached");
      const height = Math.max(1, options.height() - 2);
      const cursor = selected + Number(all.length > jobs && selected >= jobs);
      const start = Math.max(0, cursor - height + 1);
      return frame(width, "Jobs", body.length ? body.slice(start, start + height) : ["No jobs or detached processes."],
        "↑↓ select · Enter open · x stop · X stop all jobs · Esc close");
    },
    handleMouse(event: TuiMouseEvent) {
      if (!detail || signal.aborted) return undefined;
      return detail.handleMouse?.(event);
    },
    handleInput(data) {
      if (matchesKey(data, "escape")) return options.close();
      if (pending) return;
      if (detail) return detail.handleInput?.(data);
      const { all } = rows();
      // Do not act on a different row if the displayed selection disappeared before redraw.
      const entry = selectedId === undefined ? all[selected]?.entry : all.find(({ entry }) => entry.id === selectedId)?.entry;
      const delta = viewportDelta(data, Math.max(1, options.height() - 2), options.viewportKeybindings);
      if (delta !== undefined) {
        selected = Math.max(0, Math.min(all.length - 1, selected + delta));
        selectedId = all[selected]?.entry.id;
      } else if (matchesKey(data, "enter") && entry) detail = options.open(entry, () => void stop(entry));
      else if (matchesKey(data, "x") && entry) void stop(entry);
      else if (matchesKey(data, "shift+x")) void stop();
      else return;
      options.requestRender();
    },
    invalidate() { detail?.invalidate(); },
    dispose() {
      lifetime.abort();
      unsubscribe();
      detail?.dispose();
    },
  };
}
