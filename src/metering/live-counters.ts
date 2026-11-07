// =============================================================================
// src/metering/live-counters.ts — Redis keys for /economics/live counters
// =============================================================================

/**
 * events_per_minute is counted in one Redis key per clock minute, which
 * expires shortly after the minute ends. GET /economics/live reads the current
 * minute's key. (It used to be one counter that only ever grew.)
 */
export function eventsPerMinuteKey(nowMs: number = Date.now()): string {
  return `metrics:live:events:${Math.floor(nowMs / 60_000)}`;
}

export const EVENTS_PER_MINUTE_TTL_SECONDS = 120;
