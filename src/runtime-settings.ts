import { resolve } from "node:path";
import { loadPiBaseSettingsWithRenderFallback, type LoadedPiBaseSettings } from "./config.js";

const runtimeSettingsByScope = new Map<string, LoadedPiBaseSettings & { warnings: string[] }>();
const reportedWarnings = new Set<string>();

function scopeKey(cwd: string): string {
  return resolve(cwd);
}

export function loadRuntimePiBaseSettings(cwd: string) {
  const key = scopeKey(cwd);
  const cached = runtimeSettingsByScope.get(key);
  if (cached) return cached;
  const warnings: string[] = [];
  const settings = loadPiBaseSettingsWithRenderFallback(cwd, (message) => warnings.push(message));
  const loaded = { ...settings, warnings };
  runtimeSettingsByScope.set(key, loaded);
  return loaded;
}

export function reportRuntimeSettingsWarnings(cwd: string, report: (message: string) => void): void {
  for (const warning of loadRuntimePiBaseSettings(cwd).warnings) {
    if (reportedWarnings.has(warning)) continue;
    report(warning);
    reportedWarnings.add(warning);
  }
}

export function reloadRuntimePiBaseSettings(cwd?: string): void {
  if (cwd === undefined) {
    runtimeSettingsByScope.clear();
    reportedWarnings.clear();
    return;
  }
  runtimeSettingsByScope.delete(scopeKey(cwd));
}

export function toggleRuntimeYolo(cwd: string): boolean {
  const loaded = loadRuntimePiBaseSettings(cwd);
  const enabled = loaded.settings.yolo !== true;
  loaded.settings.yolo = enabled;
  return enabled;
}
