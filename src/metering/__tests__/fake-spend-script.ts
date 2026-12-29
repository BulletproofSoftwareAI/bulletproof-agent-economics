/**
 * What ADD_SPEND_SCRIPT (budget-state.ts) does, on a Map, for the in-memory Redis
 * stand-ins. The script itself runs on a real server in sub-cent-spend.test.ts.
 */
export function fakeAddSpend(
  store: Map<string, string>,
  spentKey: string,
  restKey: string,
  microCents: number,
  ttlSeconds: number,
  ttl?: Map<string, number>,
): void {
  const rest = Number(store.get(restKey) ?? '0') + microCents;
  const cents = Math.floor(rest / 1_000_000);
  store.set(spentKey, String(Number(store.get(spentKey) ?? '0') + cents));
  store.set(restKey, String(rest - cents * 1_000_000));
  ttl?.set(spentKey, ttlSeconds);
  ttl?.set(restKey, ttlSeconds);
}
