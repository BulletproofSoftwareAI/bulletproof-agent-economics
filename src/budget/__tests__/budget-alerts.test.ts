// =============================================================================
// An alert goes out once per threshold and month, not on every request.
// Postgres is replaced by a set with the primary key of budget_alerts (migration
// 014); the real one is used in limits-live.test.ts.
// =============================================================================

import { beforeEach, describe, expect, it, vi } from 'vitest';

const claimed = new Set<string>();
let dbDown = false;
let project = { spent_cents: 0, cap_cents: 1000, pct_used: 0 };
let agent: Record<string, string> | null = null;

vi.mock('../../database.js', () => {
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (dbDown) throw new Error('connection refused');
    if (/INSERT INTO budget_alerts/.test(sql)) {
      const [scopeType, scopeId, period, cap, , thresholds] = params;
      const rows = (thresholds as number[])
        .filter((t) => {
          const key = [scopeType, scopeId, period, cap, t].join('|');
          return !claimed.has(key) && claimed.add(key);
        })
        .map((threshold_pct) => ({ threshold_pct }));
      return { rows, rowCount: rows.length };
    }
    return { rows: agent ? [agent] : [], rowCount: agent ? 1 : 0 };
  });
  return { query, transaction: vi.fn(async (fn: (client: unknown) => unknown) => fn({ query })) };
});
vi.mock('../budget-state.js', () => ({ getProjectBudget: vi.fn(async () => project) }));

const { BudgetController } = await import('../budget-controller.js');
const { config } = await import('../../config.js');
type Bridge = NonNullable<ConstructorParameters<typeof BudgetController>[0]>;

const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => new Response(null, { status: 202 }));
const sent = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
const spend = (cents: number, cap = 1000) => {
  project = { spent_cents: cents, cap_cents: cap, pct_used: Math.floor((cents * 100) / cap) };
};

let controller: InstanceType<typeof BudgetController>;
const emit = vi.fn();
const onBudgetUpdate = vi.fn();

beforeEach(() => {
  claimed.clear();
  dbDown = false;
  agent = null;
  spend(0);
  fetchMock.mockClear();
  emit.mockClear();
  onBudgetUpdate.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  config.eventRouterUrl = 'http://127.0.0.1:9';
  config.eventRouterToken = `EXAMPLE-${Date.now()}`;
  controller = new BudgetController({ emit } as unknown as Bridge);
  controller.onBudgetUpdate(onBudgetUpdate);
});

describe('project alerts', () => {
  it('sends one event per threshold, not one per request', async () => {
    spend(850);
    for (let i = 0; i < 5; i++) await controller.checkBudget('p');
    expect(sent().map((e) => [e.category, e.type, e.source, e.payload.threshold_pct])).toEqual([
      ['budget', 'threshold', 'agent-economics', 60],
      ['budget', 'threshold', 'agent-economics', 80],
    ]);
    expect(sent()[1].payload).toMatchObject({
      scope_type: 'project', scope_id: 'p', threshold_action: 'WARN', spent_cents: 850, cap_cents: 1000, pct_used: 85,
    });
    expect(emit).toHaveBeenCalledTimes(2);
    expect(onBudgetUpdate.mock.calls.filter(([u]) => u.threshold_action !== null)).toHaveLength(2);
    expect(onBudgetUpdate.mock.calls.filter(([u]) => u.threshold_action === null)).toHaveLength(5); // the figures go on

    spend(1000);
    await controller.checkBudget('p');
    await controller.checkBudget('p');
    expect(sent().slice(2).map((e) => e.payload.threshold_action)).toEqual(['THROTTLE', 'BLOCK']);
  });

  it('sends it once for requests at the same time', async () => {
    spend(650);
    await Promise.all(Array.from({ length: 20 }, () => controller.checkBudget('p')));
    expect(sent()).toHaveLength(1);
  });

  it('a new month and a changed cap have their own alerts', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-30T12:00:00Z'), toFake: ['Date'] });
    try {
      spend(650);
      await controller.checkBudget('p');
      vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
      await controller.checkBudget('p');
      spend(1300, 2000);
      await controller.checkBudget('p');
      expect(sent().map((e) => [e.payload.period, e.payload.cap_cents]))
        .toEqual([['2026-11', 1000], ['2026-12', 1000], ['2026-12', 2000]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends nothing below the first threshold or without a cap', async () => {
    spend(590);
    expect((await controller.checkBudget('p')).action).toBe('ALLOW');
    project = { spent_cents: 5000, cap_cents: 0, pct_used: 0 };
    expect((await controller.checkBudget('p')).action).toBe('ALLOW');
    expect(sent()).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
  });

  it('an alert that could not be stored is sent by the next request', async () => {
    spend(650);
    dbDown = true;
    await expect(controller.checkBudget('p')).rejects.toThrow('connection refused');
    expect(sent()).toEqual([]);
    dbDown = false;
    await controller.checkBudget('p');
    expect(sent()).toHaveLength(1);
  });

  it('logs every alert the Event Router did not take', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(new Response(null, { status: 500 }));
    spend(850);
    await controller.checkBudget('p');
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    expect(String(error.mock.calls[1][0])).toContain('budget.threshold: HTTP 500 (project "p", 80%');
    error.mockRestore();
    fetchMock.mockImplementation(async () => new Response(null, { status: 202 }));
  });
});

describe('arguments of checkBudget that 1.2.1 had', () => {
  // As a JavaScript caller sees it: no compiler in the way.
  const check = (...args: unknown[]) =>
    (controller.checkBudget as (...a: unknown[]) => Promise<{ action: string }>).apply(controller, args);

  it('refuses thresholds for one call instead of answering ALLOW without them', async () => {
    spend(500);
    await expect(check('p', 'a', 's', 'opus', { threshold_pause_pct: 50 })).rejects.toThrow(/BUDGET_THRESHOLD_.*_PAUSE_PCT/);
    await expect(check('p', undefined, undefined, undefined, { threshold_pause_pct: 50 })).rejects.toThrow(TypeError);
    expect(onBudgetUpdate).not.toHaveBeenCalled();
    expect(claimed.size).toBe(0);
  });

  it('refuses agent, session and tier, whose session cap is no longer checked', async () => {
    await expect(check('p', 'a', 's', 'opus')).rejects.toThrow(/takes the project id only/);
  });

  it('answers a call with the project id only', async () => {
    spend(1000);
    expect((await check('p')).action).toBe('BLOCK');
    expect((await check('p', undefined)).action).toBe('BLOCK');
  });
});

it('refuses a handler registered with onEvent, which would never see action BLOCK', async () => {
  const old = vi.fn();
  const register = controller.onEvent as unknown as (handler: unknown) => void; // as from JavaScript
  expect(() => register.call(controller, old)).toThrow(/replaced by onBudgetUpdate\(\).*threshold_action/);
  expect(() => register.call(controller, old)).toThrow(TypeError);
  spend(1000);
  await controller.checkBudget('p');
  expect(old).not.toHaveBeenCalled();
  expect(onBudgetUpdate).toHaveBeenCalled(); // the registered handler stays
});

describe('agent alerts', () => {
  it('sends one per threshold of the agent\'s limit, and none without a limit', async () => {
    await controller.checkAgentLimit('a');
    expect(sent()).toEqual([]);
    agent = { period: '2026-12', cap_cents: '100', spent_microcents: '91500000', reserved_microcents: '0' };
    await controller.checkAgentLimit('a');
    await controller.checkAgentLimit('a');
    expect(sent().map((e) => [e.payload.scope_type, e.payload.scope_id, e.payload.threshold_pct]))
      .toEqual([['agent', 'a', 60], ['agent', 'a', 80], ['agent', 'a', 90]]);
  });
});
