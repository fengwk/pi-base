import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isRootSession, readRootSessionId } from "../../subagent/depth.js";
import { loadRuntimePiBaseSettings } from "../../runtime-settings.js";
import { jobRegistry } from "../registry.js";
import { getLiveSubagentView, getPersistedSubagentView } from "../../subagent/runner.js";
import { SubagentSessionPanel } from "../../subagent/session-panel.js";
import { createCommandPanel } from "./command-panel.js";
import { createJobsPanel, type JobsStopActions } from "./jobs-panel.js";
import { createOverlayHost, type CommandHost } from "./overlay.js";

export function registerJobsCommand(pi: CommandHost, actions: JobsStopActions) {
  const show = createOverlayHost(pi);
  let open = false;
  const command = {
    description: "View and manage background jobs",
    async handler(_args: string, ctx: ExtensionCommandContext): Promise<void> {
      if (!ctx.hasUI || ctx.mode !== "tui" || !isRootSession(ctx)) {
        ctx.ui.notify("/jobs requires the root interactive UI.", "warning");
        return;
      }
      if (open) return;
      open = true;
      try {
        await show(ctx, ({ tui, theme, keybindings, close, setHidden, viewportKeybindings }) => {
          const requestRender = () => tui.requestRender();
          const height = () => tui.terminal.rows - 2;
          return createJobsPanel({
            ...actions, viewportKeybindings,
            rootId: readRootSessionId(ctx) || ctx.sessionManager.getSessionId(),
            ui: {
              notify: (message, type) => ctx.ui.notify(message, type),
              async confirm(title, message, opts) {
                // Confirmation is an editor dialog; hide the focused overlay so the dialog receives input.
                setHidden(true);
                try {
                  return await ctx.ui.confirm(title, message, opts);
                } finally {
                  if (!opts?.signal?.aborted) setHidden(false);
                }
              },
            },
            requestRender,
            height,
            close,
            open(entry, stop) {
              if (entry.kind !== "subagent") {
                return createCommandPanel(entry, requestRender, stop, close, height, viewportKeybindings);
              }
              const { sessionId } = entry;
              const live = getLiveSubagentView(sessionId);
              const persisted = live ? undefined : getPersistedSubagentView(ctx.cwd, sessionId);
              const source = live ?? (persisted && persisted !== "ambiguous" && persisted.sessionId === sessionId ? persisted.source : undefined);
              if (!source) {
                ctx.ui.notify(`Subagent "${sessionId}" is no longer available.`, "info");
                return;
              }
              return new SubagentSessionPanel({
                tui, theme, keybindings, done: close, sessionId, source, jobRegistry, viewportKeybindings,
                renderConfig: loadRuntimePiBaseSettings(ctx.cwd).settings.render,
              });
            },
          });
        });
      } finally {
        open = false;
      }
    },
  };
  pi.registerCommand("jobs", command);
  return (ctx: ExtensionCommandContext) => command.handler("", ctx);
}
