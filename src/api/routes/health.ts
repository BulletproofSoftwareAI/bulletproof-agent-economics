// =============================================================================
// GET /health and GET /economics/health — health/v1 + version
// E-4 (REQ-OBS-005): includes the audit forwarder status. health/v1: HTTP 200 unless
// the database is down (503). Also served at GET /health, the contract's path.
// =============================================================================

import { readFileSync } from 'node:fs';
import { Router } from 'express';
import { databaseHealth } from '../../database.js';

const router = Router();

/**
 * package.json is the single version source. Resolved relative to this file:
 * src/api/routes/ (tests, tsx) and dist/api/routes/ (build, container /app)
 * are both three levels below the package root.
 */
function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const SERVICE_VERSION = readPackageVersion();

let auditStatusProvider: (() => Record<string, unknown>) | null = null;

/** Registers the source of the `audit_forwarder` block (the AuditBusBridge). */
export function setAuditStatusProvider(fn: () => Record<string, unknown>): void {
  auditStatusProvider = fn;
}

function auditForwarderStatus(): Record<string, unknown> {
  if (!auditStatusProvider) return { enabled: false, reason: 'not initialized' };
  try {
    return auditStatusProvider();
  } catch {
    return { enabled: false, reason: 'status unavailable' };
  }
}

type CheckStatus = 'ok' | 'degraded' | 'down' | 'off';
interface Check { name: string; status: CheckStatus; detail: string }

const RANK: Record<Exclude<CheckStatus, 'off'>, number> = { ok: 0, degraded: 1, down: 2 };

/** The worst check status; `off` never counts (health/v1). */
export function overallStatus(checks: Check[]): 'ok' | 'degraded' | 'down' {
  let worst: 'ok' | 'degraded' | 'down' = 'ok';
  for (const c of checks) {
    if (c.status !== 'off' && RANK[c.status] > RANK[worst]) worst = c.status;
  }
  return worst;
}

function forwarderCheck(fwd: Record<string, unknown>): Check {
  if (fwd.enabled !== true) {
    return { name: 'audit_forwarder', status: 'off', detail: 'not configured' };
  }
  const lastError = typeof fwd.last_error === 'string' ? fwd.last_error : null;
  const errorAt = typeof fwd.last_error_at === 'string' ? fwd.last_error_at : '';
  const successAt = typeof fwd.last_success_at === 'string' ? fwd.last_success_at : '';
  const pending = Number(fwd.pending_buffer ?? 0) + Number(fwd.spool_files ?? 0);
  if (lastError && (!successAt || errorAt > successAt)) {
    return { name: 'audit_forwarder', status: 'degraded', detail: `last forward failed; ${pending} pending` };
  }
  return { name: 'audit_forwarder', status: 'ok', detail: successAt ? `last forward ok; ${pending} pending` : 'no forward yet' };
}

/**
 * GET /health and GET /economics/health: health/v1 (bulletproof-marketplace
 * contracts/health-v1.md). Postgres is required; the audit forwarder is optional. Built from
 * in-process state only: the route reaches no database (the database check reports the last
 * connection failure a query saw). 503 only when `down`. The older fields are kept.
 */
router.get('/health', (_req, res) => {
  const db = databaseHealth();
  const fwd = auditForwarderStatus();
  const checks: Check[] = [
    db.error
      ? { name: 'database', status: 'down', detail: db.error }
      : { name: 'database', status: 'ok', detail: 'no connection error seen' },
    forwarderCheck(fwd),
  ];
  const status = overallStatus(checks);
  res
    .status(status === 'down' ? 503 : 200)
    .set('Cache-Control', 'no-store')
    .json({
      service: 'agent-economics',
      timestamp: new Date().toISOString(),
      audit_forwarder: fwd,
      contract: 'health/v1',
      name: 'agent-economics',
      version: SERVICE_VERSION.replace(/^v/, ''),
      status,
      checks,
    });
});

export default router;
