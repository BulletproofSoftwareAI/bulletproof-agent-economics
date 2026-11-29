// =============================================================================
// src/config.ts — Environment configuration with safe defaults
// =============================================================================

import { BlockList, isIP } from 'node:net';

function env(key: string, fallback?: string): string {
  const value = process.env[key];
  if (value !== undefined && value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required environment variable: ${key}`);
}

function envInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  if (Number.isNaN(parsed)) throw new Error(`Invalid integer for ${key}: ${raw}`);
  return parsed;
}

function envFloat(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseFloat(raw);
  if (Number.isNaN(parsed)) throw new Error(`Invalid number for ${key}: ${raw}`);
  return parsed;
}

// Listen address: an IP literal (IPv4 or IPv6) or `localhost`. Anything else
// (a host name, an interface name, a typo) fails at startup rather than
// binding somewhere unexpected.
function envBindHost(key: string, fallback: string): string {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'localhost' || isIP(raw) !== 0) return raw;
  throw new Error(`Invalid ${key}: ${raw} (expected an IP address or "localhost")`);
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

/** True when `host` (a value accepted by ECONOMICS_BIND_HOST) is a loopback address. */
export function isLoopbackHost(host: string): boolean {
  if (host === 'localhost') return true;
  const family = isIP(host);
  if (family === 0) return false;
  return loopback.check(host, family === 6 ? 'ipv6' : 'ipv4');
}

export const config = {
  // PostgreSQL. Required when NODE_ENV=production. The development fallback
  // carries no credentials: libpq-style PGUSER/PGPASSWORD (or a full
  // DATABASE_URL) supply them, so no password ships in source.
  databaseUrl:
    process.env.NODE_ENV === 'production'
      ? env('DATABASE_URL')
      : env('DATABASE_URL', 'postgresql://localhost:5432/agent_economics'),

  // Redis
  redisUrl: env('REDIS_URL', 'redis://localhost:6379'),
  redisKeyPrefix: 'econ:',

  // Governance audit forwarder (REQ-OBS-005): events go over HTTP (E-2) to an
  // audit-ingest receiver, the single writer of the governance audit log.
  // OFF by default — it needs that separate receiver. When enabled, an empty
  // secret disables delivery and events are kept in the spool.
  auditForwarderEnabled: env('AUDIT_FORWARDER_ENABLED', 'false').toLowerCase() === 'true',
  auditIngestUrl: env(
    'GOVERNANCE_AUDIT_INGEST_URL',
    'http://localhost:8127/v1/audit/events',
  ),
  auditIngestSecret: env('GOVERNANCE_AUDIT_INGEST_HMAC_SECRET', ''),
  auditIngestKeyId: env('GOVERNANCE_AUDIT_INGEST_KEY_ID', 'economics-api'),
  auditSpoolDir: env('AUDIT_SPOOL_DIR', '/var/lib/economics-audit/spool'),
  auditIngestTimeoutMs: envInt('GOVERNANCE_AUDIT_INGEST_TIMEOUT_MS', 2000),
  auditReplayIntervalMs: envInt('AUDIT_REPLAY_INTERVAL_MS', 15000),

  // Qdrant
  qdrantUrl: env('QDRANT_URL', 'http://localhost:6334'),

  // REQ-AE-003: Event Router — best-effort cost.recorded emission target.
  // A down/slow/erroring Event Router must never block the authoritative
  // Postgres cost write; the timeout bounds the fire-and-forget POST.
  // Set EVENT_ROUTER_URL to an empty string to switch emission off (unlike
  // other keys, empty does not mean "use the default" here).
  eventRouterUrl:
    process.env.EVENT_ROUTER_URL === undefined
      ? 'http://localhost:8085'
      : process.env.EVENT_ROUTER_URL,
  // bulletproof-event-router 1.1+ refuses requests without its shared token
  // (sent as `Authorization: Bearer`). No token: emission is skipped.
  eventRouterToken: env('EVENT_ROUTER_TOKEN', ''),
  eventRouterEmitTimeoutMs: envInt('EVENT_ROUTER_EMIT_TIMEOUT_MS', 500),

  // Ollama
  ollamaUrl: env('OLLAMA_URL', 'http://localhost:11434'),

  // Server
  port: envInt('ECONOMICS_PORT', 8097),
  // Address the API and its WebSocket listen on. Loopback by default: the
  // server speaks clear text, so a remote client's bearer token must reach it
  // through a TLS reverse proxy (docs/ADMINISTRATOR.md, "Network exposure and
  // TLS"). The container image sets 0.0.0.0, and compose.yaml publishes the
  // port on the host's 127.0.0.1 only.
  bindHost: envBindHost('ECONOMICS_BIND_HOST', '127.0.0.1'),
  jwtSecret: env('ECONOMICS_JWT_SECRET', ''),
  // Development-only escape hatch for running without a JWT secret. Ignored
  // when NODE_ENV=production. Without it, a missing secret fails closed.
  authDevBypass: env('ECONOMICS_AUTH_DEV_BYPASS', 'false').toLowerCase() === 'true',
  jwtIssuer: env('ECONOMICS_JWT_ISSUER', 'agent-economics'),
  jwtExpirySeconds: 3600, // 1 hour (used when minting tokens via API)
  // jwt.verify maxAge enforcement window — set to "disabled" to honor token's
  // own exp claim (or accept tokens with no exp). Default keeps a 1-hour max age.
  jwtMaxAge: env('ECONOMICS_JWT_MAX_AGE', '1h'),

  // Dashboard
  dashboardPort: envInt('DASHBOARD_PORT', 8098),
  // Browser origins allowed to call the API: the REST CORS allowlist and the
  // WebSocket upgrade Origin check both read this one list.
  allowedOrigins: [
    `http://localhost:${envInt('DASHBOARD_PORT', 8098)}`,
    'http://localhost:3000',
  ] as string[],

  // Budget thresholds (percentage)
  budgetThresholdMonitorPct: envInt('BUDGET_THRESHOLD_MONITOR_PCT', 60),
  budgetThresholdWarnPct: envInt('BUDGET_THRESHOLD_WARN_PCT', 80),
  budgetThresholdThrottlePct: envInt('BUDGET_THRESHOLD_THROTTLE_PCT', 90),
  budgetThresholdPausePct: envInt('BUDGET_THRESHOLD_PAUSE_PCT', 100),

  // Anomaly detection
  anomalyMultiplierThreshold: envInt('ANOMALY_MULTIPLIER_THRESHOLD', 10),
  anomalyBaselineWindowDays: envInt('ANOMALY_BASELINE_WINDOW_DAYS', 7),

  // Cache TTLs
  cacheTtlPromptMinutes: envInt('CACHE_TTL_PROMPT_MINUTES', 5),
  cacheTtlSemanticHours: envInt('CACHE_TTL_SEMANTIC_HOURS', 24),
  cacheTtlToolResponseMinutes: envInt('CACHE_TTL_TOOL_RESPONSE_MINUTES', 60),
  cacheSemanticSimilarityThreshold: envFloat(
    'CACHE_SEMANTIC_SIMILARITY_THRESHOLD',
    0.95,
  ),

  // REQ-057: "active" agents window for /economics/live — agents with a cost
  // event in the last N minutes count as active. Fixes an unbounded-growth
  // bug where metrics:live:active_agents (a plain Redis SET, never pruned)
  // accumulated every agent_id ever seen since the service started.
  activeAgentWindowMinutes: envInt('ACTIVE_AGENT_WINDOW_MINUTES', 15),

  // Trailing window (minutes) used to compute cost_rate_cents_per_hour on
  // /economics/live, extrapolated to an hourly rate. Replaces a Redis value
  // that was never written or expired anywhere in this codebase and stuck
  // permanently at whatever it was last manually set to.
  costRateWindowMinutes: envInt('COST_RATE_WINDOW_MINUTES', 15),

  // Model pricing. Defaults live in src/types.ts (MODEL_PRICING); the
  // effective table is built by src/metering/pricing-registry.ts from those
  // defaults, this optional JSON file, then PRICING_<TIER>_INPUT/OUTPUT/CACHE.
  pricingFile: env('ECONOMICS_PRICING_FILE', ''),

  // ROI defaults
  roiDeveloperRateCentsPerHour: envInt('ROI_DEVELOPER_RATE_CENTS_PER_HOUR', 15000),
  roiHoursPerStoryPoint: envInt('ROI_HOURS_PER_STORY_POINT', 4),

  // Alert channels
  alertSlackWebhookUrl: env('ALERT_SLACK_WEBHOOK_URL', ''),
  alertEmailSmtpHost: env('ALERT_EMAIL_SMTP_HOST', ''),
  alertEmailSmtpPort: envInt('ALERT_EMAIL_SMTP_PORT', 587),
  alertEmailFrom: env('ALERT_EMAIL_FROM', 'economics@bulletproofsoftware.ai'),
  alertEmailRecipients: env('ALERT_EMAIL_RECIPIENTS', '')
    .split(',')
    .filter(Boolean),
  alertWebhookUrl: env('ALERT_WEBHOOK_URL', ''),
  alertWebhookSecret: env('ALERT_WEBHOOK_SECRET', ''),

  // Write batching for audit bus (ms)
  auditWriteBatchMs: 100,
} as const;
