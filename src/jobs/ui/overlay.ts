import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, type Component, type KeybindingsManager, type KeyId, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";

export interface ViewportKeybindings {
  pageUp: readonly KeyId[];
  pageDown: readonly KeyId[];
  halfPageUp: readonly KeyId[];
  halfPageDown: readonly KeyId[];
  lineUp: readonly KeyId[];
  lineDown: readonly KeyId[];
  top: readonly KeyId[];
  bottom: readonly KeyId[];
}

export type CommandHost = Pick<ExtensionAPI, "registerCommand"> & Partial<Pick<ExtensionAPI, "on">>;
type Panel = Component & { dispose(): void };
interface Scope {
  tui: TUI;
  theme: Theme;
  keybindings: KeybindingsManager;
  viewportKeybindings?: ViewportKeybindings;
  close(): void;
  setHidden(hidden: boolean): void;
}

// TuiAltScreen consumes these bindings before input reaches the focused overlay.
function captureViewport(keybindings: KeybindingsManager) {
  const get = (key: keyof ViewportKeybindings) => keybindings.getKeys(`tui.altScreen.${key}`);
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

export function viewportDelta(data: string, height: number, bindings?: ViewportKeybindings): number | undefined {
  const matches = (id: keyof ViewportKeybindings) => bindings?.[id].some((key) => matchesKey(data, key));
  if (matches("top")) return -Infinity;
  if (matches("bottom")) return Infinity;
  if (matches("pageUp")) return -height;
  if (matches("pageDown")) return height;
  if (matches("halfPageUp")) return -Math.max(1, Math.floor(height / 2));
  if (matches("halfPageDown")) return Math.max(1, Math.floor(height / 2));
  if (matches("lineUp") || matchesKey(data, "up")) return -1;
  if (matches("lineDown") || matchesKey(data, "down")) return 1;
  return undefined;
}

type OverlayHost = (ctx: ExtensionCommandContext, create: (scope: Scope) => Panel) => Promise<void>;
const overlayHosts = new WeakMap<CommandHost, OverlayHost>();

export function createOverlayHost(pi: CommandHost): OverlayHost {
  const existing = overlayHosts.get(pi);
  if (existing) return existing;

  let active = false;
  let shutdownDuringOpen = false;
  let closeActive: (() => void) | undefined;
  pi.on?.("session_shutdown", () => {
    if (closeActive) closeActive();
    else if (active) shutdownDuringOpen = true;
  });

  const host: OverlayHost = async (ctx: ExtensionCommandContext, create: (scope: Scope) => Panel): Promise<void> => {
    if (active) return;
    active = true;
    shutdownDuringOpen = false;
    let handle: OverlayHandle | undefined;
    let panel: Panel | undefined;
    let viewport: ReturnType<typeof captureViewport> | undefined;
    let close: (() => void) | undefined;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      active = false;
      shutdownDuringOpen = false;
      if (closeActive === close) closeActive = undefined;
      try { panel?.dispose(); } finally { viewport?.restore(); }
    };
    try {
      await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
        close = () => {
          if (disposed) return;
          try { done(undefined); } finally { dispose(); }
        };
        closeActive = close;
        if (shutdownDuringOpen) {
          const timer = setTimeout(close, 0);
          return { render: () => [], invalidate() {}, dispose: () => { clearTimeout(timer); dispose(); } };
        }
        if (tui.mode === "fullscreen") viewport = captureViewport(keybindings);
        const current = create({
          tui, theme, keybindings, close, viewportKeybindings: viewport?.bindings,
          setHidden: (hidden) => handle?.setHidden(hidden),
        });
        panel = current;
        return {
          render: (width) => current.render(width),
          invalidate: () => current.invalidate(),
          handleInput: (data) => { if (!disposed) current.handleInput?.(data); },
          handleMouse: (event) => disposed ? undefined : current.handleMouse?.(event),
          dispose,
        };
      }, {
        overlay: true,
        overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center", margin: { top: 1, right: 0, bottom: 1, left: 0 } },
        onHandle: (overlay) => { handle = overlay; },
      });
    } finally { dispose(); }
  };
  overlayHosts.set(pi, host);
  return host;
}
