// =============================================================================
// Routing decisions: how much of the task description leaves the request.
//
// POST /economics/route receives prompt text as `taskDescription`. The routing
// decision used to be stored in cost_events.routing_signals and broadcast on the
// WebSocket with that text in full, and GET /economics/routing/history and
// GET /economics/live serve the stored row to every authenticated reader.
// The stored and broadcast copies now keep only the first 100 characters (what
// the dashboard Routing Feed shows); the caller still gets its own text back.
// Postgres is mocked; nothing here opens a network connection.
// =============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { randomBytes } from 'node:crypto';

const queryMock = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }));
vi.mock('../../database.js', () => ({
  query: (sql: string, params?: unknown[]) => queryMock(sql, params),
}));

const { ModelRouter } = await import('../model-router.js');

/** The routing_signals parameter of the single INSERT INTO cost_events. */
function storedSignals(): { raw: string; parsed: Record<string, unknown> } {
  const inserts = queryMock.mock.calls.filter(([sql]) => /INSERT INTO cost_events/.test(sql));
  expect(inserts).toHaveLength(1);
  const raw = (inserts[0][1] as unknown[])[3] as string;
  return { raw, parsed: JSON.parse(raw) as Record<string, unknown> };
}

function longPrompt() {
  const head = 'Summarise the attached incident notes for the weekly report. '.padEnd(100, 'x');
  const marker = `MARKER-${randomBytes(12).toString('hex')}`;
  return { head, marker, text: `${head} The database password is ${marker} and must not be shared.` };
}

beforeEach(() => {
  queryMock.mockClear();
});

describe('routing decision log: task description', () => {
  it('routeTask stores only the first 100 characters', async () => {
    const { head, marker, text } = longPrompt();
    expect(head).toHaveLength(100);

    await new ModelRouter().routeTask({ taskDescription: text, agentId: 'agent-1' });

    const { raw, parsed } = storedSignals();
    expect(raw).not.toContain(marker);
    expect(parsed.task_description).toBe(`${head}…`);
  });

  it('overrideRoute stores only the first 100 characters', async () => {
    const { head, marker, text } = longPrompt();

    await new ModelRouter().overrideRoute({
      agentId: 'agent-1', taskDescription: text, overrideTier: 'opus', overrideBy: 'admin-1', rationale: 'test',
    });

    const { raw, parsed } = storedSignals();
    expect(raw).not.toContain(marker);
    expect(parsed.task_description).toBe(`${head}…`);
  });

  it('the decision handed to WebSocket subscribers carries only the first 100 characters', async () => {
    const { head, marker, text } = longPrompt();
    const router = new ModelRouter();
    const seen: unknown[] = [];
    router.onDecision((decision) => seen.push(decision));

    await router.routeTask({ taskDescription: text, agentId: 'agent-1' });

    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0])).not.toContain(marker);
    expect((seen[0] as { signals_used: { task_description: string }; agent_id: string }).signals_used.task_description).toBe(`${head}…`);
    expect((seen[0] as { agent_id: string }).agent_id).toBe('agent-1');
  });

  it('a description of 100 characters or fewer is stored unchanged', async () => {
    const exact = 'y'.repeat(100);
    await new ModelRouter().routeTask({ taskDescription: exact, agentId: 'agent-1' });
    expect(storedSignals().parsed.task_description).toBe(exact);

    queryMock.mockClear();
    await new ModelRouter().routeTask({ taskDescription: 'fix a typo', agentId: 'agent-1' });
    expect(storedSignals().parsed.task_description).toBe('fix a typo');
  });

  it('does not cut a character in half (an unpaired surrogate is not valid jsonb)', async () => {
    const text = `${'z'.repeat(99)}\u{1F512} tail ${randomBytes(4).toString('hex')}`;
    await new ModelRouter().routeTask({ taskDescription: text, agentId: 'agent-1' });

    const stored = storedSignals().parsed.task_description as string;
    expect(stored).toBe(`${'z'.repeat(99)}\u{1F512}…`);
    expect(stored.isWellFormed()).toBe(true);
  });

  it('routing still reads the whole description, and the caller gets it back', async () => {
    // The explicit tier signal sits past character 100: it must still be honoured.
    const text = `${'Plan the system architecture for the new billing service. '.padEnd(120, 'x')} +haiku`;

    const decision = await new ModelRouter().routeTask({ taskDescription: text, agentId: 'agent-1' });

    expect(decision.model_tier).toBe('haiku');
    expect(decision.signals_used.task_description).toBe(text);
    expect((storedSignals().parsed.task_description as string)).toHaveLength(101);
  });
});
