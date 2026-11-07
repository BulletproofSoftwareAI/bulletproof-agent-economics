// =============================================================================
// migration-010.test.ts — routed_tier accepts custom tiers, rejects bad names
//
// Migration 007 pinned cost_events.routed_tier to a fixed allowlist; 010
// replaces it with a name-shape CHECK so tiers added through
// ECONOMICS_PRICING_FILE can be stored. Same two-tier approach as
// migration-008.test.ts (CI has no live Postgres):
//   1. Static (always runs): 010 exists, drops the 007 constraint, and adds a
//      regex CHECK identical to TIER_NAME_PATTERN, the rule the API enforces.
//      The regex is evaluated against custom and invalid tier names, and no
//      later migration re-pins an allowlist.
//   2. Live-PG (guarded): only when TEST_DATABASE_URL is set, apply every
//      migration in order inside a throwaway schema, re-apply 010, and insert
//      custom tiers (accepted) and invalid ones (rejected by the CHECK).
// =============================================================================

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { TIER_NAME_PATTERN } from '../pricing-registry.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
// src/metering/__tests__ -> repo root is three levels up.
const MIGRATIONS_DIR = resolve(__dirname, '..', '..', '..', 'migrations');
const MIGRATION_010 = '010_open_routed_tier.sql';

// Same ordering rule as src/run-migrations.ts.
const migrationFiles = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
const sql010 = readFileSync(resolve(MIGRATIONS_DIR, MIGRATION_010), 'utf-8');
const normalized = sql010.replace(/\s+/g, ' ').trim();

const CUSTOM_TIERS = ['my-local-model', 'qwen3.6.35b_a3b', 'example-provider-large', 'sonnet', 'edge-tts', 'a'.repeat(50)];
const INVALID_TIERS = ['Bad Tier!', 'UPPER', '-leadingdash', '.dot', 'a'.repeat(51), 'tier;drop', ''];

function checkRegex(): string {
  const m = normalized.match(
    /ADD CONSTRAINT cost_events_routed_tier_check CHECK \(routed_tier ~ '([^']+)'\)/i,
  );
  expect(m, 'migration 010 must add a regex CHECK on routed_tier').not.toBeNull();
  return m![1];
}

describe('migration 010_open_routed_tier.sql — static validation', () => {
  it('is in the migration set and runs after 007', () => {
    expect(migrationFiles).toContain(MIGRATION_010);
    expect(migrationFiles.indexOf(MIGRATION_010)).toBeGreaterThan(
      migrationFiles.indexOf('007_router_tiers.sql'),
    );
  });

  it('drops the 007 allowlist constraint idempotently', () => {
    expect(normalized).toMatch(
      /ALTER TABLE cost_events DROP CONSTRAINT IF EXISTS cost_events_routed_tier_check;/i,
    );
  });

  it('replaces it with a name-shape CHECK, not an allowlist', () => {
    checkRegex();
    expect(/routed_tier\s+IN\s*\(/i.test(normalized)).toBe(false);
  });

  it('uses exactly the API tier-name rule (TIER_NAME_PATTERN)', () => {
    expect(checkRegex()).toBe(TIER_NAME_PATTERN.source);
  });

  it('accepts custom tiers and rejects invalid names', () => {
    const re = new RegExp(checkRegex());
    for (const tier of CUSTOM_TIERS) expect(re.test(tier), tier).toBe(true);
    for (const tier of INVALID_TIERS) expect(re.test(tier), JSON.stringify(tier)).toBe(false);
  });

  it('is the last migration to set the routed_tier constraint', () => {
    const setters = migrationFiles.filter((f) =>
      /ADD CONSTRAINT\s+cost_events_routed_tier_check/i.test(
        readFileSync(resolve(MIGRATIONS_DIR, f), 'utf-8'),
      ),
    );
    expect(setters[setters.length - 1]).toBe(MIGRATION_010);
  });
});

// -----------------------------------------------------------------------------
// Live-PG — env-gated. Point TEST_DATABASE_URL at a disposable Postgres (13+).
// Everything happens in a new schema that is dropped afterwards; no existing
// table is touched. Run with:
//   TEST_DATABASE_URL=postgresql://... npm test -- migration-010
// -----------------------------------------------------------------------------

const LIVE_DB = process.env.TEST_DATABASE_URL;

describe('migration 010_open_routed_tier.sql — live-PG (env-gated)', () => {
  const maybeIt = LIVE_DB ? it : it.skip;

  maybeIt(
    'after 001–010, custom tiers insert, invalid tiers are rejected, 010 re-applies cleanly',
    async () => {
      const pgModule = await import('pg');
      const { Pool } = pgModule.default;
      const pool = new Pool({ connectionString: LIVE_DB, max: 1 });
      const schema = `mig010_test_${randomBytes(6).toString('hex')}`;
      const client = await pool.connect();
      try {
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET search_path TO ${schema}`);
        for (const file of migrationFiles) {
          await client.query(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf-8'));
        }
        // Idempotent: a second run of 010 must succeed.
        await client.query(sql010);

        const insert = (tier: string | null) =>
          client.query(
            `INSERT INTO cost_events (event_type, agent_id, session_id, project_id, model, routed_tier)
             VALUES ('llm_call', 'a', 's', 'p', 'm', $1)`,
            [tier],
          );

        for (const tier of [...CUSTOM_TIERS, null]) {
          await expect(insert(tier), String(tier)).resolves.toBeDefined();
        }
        for (const tier of INVALID_TIERS) {
          // Over 50 chars the VARCHAR(50) column (007) refuses it before the CHECK.
          const reason = tier.length > 50 ? /value too long/ : /cost_events_routed_tier_check/;
          await expect(insert(tier), JSON.stringify(tier)).rejects.toThrow(reason);
        }

        const { rows } = await client.query<{ def: string }>(
          `SELECT pg_get_constraintdef(c.oid) AS def
             FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
            WHERE c.conname = 'cost_events_routed_tier_check' AND n.nspname = $1`,
          [schema],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].def).toContain(TIER_NAME_PATTERN.source);
      } finally {
        await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
        client.release();
        await pool.end();
      }
    },
  );

  if (!LIVE_DB) {
    it.skip('live-PG check skipped: set TEST_DATABASE_URL to run it', () => {
      /* documented env-gated skip, same pattern as migration-008 */
    });
  }
});
