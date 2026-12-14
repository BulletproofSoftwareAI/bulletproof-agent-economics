// =============================================================================
// src/database.ts — PostgreSQL connection pool
// =============================================================================

import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;

let pool: pg.Pool | null = null;

/**
 * The last connection-level database failure, for GET /health (health/v1): a pg error
 * code or a Node system error code, never a message (messages can name the host). Cleared
 * by the next query that succeeds. SQL errors caused by a request (a constraint, a type)
 * are not connection failures and are not recorded.
 */
let lastConnectionError: string | null = null;

const CONNECTION_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'EPIPE',
]);

/** The code to record when `err` means the database cannot be reached, else null. */
export function connectionErrorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string') {
    // SQLSTATE class 08 (connection exception), 57P (operator intervention: shutdown,
    // crash), 53300 (too many connections), and Node's socket errors.
    if (code.startsWith('08') || code.startsWith('57P') || code === '53300' || CONNECTION_CODES.has(code)) {
      return code;
    }
    return null;
  }
  const message = err instanceof Error ? err.message : '';
  if (/connection terminated|timeout exceeded when trying to connect/i.test(message)) {
    return err instanceof Error ? err.name : 'Error';
  }
  return null;
}

export function noteDatabaseError(err: unknown): void {
  const code = connectionErrorCode(err);
  if (code) lastConnectionError = code;
}

export function noteDatabaseSuccess(): void {
  lastConnectionError = null;
}

export function databaseHealth(): { error: string | null } {
  return { error: lastConnectionError };
}

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: config.databaseUrl,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });

    pool.on('error', (err) => {
      noteDatabaseError(err);
      console.error('[database] Unexpected pool error:', err.message);
    });
  }
  return pool;
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> {
  const p = getPool();
  try {
    const result = await p.query<T>(text, params);
    noteDatabaseSuccess();
    return result;
  } catch (err) {
    noteDatabaseError(err);
    throw err;
  }
}

export async function transaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const p = getPool();
  let client: pg.PoolClient;
  try {
    client = await p.connect();
  } catch (err) {
    noteDatabaseError(err);
    throw err;
  }
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    noteDatabaseSuccess();
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
