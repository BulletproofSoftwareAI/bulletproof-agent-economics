// =============================================================================
// src/metering/event-router-emitter.ts — best-effort cost.recorded emission
// REQ-AE-003: after each cost_events INSERT, POST a cost.recorded event to the
// Event Router. This POST MUST NEVER throw into the caller or affect the
// authoritative Postgres write. Postgres remains the source of truth.
// =============================================================================

import { config } from '../config.js';

export interface CostRecordedInput {
  correlation_id: string | null;
  agent_id: string;
  session_id: string;
  project_id: string;
  cost_cents: number;
  model: string;
  routed_tier: string;
  input_tokens: number;
  output_tokens: number;
}

/**
 * Fire-and-forget emission of cost.recorded to the Event Router POST /events.
 *
 * NOTE on the event shape: the Event Router's IncomingEvent validator REJECTS
 * any `category` containing a dot, so category is "cost" and type "recorded" —
 * NOT a dotted "cost.recorded" category.
 *
 * Authentication: bulletproof-event-router 1.1+ requires its shared token on
 * POST /events. config.eventRouterToken is sent as `Authorization: Bearer`.
 * With no token the router would refuse every emission, so none is attempted
 * (one warning is logged). An empty EVENT_ROUTER_URL switches emission off.
 *
 * Errors never reach the caller (network down, DNS, timeout/abort, non-2xx);
 * they are logged instead of silently dropped. A bounded AbortController
 * timeout guarantees this never blocks the caller for longer than
 * config.eventRouterEmitTimeoutMs.
 */
let warnedNoToken = false;

// Delivery failures are reported at most once a minute, with a count of the
// ones folded into the next report, so a down router cannot flood the log.
const FAILURE_REPORT_INTERVAL_MS = 60_000;
let lastFailureReportAt = 0;
let unreportedFailures = 0;

function reportFailure(message: string): void {
  const now = Date.now();
  if (lastFailureReportAt !== 0 && now - lastFailureReportAt < FAILURE_REPORT_INTERVAL_MS) {
    unreportedFailures++;
    return;
  }
  const more = unreportedFailures > 0 ? ` (+${unreportedFailures} earlier failures not shown)` : '';
  console.warn(`[event-router-emitter] ${message}${more}`);
  lastFailureReportAt = now;
  unreportedFailures = 0;
}

export async function emitCostRecorded(input: CostRecordedInput): Promise<void> {
  if (!config.eventRouterUrl) return;
  if (!config.eventRouterToken) {
    if (!warnedNoToken) {
      warnedNoToken = true;
      console.warn(
        '[event-router-emitter] EVENT_ROUTER_TOKEN is not set; cost.recorded events are not sent to the Event Router (set EVENT_ROUTER_URL to an empty value to switch emission off)',
      );
    }
    return;
  }
  const body = {
    category: 'cost',
    type: 'recorded',
    source: 'agent-economics',
    correlation_id: input.correlation_id, // may be null; router generates one if null
    payload: {
      agent_id: input.agent_id,
      session_id: input.session_id,
      project_id: input.project_id,
      cost_cents: input.cost_cents,
      model: input.model,
      routed_tier: input.routed_tier,
      input_tokens: input.input_tokens,
      output_tokens: input.output_tokens,
    },
  };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.eventRouterEmitTimeoutMs);
    try {
      const res = await fetch(`${config.eventRouterUrl}/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.eventRouterToken}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        reportFailure(`Event Router refused cost.recorded: HTTP ${res.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    // Never rethrow. Postgres is authoritative; a failed emission must never
    // surface into recordCostEvent or roll back the cost write.
    reportFailure(`cost.recorded not delivered: ${(err as Error).message}`);
  }
}
