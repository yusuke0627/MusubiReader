/**
 * Lightweight __DEV__-only performance & JS-thread stall logger.
 * Completely disabled in Release builds and Jest runs.
 */

const IS_ENABLED =
  typeof __DEV__ !== 'undefined' &&
  __DEV__ &&
  !(typeof process !== 'undefined' && process.env?.JEST_WORKER_ID);

let lastPhaseLabel = 'boot';
let stallTimer: ReturnType<typeof setInterval> | null = null;

function formatElapsed(ms: number): string {
  return `${Math.round(ms)}ms`;
}

export function perfLog(tag: string, detail?: string): void {
  if (!IS_ENABLED) {
    return;
  }
  lastPhaseLabel = detail ? `${tag}:${detail}` : tag;
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`[PERF ${ts}] ${tag}${detail ? ` | ${detail}` : ''}`);
}

export function perfSpan(tag: string, detail?: string): (extra?: string) => number {
  if (!IS_ENABLED) {
    return () => 0;
  }
  const start = Date.now();
  perfLog(`${tag}:start`, detail);
  return (extra?: string) => {
    const elapsed = Date.now() - start;
    const suffix = [detail, extra, formatElapsed(elapsed)]
      .filter(Boolean)
      .join(' | ');
    perfLog(`${tag}:end`, suffix);
    return elapsed;
  };
}

export function startJsStallMonitor(
  intervalMs: number = 100,
  thresholdMs: number = 250
): () => void {
  if (!IS_ENABLED || stallTimer) {
    return () => {};
  }
  let expected = Date.now() + intervalMs;
  stallTimer = setInterval(() => {
    const now = Date.now();
    const drift = now - expected;
    expected = now + intervalMs;
    if (drift >= thresholdMs) {
      const ts = new Date().toISOString().slice(11, 23);
      console.warn(
        `[PERF ${ts}] ⚠️ JS_STALL ${Math.round(drift)}ms (last: ${lastPhaseLabel})`
      );
    }
  }, intervalMs);

  return () => {
    if (stallTimer) {
      clearInterval(stallTimer);
      stallTimer = null;
    }
  };
}
