import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager, OverlayHandle } from "@earendil-works/pi-tui";
import { isRootSession, readRootSessionId } from "../../subagent/depth.js";
import { jobTable } from "../registry.js";
import { getLiveSubagentView, getPersistedSubagentView } from "../../subagent/runner.js";
import { SubagentSessionPanel, type SubagentViewportKeybindings } from "../../subagent/session-panel.js";
import { createCommandPanel } from "./command-panel.js";
import { createJobsPanel, type JobsStopActions } from "./jobs-panel.js";

function captureViewport(keybindings: KeybindingsManager) {
  const get = (key: keyof SubagentViewportKeybindings) => keybindings.getKeys(`tui.altScreen.${key}`);
  const bindings = {
    pageUp: get("pageUp"), pageDown: get("pageDown"), halfPageUp: get("halfPageUp"), halfPageDown: get("halfPageDown"),
    lineUp: get("lineUp"), lineDown: get("lineDown"), top: get("top"), bottom: get("bottom"),
  };
  const keys = [...Object.keys(bindings), "previousPrompt", "nextPrompt", "search", "searchNext", "searchPrevious", "searchClose"];
  const original = keybindings.getUserBindings();
  const scoped = { ...original };
  for (const key of keys) scoped[`tui.altScreen.${key}`] = [];
  keybindings.setUserBindings(scoped);
  return {
    bindings,
    restore() {
      const next = { ...keybindings.getUserBindings() };
      for (const key of keys) {
        const id = `tui.altScreen.${key}` as const;
        if (!Array.isArray(next[id]) || next[id]?.length !== 0) continue;
        if (Object.hasOwn(original, id)) next[id] = original[id];
        else delete next[id];
      }
      keybindings.setUserBindings(next);
    },
  };
}

export function registerJobsCommand(pi: Pick<ExtensionAPI, "registerCommand">, actions: JobsStopActions) {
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
      let handle: OverlayHandle | undefined;
      try {
        await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
          const close = () => done(undefined);
          const requestRender = () => tui.requestRender();
          const height = () => tui.terminal.rows - 2;
          const viewport = tui.mode === "fullscreen" ? captureViewport(keybindings) : undefined;
          const panel = createJobsPanel({
            ...actions,
            rootId: readRootSessionId(ctx) || ctx.sessionManager.getSessionId(),
            ui: {
              notify: (message, type) => ctx.ui.notify(message, type),
              async confirm(title, message, opts) {
                // Confirmation is an editor dialog; hide the focused overlay so the dialog receives input.
                handle?.setHidden(true);
                try {
                  return await ctx.ui.confirm(title, message, opts);
                } finally {
                  if (!opts?.signal?.aborted) handle?.setHidden(false);
                }
              },
            },
            requestRender,
            height,
            close,
            open(entry, stop) {
              if (!("kind" in entry) || entry.kind === "shell") {
                return createCommandPanel(entry, requestRender, stop, close, height);
              }
              const { sessionId } = entry;
              const live = getLiveSubagentView(sessionId);
              const persisted = live ? undefined : getPersistedSubagentView(ctx.cwd, sessionId);
              const source = live ?? (persisted === "ambiguous" ? undefined : persisted?.source);
              if (!source) {
                ctx.ui.notify(`Subagent "${sessionId}" is no longer available.`, "info");
                return;
              }
              return new SubagentSessionPanel({
                tui, theme, keybindings, done: close, sessionId, source,
                jobTable,
                viewportKeybindings: viewport?.bindings,
              });
            },
          });
          return {
            ...panel,
            dispose() {
              try { panel.dispose(); } finally { viewport?.restore(); }
            },
          };
        }, {
          overlay: true,
          overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center", margin: { top: 1, bottom: 1 } },
          onHandle: (overlay) => { handle = overlay; },
        });
      } finally {
        open = false;
      }
    },
  };
  pi.registerCommand("jobs", command);
  return (ctx: ExtensionCommandContext) => command.handler("", ctx);
}
