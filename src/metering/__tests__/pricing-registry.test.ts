// =============================================================================
// Data-driven pricing table: built-in defaults -> ECONOMICS_PRICING_FILE -> env.
// =============================================================================

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MODEL_PRICING } from '../../types.js';
import { loadPricingTable, tierEnvKey, TIER_NAME_PATTERN } from '../pricing-registry.js';
import { computeCostMicroCents } from '../cost-calculator.js';

let dir: string;

function writeJson(name: string, body: unknown): string {
  const p = join(dir, name);
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  return p;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ae-pricing-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('loadPricingTable', () => {
  it('with no file and no overrides equals the built-in defaults', () => {
    const table = loadPricingTable({ pricingFile: '', env: {} });
    expect(Object.keys(table).sort()).toEqual(Object.keys(MODEL_PRICING).sort());
    for (const [tier, pricing] of Object.entries(MODEL_PRICING)) {
      expect(table[tier]).toEqual(pricing);
    }
  });

  it('keeps the corrected Sonnet default ($2 / $10 per MTok)', () => {
    const table = loadPricingTable({ pricingFile: '', env: {} });
    expect(table.sonnet.input_cents_per_million).toBe(200);
    expect(table.sonnet.output_cents_per_million).toBe(1000);
  });

  it('a pricing file can change a built-in tier and add a brand-new tier', () => {
    const file = writeJson('pricing.json', {
      tiers: {
        sonnet: { input_cents_per_million: 300 },
        'acme-large-v2': {
          model_id: 'acme/large-v2',
          input_cents_per_million: 150,
          output_cents_per_million: 600,
        },
      },
    });
    const table = loadPricingTable({ pricingFile: file, env: {} });
    // Partial override keeps the unspecified fields.
    expect(table.sonnet.input_cents_per_million).toBe(300);
    expect(table.sonnet.output_cents_per_million).toBe(1000);
    expect(table.sonnet.model_id).toBe(MODEL_PRICING.sonnet.model_id);
    // New tier: missing fields default to 0, tier/model ids are set.
    expect(table['acme-large-v2']).toEqual({
      model_id: 'acme/large-v2',
      tier: 'acme-large-v2',
      input_cents_per_million: 150,
      output_cents_per_million: 600,
      cache_read_cents_per_million: 0,
    });
    // The new tier prices real events: 1M in + 1M out = 150 + 600 cents.
    expect(computeCostMicroCents(1_000_000, 1_000_000, 0, table['acme-large-v2'])).toBe(750 * 1_000_000);
  });

  it('env overrides win over the file, and work for file-defined tiers', () => {
    const file = writeJson('pricing.json', {
      tiers: { 'acme-large-v2': { input_cents_per_million: 150 } },
    });
    const table = loadPricingTable({
      pricingFile: file,
      env: {
        PRICING_ACME_LARGE_V2_INPUT: '175',
        PRICING_GEMINI_FLASH_OUTPUT: '45',
      },
    });
    expect(table['acme-large-v2'].input_cents_per_million).toBe(175);
    expect(table['gemini-flash'].output_cents_per_million).toBe(45);
  });

  it('maps tier names to env keys', () => {
    expect(tierEnvKey('gemini-flash')).toBe('GEMINI_FLASH');
    expect(tierEnvKey('nano-banana-pro')).toBe('NANO_BANANA_PRO');
    expect(tierEnvKey('acme.large_v2')).toBe('ACME_LARGE_V2');
  });

  it('returns a frozen table (no accidental runtime mutation)', () => {
    const table = loadPricingTable({ pricingFile: '', env: {} });
    expect(Object.isFrozen(table)).toBe(true);
    expect(Object.isFrozen(table.haiku)).toBe(true);
  });

  describe('fails loudly on bad input', () => {
    it('missing file', () => {
      expect(() => loadPricingTable({ pricingFile: join(dir, 'nope.json'), env: {} })).toThrow(
        /could not be read/,
      );
    });

    it('invalid JSON', () => {
      const file = writeJson('bad.json', '{ not json');
      expect(() => loadPricingTable({ pricingFile: file, env: {} })).toThrow(/not valid JSON/);
    });

    it('negative or fractional rates', () => {
      const neg = writeJson('neg.json', { tiers: { haiku: { input_cents_per_million: -1 } } });
      expect(() => loadPricingTable({ pricingFile: neg, env: {} })).toThrow(/invalid/);
      const frac = writeJson('frac.json', { tiers: { haiku: { input_cents_per_million: 1.5 } } });
      expect(() => loadPricingTable({ pricingFile: frac, env: {} })).toThrow(/invalid/);
    });

    it('unknown keys (typos) in an entry', () => {
      const file = writeJson('typo.json', { tiers: { haiku: { input_cents_per_milion: 5 } } });
      expect(() => loadPricingTable({ pricingFile: file, env: {} })).toThrow(/invalid/);
    });

    it('a new tier without an input rate', () => {
      const file = writeJson('noinput.json', { tiers: { 'acme-x': { output_cents_per_million: 5 } } });
      expect(() => loadPricingTable({ pricingFile: file, env: {} })).toThrow(/without input_cents_per_million/);
    });

    it('a tier name the database would reject', () => {
      const file = writeJson('name.json', { tiers: { 'Bad Tier!': { input_cents_per_million: 5 } } });
      expect(() => loadPricingTable({ pricingFile: file, env: {} })).toThrow(/tier name/);
      expect(TIER_NAME_PATTERN.test('Bad Tier!')).toBe(false);
      expect(TIER_NAME_PATTERN.test('acme-large-v2')).toBe(true);
    });

    it('a non-integer env override', () => {
      expect(() =>
        loadPricingTable({ pricingFile: '', env: { PRICING_HAIKU_INPUT: '100abc' } }),
      ).toThrow(/PRICING_HAIKU_INPUT/);
    });
  });
});
