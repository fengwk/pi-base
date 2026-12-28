import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeSingleLineLabel } from "../text-sanitize.js";
import { onSessionClose } from "../pi-session.js";
import { isRootSession } from "../subagent/depth.js";
import { getLiveSubagentView } from "../subagent/runner.js";
import { jobRegistry, type Job } from "./registry.js";

export const JOBS_STATUS_KEY = "pi-base:jobs";

/** Only live, argument-free activity, as in the jobs widget. Never expose stale tool arguments. */
export function jobsStatus(jobs: readonly Job[]): string | undefined {
  const running = jobs.filter(job => job.state === "running").sort((a, b) => a.startedAt - b.startedAt);
  if (!running.length) return undefined;
  const rows = running.map(job => {
    const base = { id: job.id, kind: job.kind, status: "running" as const };
    if (job.kind === "shell") return base;
    const view = getLiveSubagentView(job.sessionId);
    const model = view?.getModel?.();
    const activity = view?.getActiveTools().find(tool => tool.executionStarted)?.toolName;
    return { ...base, turns: job.turns, toolCalls: job.toolCount,
      ...(activity ? { activity: Array.from(sanitizeSingleLineLabel(activity)).slice(0, 200).join("") } : {}),
      ...(model ? { model: `${model.provider}/${model.modelId}` } : {}),
    };
  });
  const encode = () => JSON.stringify({ v: 1, jobs: rows });
  let text = encode();
  if (Buffer.byteLength(text, "utf8") > 8192) {
    for (const row of rows) delete (row as { activity?: string }).activity;
    text = encode();
  }
  while (Buffer.byteLength(text, "utf8") > 8192 && rows.length) {
    rows.pop();
    text = encode();
  }
  return text;
}

export function mountJobsStatus(root: string, publish: (text: string | undefined) => void): () => void {
  let previous: string | undefined;
  let lastPublished = -Infinity;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const render = () => {
    timer = undefined;
    if (stopped) return;
    // Nested results go to their subagent owner, never to the root stream. Publishing nested jobs
    // would leave an RPC host waiting for endings it cannot observe.
    const text = jobsStatus(jobRegistry.owned(root));
    if (text === previous) return;
    const remaining = lastPublished + 1000 - Date.now();
    if (text !== undefined && remaining > 0) {
      timer = setTimeout(render, remaining).unref();
      return;
    }
    previous = text;
    lastPublished = Date.now();
    publish(text);
  };
  const changed = () => {
    clearTimeout(timer);
    render();
  };
  const off = jobRegistry.onChange(changed);
  render();
  return () => {
    stopped = true;
    off();
    clearTimeout(timer);
    publish(undefined);
  };
}

export function registerJobsStatus(pi: ExtensionAPI): void {
  let dispose: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    dispose?.();
    dispose = undefined;
    if (ctx.mode !== "rpc" || !isRootSession(ctx)) return;
    dispose = mountJobsStatus(ctx.sessionManager.getSessionId(), text => ctx.ui.setStatus(JOBS_STATUS_KEY, text));
  });
  onSessionClose(pi, () => { dispose?.(); dispose = undefined; });
}
