// =============================================================================
// Cost calculator tests — integer arithmetic correctness
// REQ-042: All cost values stored and computed as integer cents
// =============================================================================

import { describe, it, expect } from 'vitest';
import {
  computeCostCents,
  computeCostMicroCents,
  estimateCostCents,
  computeCacheSavingsCents,
  getPricing,
} from '../cost-calculator.js';
import { MODEL_PRICING } from '../../types.js';
import type { ModelTier } from '../../types.js';

describe('computeCostMicroCents (migration 009 — sub-cent spend must survive)', () => {
  // Sub-cent workloads that used to record $0.00. They are the regression bar.

  it('preserves a sub-cent haiku call that computeCostCents floors to 0', () => {
    // 750 in * 100 = 75_000 ; 360 out * 500 = 180_000 => 255_000 micro-cents
    const micro = computeCostMicroCents(750, 360, 0, MODEL_PRICING.haiku);
    expect(micro).toBe(255_000);
    // The legacy column still reads 0 — that is exactly the bug being contained.
    expect(computeCostCents(750, 360, 0, MODEL_PRICING.haiku)).toBe(0);
  });

  it('preserves a sub-cent ElevenLabs call', () => {
    // 650 chars * 300 = 195_000 micro-cents
    const micro = computeCostMicroCents(650, 0, 0, MODEL_PRICING.elevenlabs);
    expect(micro).toBe(195_000);
    expect(computeCostCents(650, 0, 0, MODEL_PRICING.elevenlabs)).toBe(0);
  });

  it('sums many sub-cent events into real money instead of zero', () => {
    // 90 haiku events that ALL recorded 0 cents each in production.
    const perEvent = computeCostMicroCents(750, 360, 0, MODEL_PRICING.haiku);
    const totalCents = (perEvent * 90) / 1_000_000;
    expect(totalCents).toBeCloseTo(22.95, 2); // ~23 cents, not $0.00
    // Summing the floored column instead loses all of it:
    expect(computeCostCents(750, 360, 0, MODEL_PRICING.haiku) * 90).toBe(0);
  });

  it('nano-banana-pro: one image is 13.4 cents, not floored away', () => {
    // Convention: 1 image = 1024 input tokens.
    const micro = computeCostMicroCents(1024, 0, 0, MODEL_PRICING['nano-banana-pro']);
    expect(micro / 1_000_000).toBeCloseTo(13.4, 1);
  });

  it('is exact — cents is always floor(micro / 1e6) for the same inputs', () => {
    const cases: Array<[number, number, number, ModelTier]> = [
      [5000, 2000, 1000, 'sonnet'],
      [10000, 5000, 2000, 'opus'],
      [1, 1, 1, 'haiku'],
      [999, 999, 999, 'sonnet'],
      [0, 0, 0, 'opus'],
    ];
    for (const [i, o, c, tier] of cases) {
      const micro = computeCostMicroCents(i, o, c, MODEL_PRICING[tier]);
      const cents = computeCostCents(i, o, c, MODEL_PRICING[tier]);
      expect(cents).toBe(Math.floor(micro / 1_000_000));
    }
  });

  it('rejects negative and non-integer token counts like its cents counterpart', () => {
    expect(() => computeCostMicroCents(-1, 0, 0, MODEL_PRICING.haiku)).toThrow(
      'Token counts must be non-negative',
    );
    expect(() => computeCostMicroCents(1.5, 0, 0, MODEL_PRICING.haiku)).toThrow(
      'Token counts must be integers',
    );
  });

  it('returns 0 for zero tokens', () => {
    expect(computeCostMicroCents(0, 0, 0, MODEL_PRICING.opus)).toBe(0);
  });
});

describe('computeCostCents', () => {
  it('computes Haiku cost correctly', () => {
    // 10,000 input * 100/1M  -> contributes 1_000_000 micro-cents
    // 5,000 output * 500/1M  -> contributes 2_500_000 micro-cents
    // 1,000 cache * 10/1M    -> contributes    10_000 micro-cents
    // Total micro-cents: 3_510_000 / 1M = 3 (BigInt floor)
    const cost = computeCostCents(10000, 5000, 1000, MODEL_PRICING.haiku);
    expect(cost).toBe(3);
  });

  it('computes Sonnet cost correctly', () => {
    // 5000 input * 200/1M = 1.0 -> contributes 1_000_000 micro-cents
    // 2000 output * 1000/1M = 2.0 -> contributes 2_000_000 micro-cents
    // 1000 cache * 20/1M = 0.02 -> contributes 20_000 micro-cents
    // Total micro-cents: 3_020_000 / 1_000_000 = 3 (BigInt floor)
    const cost = computeCostCents(5000, 2000, 1000, MODEL_PRICING.sonnet);
    expect(cost).toBe(3);
  });

  it('computes Opus cost correctly', () => {
    // 10,000 input * 500/1M  -> contributes  5_000_000 micro-cents
    // 5,000 output * 2500/1M -> contributes 12_500_000 micro-cents
    // 2,000 cache * 50/1M    -> contributes    100_000 micro-cents
    // Total micro-cents: 17_600_000 / 1M = 17 (BigInt floor)
    const cost = computeCostCents(10000, 5000, 2000, MODEL_PRICING.opus);
    expect(cost).toBe(17);
  });

  it('returns 0 for zero tokens', () => {
    const cost = computeCostCents(0, 0, 0, MODEL_PRICING.opus);
    expect(cost).toBe(0);
  });

  it('handles large token counts without overflow', () => {
    // 1M input tokens on Opus: 1_000_000 * 500 / 1_000_000 = 500 cents = $5
    const cost = computeCostCents(1_000_000, 0, 0, MODEL_PRICING.opus);
    expect(cost).toBe(500);
  });

  it('handles very large token counts (near-max)', () => {
    // 100M input tokens on Opus: 100_000_000 * 500 / 1_000_000 = 50,000 cents = $500
    const cost = computeCostCents(100_000_000, 0, 0, MODEL_PRICING.opus);
    expect(cost).toBe(50000);
  });

  it('floors fractional cents (no rounding up)', () => {
    // 1 input token on Haiku: 1 * 100 / 1_000_000 = 0.0001 cents -> 0
    const cost = computeCostCents(1, 0, 0, MODEL_PRICING.haiku);
    expect(cost).toBe(0);
  });

  it('sums components before dividing for maximum precision', () => {
    // 999 input * 200 = 199,800 micro-cents
    // 999 output * 1000 = 999,000 micro-cents
    // 999 cache * 20 = 19,980 micro-cents
    // Total: 1,218,780 / 1,000,000 = 1 (BigInt floor)
    const cost = computeCostCents(999, 999, 999, MODEL_PRICING.sonnet);
    expect(cost).toBe(1);
  });

  it('rejects negative token counts', () => {
    expect(() => computeCostCents(-1, 0, 0, MODEL_PRICING.haiku)).toThrow(
      'Token counts must be non-negative',
    );
  });

  it('rejects non-integer token counts', () => {
    expect(() => computeCostCents(1.5, 0, 0, MODEL_PRICING.haiku)).toThrow(
      'Token counts must be integers',
    );
  });

  it('produces consistent results regardless of call order', () => {
    const a = computeCostCents(5000, 2000, 1000, MODEL_PRICING.sonnet);
    const b = computeCostCents(5000, 2000, 1000, MODEL_PRICING.sonnet);
    const c = computeCostCents(5000, 2000, 1000, MODEL_PRICING.sonnet);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('returns integer (no decimal places)', () => {
    for (const tier of ['haiku', 'sonnet', 'opus'] as const) {
      const cost = computeCostCents(12345, 6789, 1111, MODEL_PRICING[tier]);
      expect(Number.isInteger(cost)).toBe(true);
    }
  });
});

describe('estimateCostCents', () => {
  it('estimates cost for planned call without cache tokens', () => {
    const cost = estimateCostCents(10000, 5000, 'sonnet');
    // 10000 * 200 = 2_000_000, 5000 * 1000 = 5_000_000, cache = 0
    // Total micro-cents: 7_000_000 / 1_000_000 = 7
    expect(cost).toBe(7);
  });

  it('works for all tiers', () => {
    const haiku = estimateCostCents(10000, 5000, 'haiku');
    const sonnet = estimateCostCents(10000, 5000, 'sonnet');
    const opus = estimateCostCents(10000, 5000, 'opus');
    // Haiku should be cheapest, Opus most expensive
    expect(haiku).toBeLessThan(sonnet);
    expect(sonnet).toBeLessThan(opus);
  });
});

describe('computeCacheSavingsCents', () => {
  it('computes input token savings', () => {
    // 10000 tokens saved on Opus input: 10000 * 500 / 1M = 5 cents
    const savings = computeCacheSavingsCents(10000, 'opus', 'input');
    expect(savings).toBe(5);
  });

  it('computes output token savings', () => {
    // 10000 tokens saved on Opus output: 10000 * 2500 / 1M = 25 cents
    const savings = computeCacheSavingsCents(10000, 'opus', 'output');
    expect(savings).toBe(25);
  });
});

describe('getPricing', () => {
  it('returns pricing for all tiers', () => {
    for (const tier of ['haiku', 'sonnet', 'opus'] as const) {
      const pricing = getPricing(tier);
      expect(pricing.tier).toBe(tier);
      expect(pricing.input_cents_per_million).toBeGreaterThan(0);
      expect(pricing.output_cents_per_million).toBeGreaterThan(0);
      expect(pricing.cache_read_cents_per_million).toBeGreaterThan(0);
    }
  });
});

describe('getPricing — new router tiers (REQ-057)', () => {
  const newTiers: ModelTier[] = ['fable', 'ollama-local', 'codex', 'agy', 'veo', 'edge-tts'];

  it.each(newTiers)('returns a valid ModelPricing for %s', (tier) => {
    const pricing = getPricing(tier);
    expect(pricing.model_id).toBeDefined();
    expect(pricing.tier).toBe(tier);
    expect(pricing.input_cents_per_million).toBeGreaterThanOrEqual(0);
    expect(pricing.output_cents_per_million).toBeGreaterThanOrEqual(0);
  });

  it('ollama-local, codex, agy, edge-tts are zero-cost (external quota / local, not billed per-token)', () => {
    for (const tier of ['ollama-local', 'codex', 'agy', 'edge-tts'] as ModelTier[]) {
      const pricing = getPricing(tier);
      expect(pricing.input_cents_per_million).toBe(0);
      expect(pricing.output_cents_per_million).toBe(0);
    }
  });
});
