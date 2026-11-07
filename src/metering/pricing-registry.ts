// =============================================================================
// src/metering/pricing-registry.ts — data-driven model pricing table
//
// The effective pricing table is built from three layers, later wins:
//
//   1. Built-in defaults: MODEL_PRICING in src/types.ts (vendor list prices,
//      with the date each was verified in a comment).
//   2. An optional JSON pricing file named by ECONOMICS_PRICING_FILE. It can
//      change any built-in tier and ADD new tiers for models this codebase
//      has never heard of. See docs/PRICING.md and pricing.example.json.
//   3. Per-tier environment overrides PRICING_<TIER>_INPUT / _OUTPUT / _CACHE
//      (tier upper-cased, every non-alphanumeric character replaced by `_`,
//      e.g. `gemini-flash` -> PRICING_GEMINI_FLASH_INPUT). These work for
//      file-defined tiers too.
//
// All rates are integer cents per 1M units (tokens, or the unit convention
// documented on the tier). The table is validated once and cached; a bad file
// or override throws at startup rather than mispricing events later.
// =============================================================================

import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { config } from '../config.js';
import { MODEL_PRICING, type ModelPricing, type PricingTier } from '../types.js';

/** Allowed tier names. Mirrors the cost_events.routed_tier CHECK (migration 010). */
export const TIER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,49}$/;

const rate = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const pricingEntrySchema = z
  .object({
    model_id: z.string().min(1).max(200).optional(),
    input_cents_per_million: rate.optional(),
    output_cents_per_million: rate.optional(),
    cache_read_cents_per_million: rate.optional(),
  })
  .strict();

const pricingFileSchema = z
  .object({
    $comment: z.string().optional(),
    tiers: z.record(z.string(), pricingEntrySchema),
  })
  .strict();

export type PricingFile = z.infer<typeof pricingFileSchema>;
export type PricingTable = Readonly<Record<string, Readonly<ModelPricing>>>;

export interface LoadPricingOptions {
  /** Path of the JSON pricing file. Default: config.pricingFile (ECONOMICS_PRICING_FILE). Empty = none. */
  pricingFile?: string;
  /** Environment to read PRICING_<TIER>_* overrides from. Default: the process environment. */
  env?: Record<string, string | undefined>;
}

/** `gemini-flash` -> `GEMINI_FLASH`. */
export function tierEnvKey(tier: string): string {
  return tier.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function parseOverride(name: string, raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid pricing override ${name}=${raw}: expected a non-negative integer (cents per 1M units)`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Invalid pricing override ${name}: value exceeds the safe integer range`);
  }
  return value;
}

function readPricingFile(path: string): PricingFile {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`ECONOMICS_PRICING_FILE could not be read (${path}): ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`ECONOMICS_PRICING_FILE is not valid JSON (${path}): ${(err as Error).message}`);
  }
  const result = pricingFileSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new Error(`ECONOMICS_PRICING_FILE is invalid (${path}): ${issues}`);
  }
  return result.data;
}

/**
 * Builds the effective pricing table (defaults -> file -> env). Pure apart
 * from reading the file; does not touch the module cache.
 */
export function loadPricingTable(opts: LoadPricingOptions = {}): PricingTable {
  const env = opts.env ?? process.env;
  const pricingFile = opts.pricingFile ?? config.pricingFile;

  const table: Record<string, ModelPricing> = {};
  for (const [tier, pricing] of Object.entries(MODEL_PRICING)) {
    table[tier] = { ...pricing };
  }

  if (pricingFile) {
    const file = readPricingFile(pricingFile);
    for (const [tier, entry] of Object.entries(file.tiers)) {
      if (!TIER_NAME_PATTERN.test(tier)) {
        throw new Error(
          `ECONOMICS_PRICING_FILE tier name "${tier}" is invalid: use lowercase letters, digits, '.', '_' or '-' (max 50 chars)`,
        );
      }
      const base = table[tier];
      if (!base && entry.input_cents_per_million === undefined) {
        throw new Error(
          `ECONOMICS_PRICING_FILE defines new tier "${tier}" without input_cents_per_million`,
        );
      }
      table[tier] = {
        model_id: entry.model_id ?? base?.model_id ?? tier,
        tier,
        input_cents_per_million: entry.input_cents_per_million ?? base?.input_cents_per_million ?? 0,
        output_cents_per_million: entry.output_cents_per_million ?? base?.output_cents_per_million ?? 0,
        cache_read_cents_per_million:
          entry.cache_read_cents_per_million ?? base?.cache_read_cents_per_million ?? 0,
      };
    }
  }

  for (const [tier, pricing] of Object.entries(table)) {
    const key = tierEnvKey(tier);
    const fields: Array<[string, keyof ModelPricing]> = [
      ['INPUT', 'input_cents_per_million'],
      ['OUTPUT', 'output_cents_per_million'],
      ['CACHE', 'cache_read_cents_per_million'],
    ];
    for (const [suffix, field] of fields) {
      const name = `PRICING_${key}_${suffix}`;
      const raw = env[name];
      if (raw !== undefined && raw !== '') {
        (pricing as unknown as Record<string, number>)[field] = parseOverride(name, raw);
      }
    }
  }

  for (const pricing of Object.values(table)) Object.freeze(pricing);
  return Object.freeze(table);
}

let cached: PricingTable | null = null;

/** The effective pricing table for this process (built once, then cached). */
export function getPricingTable(): PricingTable {
  if (!cached) cached = loadPricingTable();
  return cached;
}

/** Drops the cached table so the next lookup re-reads file + env. Tests and reload hooks. */
export function resetPricingTable(): void {
  cached = null;
}

export function isKnownTier(tier: unknown): tier is PricingTier {
  return typeof tier === 'string' && Object.prototype.hasOwnProperty.call(getPricingTable(), tier);
}

export function knownTiers(): string[] {
  return Object.keys(getPricingTable());
}
