// Discovery durations arrive as Go `time.Duration` values serialised in
// nanoseconds (`DiscoveryResult.duration` in '@/lib/api'). Rendering the raw
// number (issue #632) shows e.g. `2034871537398` for a ~34 minute run. One
// shared formatter — also the h/m/s format #301 asks for on the run page —
// so every screen shows the same readable duration.
export function formatDurationNs(ns: number | undefined | null): string {
  if (ns == null || ns <= 0) return '\u2014';
  const ms = ns / 1_000_000;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  if (s === 60) return `${m + 1}m 0s`;
  return `${m}m ${s}s`;
}
