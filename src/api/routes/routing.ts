// =============================================================================
// Routing decision endpoints
// REQ-047
// =============================================================================

import { Router } from 'express';
import { query } from '../../database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = Router();

// GET /economics/routing/history — Routing decision log
router.get('/routing/history', authMiddleware, async (req, res) => {
  try {
    const limit = Math.min(parseInt((req.query.limit as string) ?? '50', 10), 200);
    const result = await query(
      `SELECT agent_id, model, routed_tier, routing_signals,
              manual_override, override_by, created_at
       FROM cost_events
       WHERE routing_signals IS NOT NULL
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit],
    );
    res.json({ decisions: result.rows });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : (err as Error).message });
  }
});

export default router;
