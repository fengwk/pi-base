import { resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  loadPiBaseSettingsWithRenderFallback,
  resolveGlobalSettingsPath,
  type LoadedPiBaseSettings,
} from "./config.js";
import { expandHomePath } from "./path-utils.js";

/**
 * Process-local runtime settings cache keyed by (agentDir, globalPath, cwd).
 * Runtime `/yolo` mutations intentionally apply across the matching cwd scope in-process
 * until reloaded (see docs/architecture.zh-CN.md).
 */
const runtimeSettingsByScope = new Map<string, LoadedPiBaseSettings & { warnings: string[] }>();
const reportedWarningsByScope = new Map<string, Set<string>>();

function scopeKey(cwd: string, agentDir?: string): string {
  const effectiveAgentDir = resolve(agentDir && agentDir.trim().length > 0 ? expandHomePath(agentDir) : getAgentDir());
  return JSON.stringify([effectiveAgentDir, resolveGlobalSettingsPath(agentDir), resolve(cwd)]);
}

export function loadRuntimePiBaseSettings(cwd: string, agentDir?: string) {
  const key = scopeKey(cwd, agentDir);
  const cached = runtimeSettingsByScope.get(key);
  if (cached) return cached;
  const warnings: string[] = [];
  const settings = loadPiBaseSettingsWithRenderFallback(cwd, (message) => warnings.push(message), agentDir);
  const loaded = { ...settings, warnings };
  runtimeSettingsByScope.set(key, loaded);
  return loaded;
}

export function reportRuntimeSettingsWarnings(cwd: string, report: (message: string) => void, agentDir?: string): void {
  const key = scopeKey(cwd, agentDir);
  let reported = reportedWarningsByScope.get(key);
  if (!reported) {
    reported = new Set<string>();
    reportedWarningsByScope.set(key, reported);
  }
  for (const warning of loadRuntimePiBaseSettings(cwd, agentDir).warnings) {
    if (reported.has(warning)) continue;
    report(warning);
    reported.add(warning);
  }
}

export function reloadRuntimePiBaseSettings(cwd?: string, agentDir?: string): void {
  if (cwd === undefined) {
    runtimeSettingsByScope.clear();
    reportedWarningsByScope.clear();
    return;
  }
  const key = scopeKey(cwd, agentDir);
  runtimeSettingsByScope.delete(key);
  reportedWarningsByScope.delete(key);
}

/** Toggle YOLO in the in-process runtime snapshot for this (agentDir, cwd) scope. */
export function toggleRuntimeYolo(cwd: string, agentDir?: string): boolean {
  const loaded = loadRuntimePiBaseSettings(cwd, agentDir);
  const enabled = loaded.settings.yolo !== true;
  loaded.settings.yolo = enabled;
  return enabled;
}
