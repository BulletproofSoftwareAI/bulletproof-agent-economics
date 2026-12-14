// =============================================================================
// src/api/server.ts — Express REST API server (port 8097)
// REQ-053: 16 REST endpoints + WebSocket
// =============================================================================

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { config, isLoopbackHost } from '../config.js';

// Route imports
import healthRouter, { setAuditStatusProvider } from './routes/health.js';
import liveRouter from './routes/live.js';
import projectsRouter from './routes/projects.js';
import agentsRouter from './routes/agents.js';
import trendsRouter from './routes/trends.js';
import chargebackRouter from './routes/chargeback.js';
import routingRouter from './routes/routing.js';
import cacheRouter, { setStatsProvider } from './routes/cache.js';
import anomaliesRouter from './routes/anomalies.js';
import eventsRouter, {
  setMeteringEngine,
  isIngestRequest,
  ingestAuthGate,
  INGEST_BODY_LIMIT,
} from './routes/events.js';
import routeRouter, { setModelRouter } from './routes/route.js';

// Auth middleware
import { authMiddleware, devAuthBypassActive } from './middleware/auth.js';
import { getPricingTable } from '../metering/pricing-registry.js';

// WebSocket
import { WebSocketManager } from './websocket.js';

// Core systems
import { AuditBusBridge } from '../audit/audit-bus-bridge.js';
import { TokenOptimizer } from '../optimizer/token-optimizer.js';
import { CostAnomalyDetector } from '../anomaly/cost-anomaly-detector.js';
import { BudgetController } from '../budget/budget-controller.js';
import { MeteringEngine } from '../metering/metering-engine.js';
import { ModelRouter } from '../router/model-router.js';
import type { WSMessage } from '../types.js';

export function createApp() {
  const app = express();

  // Security headers. The previous `contentSecurityPolicy: false` disabled the
  // header outright; this service returns JSON and never HTML, so the correct
  // policy is one that permits nothing at all rather than none at all.
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'base-uri': ["'none'"],
        'form-action': ["'none'"],
      },
    },
  }));

  // Which requests are cost-event ingest is decided ONCE, here, on the
  // /economics mount (the same mount the ingest chain below uses). The per-IP
  // limiter's skip and the ingest dispatch both read that one decision.
  const ingestRequests = new WeakSet<express.Request>();
  app.use('/economics', (req, _res, next) => {
    if (isIngestRequest(req)) ingestRequests.add(req);
    next();
  });

  // Rate limiting per client IP, on EVERY path and ahead of any body parser:
  // no request is parsed, authenticated or sent to Postgres before it is
  // counted, unknown paths included. Every /economics route reaches Postgres
  // and several run aggregate queries, so an unthrottled caller can exhaust the
  // pool; this also covers the unauthenticated health route.
  // Cost-event ingest (POST /economics/events) is the exception: every local
  // agent posts from the same address, so a per-IP bucket would drop cost events
  // under normal load. Ingest has its own limits (see below and routes/events.ts).
  app.use(rateLimit({
    windowMs: 60_000,
    limit: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 120),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate limit exceeded' },
    skip: (req) => ingestRequests.has(req),
  }));

  // CORS
  app.use(cors({
    origin: config.allowedOrigins,
    credentials: true,
  }));

  // Cost-event ingest, in this order: token check from the headers, then a
  // small body parser. A caller without a valid admin token is refused before
  // its body is read or parsed, and is counted by a per-IP refusal limit (429
  // once over budget). A valid admin token skips that limit entirely, so other
  // clients' refusals from the same address never block it. The events router
  // then applies adminOnly and the per-subject ingest limit.
  // A request skips the per-IP limiter exactly when it enters this chain: both
  // read ingestRequests. The events router is mounted nowhere else, and a
  // request that enters the chain never leaves it (404 if the router does not
  // answer).
  const ingest = express.Router();
  ingest.use(ingestAuthGate, express.json({ limit: INGEST_BODY_LIMIT }), eventsRouter);
  ingest.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use('/economics', (req, res, next) => {
    if (ingestRequests.has(req)) {
      ingest(req, res, next);
      return;
    }
    next();
  });

  // Body parsing for every other /economics route, after the per-IP limiter.
  // Nothing outside /economics is routed except GET /health (no body), so those
  // paths are never parsed: the limiter counts them and they get 404 (429 once
  // over budget).
  app.use('/economics', express.json({ limit: '1mb' }));

  // Health endpoint — unauthenticated. GET /health is health/v1's path (the catalog's
  // health.path); GET /economics/health is the same answer at the older path.
  app.use('/', healthRouter);
  app.use('/economics', healthRouter);

  // All other routes — require authentication
  app.use('/economics', authMiddleware);
  app.use('/economics', liveRouter);
  app.use('/economics', projectsRouter);
  app.use('/economics', agentsRouter);
  app.use('/economics', trendsRouter);
  app.use('/economics', chargebackRouter);
  app.use('/economics', routingRouter);
  app.use('/economics', cacheRouter);
  app.use('/economics', anomaliesRouter);
  app.use('/economics', routeRouter);

  return app;
}

/**
 * Composition root for every production audit emitter (REQ-OBS-005).
 * Constructs each emitter with the ONE shared AuditBusBridge, injects them into
 * their routes, and wires their real-time events to `broadcast`. Exported so the
 * runtime wiring test (AE-11b) exercises exactly what startServer() runs.
 */
export function wireAuditedSystems(
  auditBridge: AuditBusBridge | undefined,
  // projectId / agentId let WebSocketManager apply a client's
  // {type:'subscribe', projects, agents} filter to the message.
  broadcast: (message: WSMessage, projectId?: string, agentId?: string) => void,
) {
  // Initialize token optimizer and wire up cache stats
  const tokenOptimizer = new TokenOptimizer(auditBridge);
  setStatsProvider(() => tokenOptimizer.getStats());

  // Wire up real-time events to WebSocket
  tokenOptimizer.onSavings((data) => {
    broadcast({
      type: 'cache_savings',
      data: {
        layer: data.layer,
        savings_cents: data.savings_cents,
        cumulative_savings_cents: data.cumulative,
      },
    });
  });

  // REQ-057: wire anomaly detection + budget enforcement into the live
  // /economics/events ingest path — previously instantiated nowhere, so the
  // dashboard's Alert Feed (budget_update/anomaly_alert) was structurally
  // always empty despite both detectors having working logic + tests.
  const anomalyDetector = new CostAnomalyDetector(auditBridge);
  anomalyDetector.onAnomalyDetected((event) => {
    broadcast({ type: 'anomaly_alert', data: event }, undefined, event.agent_id);
  });

  const budgetController = new BudgetController(auditBridge);
  budgetController.onEvent((decision) => {
    broadcast({
      type: 'budget_update',
      data: {
        project_id: decision.project_id,
        spent_cents: decision.spent_cents,
        cap_cents: decision.cap_cents,
        pct_used: decision.threshold_pct,
        threshold_action: decision.action !== 'ALLOW' ? decision.action : null,
      },
    }, decision.project_id);
  });

  const meteringEngine = new MeteringEngine(auditBridge, anomalyDetector, budgetController);
  meteringEngine.onCostRecorded((event) => {
    broadcast({ type: 'cost_event', data: event }, event.project_id, event.agent_id);
  });
  setMeteringEngine(meteringEngine);

  // REQ-OBS-005: POST /economics/route emits economics.model_routed.
  const modelRouter = new ModelRouter(auditBridge);
  modelRouter.onDecision((decision) => {
    broadcast({ type: 'routing_decision', data: decision }, undefined, decision.agent_id);
  });
  setModelRouter(modelRouter);

  return { tokenOptimizer, anomalyDetector, budgetController, meteringEngine, modelRouter };
}

/**
 * Builds the governance audit forwarder when it is enabled and registers its
 * status on GET /economics/health. The forwarder needs a separate audit-ingest
 * receiver (E-2 contract, see docs/audit-forwarder.md), so it is OFF by default:
 * with AUDIT_FORWARDER_ENABLED unset no bridge exists, nothing is spooled to
 * disk and no network request is ever made. Every emitter treats a missing
 * bridge as "no audit sink".
 */
export function createAuditBridge(
  enabled: boolean = config.auditForwarderEnabled,
): AuditBusBridge | undefined {
  if (!enabled) {
    setAuditStatusProvider(() => ({
      enabled: false,
      reason: 'disabled (set AUDIT_FORWARDER_ENABLED=true to forward audit events)',
    }));
    console.log('[audit-forwarder] disabled (AUDIT_FORWARDER_ENABLED is not true)');
    return undefined;
  }
  const auditBridge = new AuditBusBridge();
  auditBridge.init();
  setAuditStatusProvider(() => auditBridge.getStatus());
  return auditBridge;
}

/**
 * Startup auth posture check. Production without a JWT secret refuses to
 * start; elsewhere a missing secret is logged (every request is then refused
 * unless ECONOMICS_AUTH_DEV_BYPASS=true).
 */
export function assertAuthConfigured(): void {
  if (config.jwtSecret) return;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('ECONOMICS_JWT_SECRET is required when NODE_ENV=production');
  }
  console.warn(
    devAuthBypassActive()
      ? '[server] WARNING: no ECONOMICS_JWT_SECRET; development auth bypass is ON (never use in production)'
      : '[server] no ECONOMICS_JWT_SECRET; all authenticated routes and the WebSocket will refuse clients',
  );
}

export async function startServer(): Promise<void> {
  assertAuthConfigured();
  // Pricing table problems (bad ECONOMICS_PRICING_FILE) fail at startup, not on the first event.
  getPricingTable();

  const app = createApp();
  const server = createServer(app);

  // Governance audit forwarder (REQ-OBS-005) — off unless AUDIT_FORWARDER_ENABLED=true
  const auditBridge = createAuditBridge();

  // Attach WebSocket
  const wsManager = new WebSocketManager();
  wsManager.attach(server);

  wireAuditedSystems(auditBridge, (message, projectId, agentId) =>
    wsManager.broadcast(message, projectId, agentId),
  );

  // Graceful shutdown
  const shutdown = () => {
    console.log('[server] Shutting down...');
    wsManager.close();
    auditBridge?.close();
    server.close(() => {
      console.log('[server] Closed.');
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // Start listening (loopback unless ECONOMICS_BIND_HOST says otherwise)
  warnIfExposedWithoutTls(config.bindHost);
  server.listen(config.port, config.bindHost, () => {
    // The address the socket actually bound (`localhost` resolved, port 0 assigned).
    const bound = server.address();
    const address =
      bound !== null && typeof bound === 'object'
        ? formatListenAddress(bound.address, bound.port)
        : formatListenAddress(config.bindHost, config.port);
    console.log(`[server] Agent Economics API listening on ${address}`);
    console.log(`[server] WebSocket at ws://${address}/economics/stream`);
    console.log(`[server] Health check: http://${address}/health`);
  });
}

/** `host:port`, with an IPv6 literal in brackets. */
export function formatListenAddress(host: string, port: number): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * The server has no TLS of its own: on a non-loopback address the bearer
 * tokens of HTTP and WebSocket clients cross the network in clear text unless
 * a TLS reverse proxy is the only thing that reaches the port.
 */
export function warnIfExposedWithoutTls(host: string): void {
  if (isLoopbackHost(host)) return;
  console.warn(
    `[server] WARNING: listening on non-loopback address ${host} without TLS; ` +
      'bearer tokens cross the network in clear text. Put a TLS reverse proxy (wss://, https://) ' +
      'in front, or publish the port on loopback only (docs/ADMINISTRATOR.md, "Network exposure and TLS").',
  );
}

// Auto-start if run directly
const isMainModule = process.argv[1]?.includes('server');
if (isMainModule) {
  startServer().catch((err) => {
    console.error('[server] Failed to start:', err);
    process.exit(1);
  });
}
