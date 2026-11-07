// =============================================================================
// AE-11 (T8, REQ-OBS-005): every auditBridge.emit call site is covered by the
// HTTP forwarder. The set of emitting files is pinned so a new call site (or a
// removed one) is a deliberate, reviewed change.
// =============================================================================

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const EXPECTED = [
  'budget-controller.ts',
  'cache-invalidation.ts',
  'chargeback-engine.ts',
  'cost-anomaly-detector.ts',
  'graceful-degradation.ts',
  'metering-engine.ts',
  'model-router.ts',
  'token-optimizer.ts',
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(p));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
      out.push(p);
    }
  }
  return out;
}

describe('AE-11 audit call sites', () => {
  const srcRoot = join(__dirname, '..', '..');
  const emitting = sourceFiles(srcRoot).filter((f) => readFileSync(f, 'utf8').includes('auditBridge.emit('));

  it('finds exactly the 8 known emitting files', () => {
    expect(emitting.map((f) => basename(f)).sort()).toEqual(EXPECTED);
  });

  it('each emitting file declares auditBridge: AuditBusBridge | null and imports the forwarder', () => {
    for (const f of emitting) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).toMatch(/auditBridge:\s*AuditBusBridge\s*\|\s*null/);
      expect(text, f).toContain("from '../audit/audit-bus-bridge.js'");
    }
  });
});
