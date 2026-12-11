import { matchesKey, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { shortId } from "../ids.js";
import type { DetachedProcess, ShellJob } from "../registry.js";
import { duration, frame } from "./format.js";
import { readLogTail } from "./tail.js";

export function createCommandPanel(
  job: ShellJob | DetachedProcess,
  requestRender: () => void,
  stop: () => void,
  close: () => void,
  height: () => number,
): Component & { dispose(): void } {
  let tail = readLogTail(job.outputPath, 12);
  let scroll = 0;
  let maxScroll = 0;
  const poll = setInterval(() => {
    tail = readLogTail(job.outputPath, 12);
    requestRender();
  }, 1000);
  return {
    render(width) {
      const shell = "kind" in job ? job : undefined;
      const title = `${shortId(job.id)} · ${shell ? "shell" : "detached"} · ${shell?.state ?? "running"} ${duration(job.startedAt, Date.now())}`;
      const metadata = [
        `$ ${job.command}`,
        `workdir  ${job.workdir}`,
        shell ? `timeout  stops at ${new Date(shell.deadlineAt).toLocaleTimeString()}` : `PID ${job.pid}`,
        `log  ${job.outputPath}`,
      ].flatMap((line) => wrapTextWithAnsi(line.replace(/\t/g, "    "), Math.max(1, width - 3)));
      const rows = Math.max(1, height() - 2);
      const tailRows = rows - metadata.length - 1;
      const output = tailRows >= 10 ? tail.slice(-tailRows) : tail;
      const body = [...metadata, "─ output (live) ─", ...output];
      maxScroll = Math.max(0, body.length - rows);
      scroll = Math.min(scroll, maxScroll);
      return frame(width, title, body.slice(scroll, scroll + rows), `${maxScroll ? "↑↓ scroll · " : ""}x stop · Esc close`);
    },
    handleInput(data) {
      if (matchesKey(data, "escape")) close();
      else if (matchesKey(data, "x")) stop();
      else if (matchesKey(data, "up") || matchesKey(data, "down")) {
        scroll = Math.max(0, Math.min(maxScroll, scroll + (matchesKey(data, "up") ? -1 : 1)));
        requestRender();
      }
    },
    invalidate() {},
    dispose() { clearInterval(poll); },
  };
}
