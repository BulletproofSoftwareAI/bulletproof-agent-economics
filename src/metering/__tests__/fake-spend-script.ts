import { createHash } from 'node:crypto';

/**
 * What ADD_SPEND_SCRIPT and RESET_SPEND_SCRIPT (budget-state.ts) do, on a Map, for the
 * in-memory Redis stand-ins. A stand-in cannot run the Lua, so it takes only the exact
 * texts it was written for. After a change to a script: run spend-script.test.ts with
 * TEST_REDIS_URL set, which runs it on a real server, make the function below do the
 * same, and only then put the new hash here.
 */
const ADD_SHA1 = 'a3e75ba5dcc48a2b2987a2734c192983598e0cc8';
const RESET_SHA1 = '8f3a0a178aa71dba7b204bbad5b2628fb4330e60';

function expectScript(script: string, sha1: string): void {
  const got = createHash('sha1').update(script).digest('hex');
  if (got !== sha1) throw new Error(`fake-spend-script.ts was not written for this script (sha1 ${got})`);
}

export function fakeAddSpend(
  script: string,
  store: Map<string, string>,
  spentKey: string,
  restKey: string,
  microCents: number,
  ttlSeconds: number,
  ttl?: Map<string, number>,
): void {
  expectScript(script, ADD_SHA1);
  const rest = Number(store.get(restKey) ?? '0') + microCents;
  const cents = Math.floor(rest / 1_000_000);
  store.set(spentKey, String(Number(store.get(spentKey) ?? '0') + cents));
  store.set(restKey, String(rest - cents * 1_000_000));
  ttl?.set(spentKey, ttlSeconds);
  ttl?.set(restKey, ttlSeconds);
}

export function fakeResetSpend(
  script: string,
  store: Map<string, string>,
  spentKey: string,
  restKey: string,
  ttlSeconds: number,
  ttl?: Map<string, number>,
): void {
  expectScript(script, RESET_SHA1);
  store.set(spentKey, '0');
  store.delete(restKey);
  ttl?.set(spentKey, ttlSeconds);
  ttl?.delete(restKey);
}
