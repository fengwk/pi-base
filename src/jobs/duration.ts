export type ElapsedDurationPrecision = "detailed" | "coarse-seconds" | "coarse-minutes";

/**
 * Format elapsed time with an explicit output precision so callers share the time breakdown
 * without silently changing their display contracts:
 * - `detailed`: `45s`, `2m05s`, `1h`, `1h30m`
 * - `coarse-seconds`: `45s`, `2m`, `1h`
 * - `coarse-minutes`: `0m`, `6m`, `2h`
 */
export function formatElapsedDuration(startedAt: number, now: number, precision: ElapsedDurationPrecision): string {
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  if (precision === "coarse-minutes") {
    return hours ? `${hours}h` : `${totalMinutes}m`;
  }
  if (precision === "coarse-seconds") {
    if (hours) return `${hours}h`;
    if (totalMinutes) return `${totalMinutes}m`;
    return `${totalSeconds}s`;
  }
  if (hours) return `${hours}h${totalMinutes % 60 ? `${totalMinutes % 60}m` : ""}`;
  if (totalMinutes) return `${totalMinutes}m${String(totalSeconds % 60).padStart(2, "0")}s`;
  return `${totalSeconds}s`;
}
