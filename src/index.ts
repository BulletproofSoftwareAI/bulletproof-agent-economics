// =============================================================================
// src/index.ts — EconomicsLayer entry point
// Re-exports all public APIs for use as a library or by an orchestrator
// =============================================================================

// Types
export type {
  CostEvent,
  CostEventType,
  BudgetDecision,
  BudgetScope,
  BudgetAlertLevel,
  BudgetState,
  ModelTier,
  ModelPricing,
  ComplexitySignals,
  RoutingDecision,
  ChargebackReport,
  ChargebackLineItem,
  AnomalyEvent,
  LiveMetrics,
  EconomicsEventType,
  EconomicsAuditEvent,
  WSMessage,
} from './types.js';

export { MODEL_PRICING, ECONOMICS_EVENT_TYPES } from './types.js';

// Metering
export { MeteringEngine } from './metering/metering-engine.js';
export { computeCostCents, computeCostMicroCents, estimateCostCents, getPricing } from './metering/cost-calculator.js';

// Budget
export { BudgetController } from './budget/budget-controller.js';
export {
  getAgentLimit,
  setAgentLimit,
  removeAgentLimit,
  reserveAgentCost,
  releaseReservation,
} from './budget/agent-limit.js';

// Router
export { ModelRouter } from './router/model-router.js';
export { classifyComplexity, extractSignals } from './router/complexity-classifier.js';
export { makeRoutingDecision } from './router/routing-rules.js';

// Anomaly
export { CostAnomalyDetector } from './anomaly/cost-anomaly-detector.js';

// Chargeback
export { ChargebackEngine } from './chargeback/chargeback-engine.js';

// Audit Bus
export { AuditBusBridge } from './audit/audit-bus-bridge.js';

// API
export { createApp, startServer } from './api/server.js';
