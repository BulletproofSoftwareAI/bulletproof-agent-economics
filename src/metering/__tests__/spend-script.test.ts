// =============================================================================
// spend-script.test.ts — the scripts that keep the project spend and its part of
// a cent, run by a real Redis or Valkey. Runs only when TEST_REDIS_URL is set (a
// disposable server; no Postgres needed). Uses random ids and removes its keys.
// =============================================================================

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';

const LIVE_REDIS = process.env.TEST_REDIS_URL;
const MONTH = '2026-10';
vi.mock('../../database.js', () => ({ query: async () => ({ rows: [{ month: '2026-10' }] }) }));

describe.skipIf(!LIVE_REDIS)('project spend scripts, live Redis (env-gated)', () => {
  const id = randomBytes(6).toString('hex');
  let budget: typeof import('../../budget/budget-state.js');
  let redisModule: typeof import('../../redis.js');

  const keys = (project: string) => {
    const spent = budget.projectSpendKey(`${project}-${id}`, MONTH);
    return [spent, budget.spendRestKey(spent)];
  };
  // EVAL runs the fixed Lua text on the Redis server; no JavaScript is evaluated.
  const add = (project: string, microCents: number) =>
    redisModule.getRedis().eval(budget.ADD_SPEND_SCRIPT, 2, ...keys(project), microCents, 100);
  const state = (project: string) => redisModule.getRedis().mget(...keys(project));

  beforeAll(async () => {
    process.env.REDIS_URL = LIVE_REDIS;
    budget = await import('../../budget/budget-state.js');
    redisModule = await import('../../redis.js');
    await redisModule.getRedis().ping();
  });

  afterAll(async () => {
    const redis = redisModule.getRedis();
    await redis.del(...['sum', 'big', 'reset'].flatMap(keys));
    await redisModule.closeRedis();
  });

  it('adds up calls under one cent on top of a running counter', async () => {
    await redisModule.getRedis().set(keys('sum')[0], '500');
    await Promise.all(Array.from({ length: 199 }, () => add('sum', 255_000)));
    expect(await state('sum')).toEqual(['550', '745000']);
    await add('sum', 255_000);
    expect(await state('sum')).toEqual(['551', '0']);
    for (const key of keys('sum')) expect(await redisModule.getRedis().ttl(key)).toBeGreaterThan(90);
  });

  it('is exact for the largest cost an event can have', async () => {
    await add('big', 999_999);
    await add('big', 2_147_483_647_999_999);
    expect(await state('big')).toEqual(['2147483648', '999998']);
  });

  it('a reset and an event at the same time end as if one came after the other', async () => {
    const redis = redisModule.getRedis();
    await add('reset', 800_000);
    // The event is sent right after the first command of the reset.
    const send = redis.sendCommand;
    let event: Promise<unknown> | undefined;
    let first = true;
    redis.sendCommand = function (this: typeof redis, ...args: Parameters<typeof send>) {
      const sent = send.apply(this, args);
      if (first) {
        first = false;
        event = add('reset', 300_000);
      }
      return sent;
    } as typeof send;
    try {
      await budget.resetProjectBudgetSpend(`reset-${id}`);
      await event;
    } finally {
      redis.sendCommand = send;
    }
    expect(await state('reset')).toEqual(['0', '300000']);
  });
});
