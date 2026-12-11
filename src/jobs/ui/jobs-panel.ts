import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, type Component } from "@earendil-works/pi-tui";
import { sessionRef, shortId } from "../ids.js";
import { jobTable, type DetachedProcess, type Job } from "../registry.js";
import { duration, firstLine, frame, jobTree } from "./format.js";

export interface JobsStopActions {
  stopJobs(ids: string[]): Promise<unknown>;
  stopDetached(id: string): Promise<unknown>;
}

type Entry = Job | DetachedProcess;
type Disposable = Component & { dispose(): void };
interface PanelOptions extends JobsStopActions {
  rootId: string;
  ui: Pick<ExtensionContext["ui"], "confirm" | "notify">;
  requestRender(): void;
  height(): number;
  open(entry: Entry, stop: () => void): Disposable | undefined;
  close(): void;
}

function renderEntry(entry: Entry, depth: number, selected: boolean, waiting: boolean, now: number): string {
  const label = !("kind" in entry) ? `$ ${firstLine(entry.command)} · PID ${entry.pid}`
    : entry.kind === "shell" ? `$ ${firstLine(entry.command)}`
    : `${entry.agentType} · ${sessionRef(shortId(entry.sessionId))}`;
  const state = "kind" in entry ? entry.state : "running";
  return `${selected ? "▸ " : "  "}${"  ".repeat(depth)}${label} · ${state === "running" && waiting ? "waiting" : state} ${duration(entry.startedAt, now)}`;
}

export function createJobsPanel(options: PanelOptions): Disposable {
  const table = jobTable;
  let selected = 0;
  let selectedId: string | undefined;
  let detail: Disposable | undefined;
  let pending = false;
  const lifetime = new AbortController();
  const unsubscribe = table.onChange(options.requestRender);

  const stop = async (entry?: Entry) => {
    if (pending || lifetime.signal.aborted) return;
    const rows = jobTree(table.forRoot(options.rootId));
    pending = true;
    try {
      if (!entry) {
        if (rows.length && await options.ui.confirm("Stop all jobs?", `Stop ${rows.length} background jobs? Detached processes are not affected.`, { signal: lifetime.signal }) && !lifetime.signal.aborted) {
          await options.stopJobs(rows.map(({ job }) => job.id));
        }
      } else if (!("kind" in entry)) {
        if (table.getDetached(entry.id)) await options.stopDetached(entry.id);
      } else {
        const row = rows.find(({ job }) => job.id === entry.id);
        if (!row) return;
        if (row.childCount && !await options.ui.confirm("Stop job and its children?", "Child jobs will also be stopped.", { signal: lifetime.signal })) return;
        if (!lifetime.signal.aborted) await options.stopJobs([entry.id]);
      }
    } catch (error) {
      if (!lifetime.signal.aborted) options.ui.notify(`Could not stop job: ${String(error)}`, "error");
    } finally {
      pending = false;
    }
  };

  const rows = () => {
    const jobs = jobTree(table.forRoot(options.rootId)).map(({ job, depth }) => ({ entry: job, depth }));
    const detached = table.detachedForRoot(options.rootId).map((entry) => ({ entry, depth: 0 }));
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
      const body = all.map(({ entry, depth }, index) => renderEntry(entry, depth, index === selected,
        "kind" in entry && entry.kind === "subagent" && table.isWaiting(entry.sessionId), now));
      if (all.length > jobs) body.splice(jobs, 0, "Detached");
      const height = Math.max(1, options.height() - 2);
      const cursor = selected + Number(all.length > jobs && selected >= jobs);
      const start = Math.max(0, cursor - height + 1);
      return frame(width, "Jobs", body.length ? body.slice(start, start + height) : ["No jobs or detached processes."],
        "↑↓ select · Enter open · x stop · X stop all jobs · Esc close");
    },
    handleInput(data) {
      if (matchesKey(data, "escape")) return options.close();
      if (pending) return;
      if (detail) return detail.handleInput?.(data);
      const { all } = rows();
      // Do not act on a different row if the displayed selection disappeared before redraw.
      const entry = selectedId === undefined ? all[selected]?.entry : all.find(({ entry }) => entry.id === selectedId)?.entry;
      if (matchesKey(data, "up") || matchesKey(data, "down")) {
        selected = Math.max(0, Math.min(all.length - 1, selected + (matchesKey(data, "up") ? -1 : 1)));
        selectedId = all[selected]?.entry.id;
      }
      else if (matchesKey(data, "enter") && entry) detail = options.open(entry, () => void stop(entry));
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
