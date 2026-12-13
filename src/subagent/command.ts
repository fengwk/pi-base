import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isRootSession, readRootSessionId } from "./depth.js";
import { loadRuntimePiBaseSettings } from "../runtime-settings.js";
import { parseSessionRef } from "../jobs/ids.js";
import { jobRegistry, type SubagentJob } from "../jobs/registry.js";
import { createOverlayHost, type CommandHost } from "../jobs/ui/overlay.js";
import { getLiveSubagentView, getPersistedSubagentView } from "./runner.js";
import { SubagentSessionPanel } from "./session-panel.js";

function resolveSubagentTarget(cwd: string, jobs: SubagentJob[], query: string) {
  if (!query || query.startsWith("…")) return undefined;
  const exact = jobs.find((job) => job.sessionId === query);
  const live = exact && getLiveSubagentView(exact.sessionId);
  if (live) return { sessionId: query, source: live, live: true };

  const persisted = getPersistedSubagentView(cwd, query);
  if (persisted === "ambiguous") return persisted;
  if (persisted?.sessionId === query) return { ...persisted, live: false };
  if (exact) return undefined;

  // A prefix must be unique across both sources, including live sessions not yet on disk.
  const matches = jobs.filter((job) => job.sessionId.startsWith(query));
  const candidate = matches[0];
  if (matches.length > 1 || (candidate && persisted && candidate.sessionId !== persisted.sessionId)) return "ambiguous";
  if (candidate) {
    const source = getLiveSubagentView(candidate.sessionId);
    if (source) return { sessionId: candidate.sessionId, source, live: true };
  }
  return persisted && { ...persisted, live: false };
}

export function registerSubagentCommand(
  pi: CommandHost,
  openJobs: (ctx: ExtensionCommandContext) => Promise<void>,
): void {
  const show = createOverlayHost(pi);
  let commandOpen = false;
  pi.registerCommand("subagent", {
    description: "Open /jobs, or view a subagent session by ID or prefix",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (!ctx.hasUI || ctx.mode !== "tui" || !isRootSession(ctx)) {
        ctx.ui.notify("/subagent requires the root interactive UI.", "warning");
        return;
      }
      if (commandOpen) {
        ctx.ui.notify("The subagent viewer is already open.", "info");
        return;
      }
      commandOpen = true;
      try {
        if (!args.trim()) {
          await openJobs(ctx);
          return;
        }
        const query = parseSessionRef(args.trim());
        const rootSessionId = readRootSessionId(ctx) || ctx.sessionManager.getSessionId();
        const jobs = jobRegistry.forRoot(rootSessionId).filter((job): job is SubagentJob => job.kind === "subagent");
        const target = resolveSubagentTarget(ctx.cwd, jobs, query);
        if (!target || target === "ambiguous") {
          ctx.ui.notify(`Subagent "${query}" ${target ? "is ambiguous" : "was not found"}.`, "warning");
          return;
        }
        await show(ctx, ({ tui, theme, keybindings, viewportKeybindings, close }) => {
          const { sessionId } = target;
          let source = target.source;
          if (target.live && !getLiveSubagentView(sessionId)) {
            const fallback = getPersistedSubagentView(ctx.cwd, sessionId);
            if (!fallback || fallback === "ambiguous" || fallback.sessionId !== sessionId) {
              ctx.ui.notify(`Subagent "${sessionId}" is no longer available.`, "info");
              // Pi stores the component in a promise continuation before it can dispose it.
              const timer = setTimeout(close, 0);
              return { render: () => [], invalidate() {}, dispose: () => clearTimeout(timer) };
            }
            source = fallback.source;
          }
          return new SubagentSessionPanel({
            tui, theme, keybindings, viewportKeybindings, done: close, sessionId, source, jobRegistry,
            renderConfig: loadRuntimePiBaseSettings(ctx.cwd).settings.render,
          });
        });
      } finally {
        commandOpen = false;
      }
    },
  });
}
