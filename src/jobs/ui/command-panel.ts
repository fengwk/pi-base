import { matchesKey, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import type { SubagentViewportKeybindings } from "../../subagent/session-panel.js";
import { shortId } from "../ids.js";
import { jobRegistry, type ShellJob } from "../registry.js";
import { detachedState, duration, frame, plainText, type DetachedEntry } from "./format.js";
import { viewportDelta } from "./overlay.js";
import { readLogTail } from "./tail.js";

export function createCommandPanel(
  job: ShellJob | DetachedEntry,
  requestRender: () => void,
  stop: () => void,
  close: () => void,
  height: () => number,
  viewportKeybindings?: SubagentViewportKeybindings,
): Component & { dispose(): void } {
  let tail = readLogTail(job.outputPath, 12);
  let scroll = 0;
  let maxScroll = 0;
  let endedAt: number | undefined;
  const poll = setInterval(() => {
    tail = readLogTail(job.outputPath, 12);
    requestRender();
  }, 1000);
  const ended = () => job.kind === "shell" ? job.state === "ended" : jobRegistry.getDetached(job.id) !== job;
  return {
    render(width) {
      if (endedAt === undefined && ended()) {
        clearInterval(poll);
        endedAt = Date.now();
        tail = readLogTail(job.outputPath, 12);
      }
      const state = job.kind === "shell" ? job.outcome ?? job.state : endedAt === undefined ? detachedState(job) : "exited";
      const title = `jb_${shortId(job.id)} · ${job.kind ?? "detached"} · ${state} ${duration(job.startedAt, endedAt ?? Date.now())}`;
      const metadata = [
        `$ ${job.command}`,
        `workdir  ${job.workdir}`,
        job.kind === "shell" ? `timeout  stops at ${new Date(job.deadlineAt).toLocaleTimeString()}` : `PID ${job.pid}`,
        `log  ${job.outputPath}`,
      ].flatMap((line) => wrapTextWithAnsi(plainText(line), Math.max(1, width - 3)));
      const rows = Math.max(1, height() - 2);
      const tailRows = rows - metadata.length - 1;
      const output = tailRows >= 10 ? tail.slice(-tailRows) : tail;
      const body = [...metadata, endedAt === undefined ? "─ output (live) ─" : "─ output ─", ...output];
      maxScroll = Math.max(0, body.length - rows);
      scroll = Math.min(scroll, maxScroll);
      const action = endedAt === undefined && state !== "stopping" ? "x stop · " : "";
      return frame(width, title, body.slice(scroll, scroll + rows), `${maxScroll ? "↑↓ scroll · " : ""}${action}Esc close`);
    },
    handleInput(data) {
      if (matchesKey(data, "escape")) return close();
      if (matchesKey(data, "x") && !ended()) return stop();
      const delta = viewportDelta(data, Math.max(1, height() - 2), viewportKeybindings);
      if (delta === undefined) return;
      scroll = Math.max(0, Math.min(maxScroll, scroll + delta));
      requestRender();
    },
    invalidate() {},
    dispose() { clearInterval(poll); },
  };
}
