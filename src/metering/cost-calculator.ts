// =============================================================================
// src/metering/cost-calculator.ts — Integer-cent pricing logic
// REQ-042: Cost computation in integer cents (no floating point)
//
// All rates are in cents per 1M tokens. We use BigInt multiplication
// before division to prevent intermediate overflow and maintain exact
// integer arithmetic. No floating point in any financial path.
// =============================================================================

import type { ModelPricing, PricingTier } from '../types.js';
import { getPricingTable } from './pricing-registry.js';

/**
 * A computed cost too large to record: the micro-cent total is beyond
 * Number.MAX_SAFE_INTEGER here, or cost_cents beyond the INTEGER cost_events
 * column (metering-engine.ts). POST /economics/events answers 400 for it.
 */
export class CostOutOfRangeError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = 'CostOutOfRangeError';
  }
}

/**
 * Pricing for a tier from the effective pricing table (built-in defaults,
 * then ECONOMICS_PRICING_FILE, then PRICING_<TIER>_* env overrides).
 * Throws for a tier that is not in the table.
 */
export function getPricing(tier: PricingTier): ModelPricing {
  const pricing = getPricingTable()[tier];
  if (!pricing) {
    throw new Error(`Unknown pricing tier: ${tier}`);
  }
  return { ...pricing };
}

/**
 * Compute EXACT cost in micro-cents (1 cent = 1_000_000 micro-cents).
 *
 * This is the authoritative figure. Nothing is rounded or floored here, which
 * is the whole point: computeCostCents() below truncates, and truncating each
 * event individually silently destroyed every sub-cent charge: a haiku call at
 * 0.255 cents or an ElevenLabs call at 0.195 cents recorded exactly 0.
 *
 * Aggregate by summing micro-cents and dividing ONCE at the end. Summing
 * already-floored cents is what loses the money.
 *
 * Uses BigInt for exact integer arithmetic; components are summed before any
 * conversion so no intermediate precision is lost.
 */
export function computeCostMicroCents(
  input_tokens: number,
  output_tokens: number,
  cache_read_tokens: number,
  pricing: ModelPricing,
): number {
  // Validate inputs are non-negative integers
  if (input_tokens < 0 || output_tokens < 0 || cache_read_tokens < 0) {
    throw new Error('Token counts must be non-negative');
  }
  if (
    !Number.isInteger(input_tokens) ||
    !Number.isInteger(output_tokens) ||
    !Number.isInteger(cache_read_tokens)
  ) {
    throw new Error('Token counts must be integers');
  }

  // BigInt arithmetic for exact integer math — no floating point
  const inputCost =
    BigInt(input_tokens) * BigInt(pricing.input_cents_per_million);
  const outputCost =
    BigInt(output_tokens) * BigInt(pricing.output_cents_per_million);
  const cacheCost =
    BigInt(cache_read_tokens) * BigInt(pricing.cache_read_cents_per_million);

  const totalMicroCents = inputCost + outputCost + cacheCost;

  const result = Number(totalMicroCents);
  if (!Number.isSafeInteger(result)) {
    // A RangeError subclass so the events route answers 400, as for any cost
    // beyond the cost_cents column (this total is far above that limit).
    throw new CostOutOfRangeError(
      `Cost overflow: ${totalMicroCents} micro-cents exceeds safe integer range`,
    );
  }
  return result;
}

/**
 * Compute cost in integer cents for an LLM call.
 *
 * LOSSY BY DEFINITION — floors to whole cents, so any call under 1 cent returns
 * 0. Retained because cost_events.cost_cents, the cost estimates and the
 * anomaly baseline still use it. For anything that sums, use
 * computeCostMicroCents() instead; see migration 009.
 *
 * Formula: cost_cents = floor(micro_cents / 1_000_000)
 *
 * Example: Sonnet, 5000 input, 2000 output, 1000 cache
 *   input:  5000 * 200 = 1_000_000
 *   output: 2000 * 1000 = 2_000_000
 *   cache:  1000 * 20 = 20_000
 *   Total micro-cents: 3_020_000
 *   Total cents: 3_020_000 / 1_000_000 = 3 (floor)
 */
export function computeCostCents(
  input_tokens: number,
  output_tokens: number,
  cache_read_tokens: number,
  pricing: ModelPricing,
): number {
  const micro = computeCostMicroCents(
    input_tokens,
    output_tokens,
    cache_read_tokens,
    pricing,
  );
  return Math.floor(micro / 1_000_000);
}

/**
 * Whole cents in a sum of micro-cent amounts (as Postgres returns them, in text):
 * added up exactly, rounded down once.
 */
export function wholeCents(microCents: string[]): number {
  return Number(microCents.reduce((sum, m) => sum + BigInt(m), 0n) / 1_000_000n);
}

/**
 * Estimate cost for a planned call (before execution).
 * Uses the same integer-cent arithmetic as computeCostCents.
 */
export function estimateCostCents(
  estimated_input_tokens: number,
  estimated_output_tokens: number,
  tier: PricingTier,
): number {
  const pricing = getPricing(tier);
  return computeCostCents(estimated_input_tokens, estimated_output_tokens, 0, pricing);
}

/**
 * Compute cache savings in integer cents.
 * Savings = what it would have cost at the given tier minus zero (cache hit).
 */
export function computeCacheSavingsCents(
  tokens_saved: number,
  tier: PricingTier,
  tokenType: 'input' | 'output' = 'input',
): number {
  if (tokens_saved < 0) {
    throw new Error('tokens_saved must be non-negative');
  }
  if (!Number.isInteger(tokens_saved)) {
    throw new Error('tokens_saved must be an integer');
  }

  const pricing = getPricing(tier);
  const rate =
    tokenType === 'input'
      ? pricing.input_cents_per_million
      : pricing.output_cents_per_million;

  const savingsMicroCents = BigInt(tokens_saved) * BigInt(rate);
  const result = Number(savingsMicroCents / BigInt(1_000_000));

  if (!Number.isSafeInteger(result)) {
    throw new Error(
      `Cache savings overflow: ${savingsMicroCents / BigInt(1_000_000)} cents exceeds safe integer range`,
    );
  }
  return result;
}
