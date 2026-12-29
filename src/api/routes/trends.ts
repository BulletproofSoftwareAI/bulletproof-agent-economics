// =============================================================================
// GET /economics/trends — Historical daily costs with forecast
// REQ-054: 90 days historical, forecasting with 7/14/30 day horizons
// =============================================================================

import { Router } from 'express';
import { query } from '../../database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = Router();

router.get('/trends', authMiddleware, async (req, res) => {
  try {
    const days = Math.min(parseInt((req.query.days as string) ?? '30', 10), 90);
    const projectId = req.query.project_id as string | undefined;

    let sql = `
      SELECT
        date_trunc('day', created_at)::date as date,
        div(SUM(cost_microcents), 1000000)::bigint as cost_cents,
        SUM(cost_microcents) as cost_microcents,
        COUNT(*) as events
      FROM cost_events
      WHERE created_at >= NOW() - $1::interval`;
    const params: unknown[] = [`${days} days`];

    if (projectId) {
      sql += ` AND project_id = $2`;
      params.push(projectId);
    }

    sql += ` GROUP BY 1 ORDER BY 1`;

    const result = await query<{ date: string; cost_cents: string; cost_microcents: string; events: string }>(
      sql, params,
    );

    const history = result.rows.map((r) => ({
      date: r.date,
      cost_cents: parseInt(r.cost_cents, 10),
      events: parseInt(r.events, 10),
    }));

    // Daily mean and standard deviation, from the exact cost of each day
    const forecast = computeForecast(result.rows.map((r) => BigInt(r.cost_microcents)));

    res.json({ history, forecast });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : (err as Error).message });
  }
});

function computeForecast(dailyMicroCents: bigint[]): {
  horizon_days: number;
  projected_total_cents: number;
  confidence_low_cents: number;
  confidence_high_cents: number;
  burn_rate_cents_per_day: number;
} {
  if (dailyMicroCents.length < 3) {
    return {
      horizon_days: 14,
      projected_total_cents: 0,
      confidence_low_cents: 0,
      confidence_high_cents: 0,
      burn_rate_cents_per_day: 0,
    };
  }

  const horizonDays = 14;
  const days = dailyMicroCents.length;
  const sum = dailyMicroCents.reduce((a, b) => a + b, 0n);
  const perDays = BigInt(days) * 1_000_000n;
  // Each figure is rounded down once: the whole cents, and what is left of the exact projection.
  const whole = Number((sum * BigInt(horizonDays)) / perDays);
  const rest = Number((sum * BigInt(horizonDays)) % perDays) / Number(perDays);

  // days^2 x the variance, as an integer: 0 for equal days
  const spread = BigInt(days) * dailyMicroCents.reduce((acc, c) => acc + c * c, 0n) - sum * sum;
  const band = (Math.sqrt(Number(spread)) * horizonDays) / Number(perDays);

  return {
    horizon_days: horizonDays,
    projected_total_cents: whole,
    confidence_low_cents: Math.max(0, whole + Math.floor(rest - band)),
    confidence_high_cents: whole + Math.floor(rest + band),
    burn_rate_cents_per_day: Number(sum / perDays),
  };
}

export default router;
