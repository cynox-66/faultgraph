/**
 * Thin adapter from a Neon DATABASE_URL to the store module's `Sql` interface.
 *
 * The package is imported statically so the Vercel bundler traces it into the function.
 */
import { neon } from '@neondatabase/serverless';
import type { Sql } from './store.js';

type NeonQueryFn = {
  (text: string, params?: readonly unknown[]): Promise<Array<Record<string, unknown>>>;
  query?: (text: string, params?: readonly unknown[]) => Promise<Array<Record<string, unknown>>>;
};

/**
 * Create a Sql function over Neon's HTTP driver, the right fit for short-lived
 * hosted functions (no TCP pool to manage). Never logs the connection string.
 */
export async function createNeonSql(databaseUrl: string): Promise<Sql> {
  if (!databaseUrl || !databaseUrl.startsWith('postgres')) {
    throw new Error('DATABASE_URL is missing or not a Postgres connection string.');
  }
  const q = neon(databaseUrl) as unknown as NeonQueryFn;
  return async (text, params = []) => {
    if (typeof q.query === 'function') {
      return q.query(text, params);
    }
    return q(text, params);
  };
}
