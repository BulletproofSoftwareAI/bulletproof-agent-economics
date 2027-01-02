// =============================================================================
// src/budget/budget-controller.ts — budget thresholds and their alerts
// REQ-043: budget monitoring with configurable caps
// Runs after a cost event is recorded. It never stops a call: the limit of an
// agent is enforced before the call, in agent-limit.ts.
// =============================================================================

import type {
  BudgetAction,
  BudgetAlertLevel,
  BudgetDecision,
  BudgetScope,
  BudgetState,
  EconomicsAuditEvent,
} from '../types.js';
import { ECONOMICS_EVENT_TYPES } from '../types.js';
import { config } from '../config.js';
import { getProjectBudget } from './budget-state.js';
import { getAgentLimit, type AgentLimitStatus } from './agent-limit.js';
import { claimBudgetAlerts } from './budget-alerts.js';
import { emitBudgetAlert } from '../metering/event-router-emitter.js';
import { AuditBusBridge } from '../audit/audit-bus-bridge.js';

/** Figures of one cap. An alert also names its threshold; otherwise both fields are null. */
export interface BudgetUpdate {
  scope_type: BudgetScope;
  scope_id: string;
  spent_cents: number;
  cap_cents: number;
  pct_used: number;
  threshold_pct: number | null;
  threshold_action: BudgetAlertLevel | null;
}

type BudgetFigures = Omit<BudgetUpdate, 'threshold_pct' | 'threshold_action'>;

const AUDIT: Record<BudgetAlertLevel, Pick<EconomicsAuditEvent, 'event_type' | 'outcome'> & { action: string }> = {
  MONITOR: { event_type: ECONOMICS_EVENT_TYPES.BUDGET_WARNING, outcome: 'warn', action: 'monitor' },
  WARN: { event_type: ECONOMICS_EVENT_TYPES.BUDGET_BREACH, outcome: 'warn', action: 'warn' },
  THROTTLE: { event_type: ECONOMICS_EVENT_TYPES.BUDGET_BREACH, outcome: 'warn', action: 'throttle' },
  BLOCK: { event_type: ECONOMICS_EVENT_TYPES.BUDGET_ENFORCEMENT, outcome: 'deny', action: 'pause' },
};

/** Threshold -> level. With two levels at one percentage the higher level counts. */
function thresholdLevels(): Map<number, BudgetAlertLevel> {
  return new Map<number, BudgetAlertLevel>([
    [config.budgetThresholdMonitorPct, 'MONITOR'],
    [config.budgetThresholdWarnPct, 'WARN'],
    [config.budgetThresholdThrottlePct, 'THROTTLE'],
    [config.budgetThresholdPausePct, 'BLOCK'],
  ]);
}

const agentFigures = (agentId: string, limit: AgentLimitStatus): BudgetFigures => ({
  scope_type: 'agent',
  scope_id: agentId,
  spent_cents: limit.spent_cents,
  cap_cents: limit.cap_cents,
  pct_used: limit.pct_used,
});

export class BudgetController {
  private auditBridge: AuditBusBridge | null = null;
  private onBudgetEvent: ((update: BudgetUpdate) => void) | null = null;

  constructor(auditBridge?: AuditBusBridge) {
    this.auditBridge = auditBridge ?? null;
  }

  /**
   * Register a callback for budget figures and alerts (used by WebSocket publisher).
   */
  onBudgetUpdate(handler: (update: BudgetUpdate) => void): void {
    this.onBudgetEvent = handler;
  }

  /**
   * Up to 1.2.1 this registered a handler that got `action` and `project_id`.
   * Such a handler would wait for `action === 'BLOCK'` forever, so it is refused.
   * @deprecated Use onBudgetUpdate().
   */
  onEvent(..._withdrawn: never[]): never {
    throw new TypeError(
      'BudgetController.onEvent() was replaced by onBudgetUpdate(), whose handler gets other fields: '
      + 'test threshold_action instead of action, and scope_type and scope_id instead of project_id.',
    );
  }

  /**
   * Compare a project's spend with its cap and send the alerts that are due.
   *   <80%   → ALLOW
   *   80-89% → WARN
   *   90-99% → THROTTLE
   *   >=100% → BLOCK
   * The action is advice to the caller. Nothing here stops a call.
   *
   * From the lowest threshold on this writes to budget_alerts (migration 014).
   * If Postgres fails, it rejects and returns no decision.
   *
   * Up to 1.2.1 an agent, a session, a tier and thresholds for this one call
   * could follow. Ignoring them could turn a BLOCK into an ALLOW, so a call that
   * still has them is refused, from JavaScript too.
   */
  async checkBudget(projectId: string, ...withdrawn: never[]): Promise<BudgetDecision> {
    if (withdrawn.some((argument) => argument !== undefined)) {
      throw new TypeError(
        'checkBudget() takes the project id only. Thresholds for one call and the session cap are no longer '
        + 'supported: set BUDGET_THRESHOLD_MONITOR_PCT, _WARN_PCT, _THROTTLE_PCT and _PAUSE_PCT for the service, '
        + 'or compare threshold_pct (the percentage spent) in the result with your own threshold.',
      );
    }

    // The month of the spend key getProjectBudget() reads (projectSpendKey).
    const period = new Date().toISOString().slice(0, 7);
    const { spent_cents, cap_cents, pct_used } = await getProjectBudget(projectId);

    let action: BudgetAction = 'ALLOW';
    if (cap_cents > 0) {
      if (pct_used >= config.budgetThresholdPausePct) action = 'BLOCK';
      else if (pct_used >= config.budgetThresholdThrottlePct) action = 'THROTTLE';
      else if (pct_used >= config.budgetThresholdWarnPct) action = 'WARN';

      const figures: BudgetFigures = {
        scope_type: 'project', scope_id: projectId, spent_cents, cap_cents, pct_used,
      };
      this.onBudgetEvent?.({ ...figures, threshold_pct: null, threshold_action: null });
      await this.sendDueAlerts(figures, period);
    }

    return {
      action,
      threshold_pct: pct_used,
      spent_cents,
      cap_cents,
      remaining_cents: Math.max(0, cap_cents - spent_cents),
      anomaly: false,
    };
  }

  /** Send the alerts that are due for an agent with a limit. */
  async checkAgentLimit(agentId: string): Promise<void> {
    const limit = await getAgentLimit(agentId);
    if (limit) await this.sendDueAlerts(agentFigures(agentId, limit), limit.period);
  }

  /** Audit record of a call that was refused because of the agent's limit. */
  recordRefusal(agentId: string, limit: AgentLimitStatus): void {
    this.emitAudit(agentFigures(agentId, limit), 'BLOCK', limit.pct_used, 'refused');
  }

  /**
   * Determine the current budget state for display purposes.
   */
  determineBudgetState(pct: number): BudgetState {
    if (pct >= config.budgetThresholdPausePct) return 'PAUSED';
    if (pct >= config.budgetThresholdThrottlePct) return 'THROTTLE';
    if (pct >= config.budgetThresholdWarnPct) return 'WARN';
    if (pct >= config.budgetThresholdMonitorPct) return 'MONITOR';
    return 'HEALTHY';
  }

  /** One alert for each threshold reached for the first time this month with this cap. */
  private async sendDueAlerts(figures: BudgetFigures, period: string): Promise<void> {
    const levels = thresholdLevels();
    const due = await claimBudgetAlerts(
      figures.scope_type,
      figures.scope_id,
      period,
      figures.cap_cents,
      figures.spent_cents,
      [...levels.keys()].filter((threshold) => figures.pct_used >= threshold),
    );
    for (const threshold of due) {
      const level = levels.get(threshold)!;
      this.emitAudit(figures, level, threshold, AUDIT[level].action);
      this.onBudgetEvent?.({ ...figures, threshold_pct: threshold, threshold_action: level });
      // Not awaited, like cost.recorded: a slow Event Router must not hold up metering.
      void emitBudgetAlert({ ...figures, period, threshold_pct: threshold, threshold_action: level });
    }
  }

  private emitAudit(figures: BudgetFigures, level: BudgetAlertLevel, pct: number, actionTaken: string): void {
    if (!this.auditBridge) return;
    this.auditBridge.emit({
      event_type: AUDIT[level].event_type,
      agent_id: 'budget-controller',
      detail: {
        scope_type: figures.scope_type,
        scope_id: figures.scope_id,
        threshold_pct: pct,
        spent_cents: figures.spent_cents,
        cap_cents: figures.cap_cents,
        action_taken: actionTaken,
      },
      outcome: AUDIT[level].outcome,
    });
  }
}
