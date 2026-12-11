import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import { isRootSession, readRootSessionId } from "./depth.js";
import { jobTable, type SubagentJob } from "../jobs/registry.js";
import { getLiveSubagentView, getPersistedSubagentView, type SubagentViewSource } from "./runner.js";
import { SubagentSessionPanel, type SubagentViewportKeybindings } from "./session-panel.js";

const OVERLAY_VERTICAL_MARGIN = 1;
const FULLSCREEN_VIEWPORT_KEYBINDINGS = [
  "tui.altScreen.pageUp",
  "tui.altScreen.pageDown",
  "tui.altScreen.halfPageUp",
  "tui.altScreen.halfPageDown",
  "tui.altScreen.lineUp",
  "tui.altScreen.lineDown",
  "tui.altScreen.previousPrompt",
  "tui.altScreen.nextPrompt",
  "tui.altScreen.search",
  "tui.altScreen.searchNext",
  "tui.altScreen.searchPrevious",
  "tui.altScreen.searchClose",
  "tui.altScreen.top",
  "tui.altScreen.bottom",
] as const;
const EMPTY_VIEWPORT_KEYBINDINGS: SubagentViewportKeybindings = {
  pageUp: [],
  pageDown: [],
  halfPageUp: [],
  halfPageDown: [],
  lineUp: [],
  lineDown: [],
  top: [],
  bottom: [],
};

interface DisposableComponent extends Component {
  dispose?: () => void;
}

interface SubagentPanelTarget {
  sessionId: string;
  source: SubagentViewSource;
  live: boolean;
}

function resolveRequestedJob(jobs: SubagentJob[], query: string): SubagentJob | "ambiguous" | undefined {
  const exact = jobs.find((job) => job.sessionId === query);
  if (exact) return exact;
  const prefixed = jobs.filter((job) => job.sessionId.startsWith(query));
  if (prefixed.length === 0) return undefined;
  return prefixed.length === 1 ? prefixed[0] : "ambiguous";
}

function createLiveTarget(job: SubagentJob): SubagentPanelTarget | undefined {
  const source = getLiveSubagentView(job.sessionId);
  if (!source) return undefined;
  return { sessionId: job.sessionId, source, live: true };
}

function resolveSubagentTarget(
  cwd: string,
  jobs: SubagentJob[],
  query: string,
): SubagentPanelTarget | "ambiguous" | undefined {
  const liveJob = resolveRequestedJob(jobs, query);
  if (liveJob === "ambiguous") return "ambiguous";
  if (liveJob) {
    const liveTarget = createLiveTarget(liveJob);
    if (liveTarget) return liveTarget;
  }

  const persisted = getPersistedSubagentView(cwd, liveJob?.sessionId ?? query);
  if (!persisted || persisted === "ambiguous") return persisted;
  return { sessionId: persisted.sessionId, source: persisted.source, live: false };
}

function disableFullscreenViewportBindings(keybindings: KeybindingsManager): () => void {
  // TuiAltScreen consumes these keys before the focused overlay sees them; scope the
  // override to this component so the user's normal fullscreen navigation is restored on close.
  const original = keybindings.getUserBindings();
  const scoped = { ...original };
  for (const binding of FULLSCREEN_VIEWPORT_KEYBINDINGS) scoped[binding] = [];
  keybindings.setUserBindings(scoped);

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    const current = keybindings.getUserBindings();
    const next = { ...current };
    for (const binding of FULLSCREEN_VIEWPORT_KEYBINDINGS) {
      const currentKeys = current[binding];
      if (!Array.isArray(currentKeys) || currentKeys.length !== 0) continue;
      if (Object.hasOwn(original, binding)) next[binding] = original[binding];
      else delete next[binding];
    }
    keybindings.setUserBindings(next);
  };
}

function captureFullscreenViewportBindings(keybindings: KeybindingsManager): SubagentViewportKeybindings {
  return {
    pageUp: keybindings.getKeys("tui.altScreen.pageUp"),
    pageDown: keybindings.getKeys("tui.altScreen.pageDown"),
    halfPageUp: keybindings.getKeys("tui.altScreen.halfPageUp"),
    halfPageDown: keybindings.getKeys("tui.altScreen.halfPageDown"),
    lineUp: keybindings.getKeys("tui.altScreen.lineUp"),
    lineDown: keybindings.getKeys("tui.altScreen.lineDown"),
    top: keybindings.getKeys("tui.altScreen.top"),
    bottom: keybindings.getKeys("tui.altScreen.bottom"),
  };
}

class SubagentCommandOverlay implements Component {
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly cwd: string;
  private readonly done: () => void;
  private readonly notifyUnavailable: (sessionId: string) => void;
  private readonly viewportKeybindings: SubagentViewportKeybindings;
  private readonly restoreFullscreenViewportBindings: () => void;
  private current: DisposableComponent;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private closing = false;
  private disposed = false;

  constructor(options: {
    tui: TUI;
    theme: Theme;
    keybindings: KeybindingsManager;
    cwd: string;
    done: () => void;
    initialTarget: SubagentPanelTarget;
    notifyUnavailable: (sessionId: string) => void;
  }) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.cwd = options.cwd;
    this.done = options.done;
    this.notifyUnavailable = options.notifyUnavailable;
    const fullscreen = this.tui.mode === "fullscreen";
    this.viewportKeybindings = fullscreen
      ? captureFullscreenViewportBindings(this.keybindings)
      : EMPTY_VIEWPORT_KEYBINDINGS;
    this.restoreFullscreenViewportBindings = fullscreen
      ? disableFullscreenViewportBindings(this.keybindings)
      : () => undefined;
    try {
      this.current = this.createSessionPanel(options.initialTarget);
    } catch (error) {
      this.restoreFullscreenViewportBindings();
      throw error;
    }
  }

  private requestClose(): void {
    if (this.closing || this.disposed) return;
    this.closing = true;
    if (this.closeTimer !== undefined) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
    try {
      this.done();
    } finally {
      this.restoreFullscreenViewportBindings();
    }
  }

  private scheduleClose(): void {
    if (this.closeTimer !== undefined) return;
    // showExtensionCustom stores the component in a promise continuation; defer past that
    // continuation so its close path can dispose this overlay.
    this.closeTimer = setTimeout(() => {
      this.closeTimer = undefined;
      this.requestClose();
    }, 0);
  }

  private createSessionPanel(target: SubagentPanelTarget): DisposableComponent {
    let currentTarget = target;
    if (currentTarget.live && getLiveSubagentView(currentTarget.sessionId) === undefined) {
      const fallback = resolveSubagentTarget(this.cwd, [], currentTarget.sessionId);
      if (!fallback || fallback === "ambiguous") {
        this.notifyUnavailable(currentTarget.sessionId);
        this.scheduleClose();
        return { render: () => [], invalidate: () => undefined };
      }
      currentTarget = fallback;
    }
    return new SubagentSessionPanel({
      tui: this.tui,
      theme: this.theme,
      keybindings: this.keybindings,
      done: () => this.requestClose(),
      sessionId: currentTarget.sessionId,
      source: currentTarget.source,
      jobTable,
      viewportKeybindings: this.viewportKeybindings,
    });
  }

  handleInput(data: string): void {
    this.current.handleInput?.(data);
  }

  invalidate(): void {
    this.current.invalidate();
  }

  render(width: number) {
    return this.current.render(width);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.closeTimer !== undefined) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
    try {
      this.current.dispose?.();
    } finally {
      this.restoreFullscreenViewportBindings();
    }
  }
}

export function registerSubagentCommand(
  pi: Pick<ExtensionAPI, "registerCommand">,
  openJobs: (ctx: ExtensionCommandContext) => Promise<void>,
): void {
  let commandOpen = false;
  pi.registerCommand("subagent", {
    description: "View a subagent session",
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
        const query = args.trim();
        if (!query) {
          await openJobs(ctx);
          return;
        }

        const rootSessionId = readRootSessionId(ctx) || ctx.sessionManager.getSessionId();
        const jobs = jobTable.forRoot(rootSessionId)
          .filter((job): job is SubagentJob => job.kind === "subagent" && job.state === "running");
        const resolvedTarget = resolveSubagentTarget(ctx.cwd, jobs, query);
        if (resolvedTarget === "ambiguous") {
          ctx.ui.notify(`Subagent "${query}" is ambiguous.`, "warning");
          return;
        }
        if (!resolvedTarget) {
          ctx.ui.notify(`Subagent "${query}" was not found.`, "warning");
          return;
        }
        const initialTarget = resolvedTarget;

        await ctx.ui.custom<void>((tui, theme, keybindings, done) => new SubagentCommandOverlay({
          tui,
          theme,
          keybindings,
          cwd: ctx.cwd,
          done: () => done(undefined),
          initialTarget,
          notifyUnavailable: (sessionId) => {
            ctx.ui.notify(`Subagent "${sessionId}" is no longer available.`, "info");
          },
        }), {
          overlay: true,
          overlayOptions: {
            width: "100%",
            maxHeight: "100%",
            anchor: "bottom-center",
            margin: { top: OVERLAY_VERTICAL_MARGIN, right: 0, bottom: OVERLAY_VERTICAL_MARGIN, left: 0 },
          },
        });
      } finally {
        commandOpen = false;
      }
    },
  });
}
