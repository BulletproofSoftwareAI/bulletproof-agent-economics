// =============================================================================
// src/metering/event-router-emitter.ts — best-effort events to the Event Router
// REQ-AE-003: after each cost_events INSERT, POST a cost.recorded event to the
// Event Router, and one budget.threshold event per alert. This POST MUST NEVER
// throw into the caller or affect the authoritative Postgres write. Postgres
// remains the source of truth.
// =============================================================================

import type { BudgetAlertLevel, BudgetScope } from '../types.js';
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

export interface BudgetAlertInput {
  scope_type: BudgetScope;
  scope_id: string;
  /** YYYY-MM */
  period: string;
  threshold_pct: number;
  threshold_action: BudgetAlertLevel;
  spent_cents: number;
  cap_cents: number;
  pct_used: number;
}

/**
 * Fire-and-forget emission to the Event Router POST /events.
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

/** POST one event. Never throws: a failure goes to `onFailure`. */
async function postEvent(
  name: string,
  event: { category: string; type: string; correlation_id: string | null; payload: Record<string, unknown> },
  onFailure: (message: string) => void,
): Promise<void> {
  if (!config.eventRouterUrl) return;
  if (!config.eventRouterToken) {
    if (!warnedNoToken) {
      warnedNoToken = true;
      console.warn(
        '[event-router-emitter] EVENT_ROUTER_TOKEN is not set; cost.recorded and budget.threshold events are not sent to the Event Router (set EVENT_ROUTER_URL to an empty value to switch emission off)',
      );
    }
    return;
  }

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
        body: JSON.stringify({ ...event, source: 'agent-economics' }),
        signal: controller.signal,
      });
      if (!res.ok) {
        onFailure(`Event Router refused ${name}: HTTP ${res.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    // Never rethrow. Postgres is authoritative; a failed emission must never
    // surface into recordCostEvent or roll back the cost write.
    onFailure(`${name} not delivered: ${(err as Error).message}`);
  }
}

export async function emitCostRecorded(input: CostRecordedInput): Promise<void> {
  await postEvent(
    'cost.recorded',
    {
      category: 'cost',
      type: 'recorded',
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
    },
    reportFailure,
  );
}

/**
 * Send one budget alert: category "budget", type "threshold". It is tried once.
 * A failure is always logged, outside the once-a-minute limit above, because an
 * alert is not sent again; it stays listed in GET .../budget.
 */
export async function emitBudgetAlert(input: BudgetAlertInput): Promise<void> {
  await postEvent(
    'budget.threshold',
    { category: 'budget', type: 'threshold', correlation_id: null, payload: { ...input } },
    (message) =>
      console.error(
        `[event-router-emitter] ${message} (${input.scope_type} ${JSON.stringify(input.scope_id)}, ${input.threshold_pct}%, ${input.period})`,
      ),
  );
}
