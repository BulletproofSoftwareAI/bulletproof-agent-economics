// =============================================================================
// GET /economics/health — Health check + version
// E-4 (REQ-OBS-005): includes the audit forwarder status. Always HTTP 200.
// =============================================================================

import { readFileSync } from 'node:fs';
import { Router } from 'express';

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

router.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'agent-economics',
    version: SERVICE_VERSION,
    timestamp: new Date().toISOString(),
    audit_forwarder: auditForwarderStatus(),
  });
});

export default router;
