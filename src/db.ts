import pg from 'pg';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(connectionString: string, max: number, connectTimeoutMs: number): Db {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: connectTimeoutMs });
  // Without a listener, a dropped idle connection (e.g. Postgres restart) kills the process.
  pool.on('error', (err) => console.error('idle postgres client error:', err.message));
  return pool;
}

/** Runs `fn` inside one READ COMMITTED transaction on a single connection. */
export async function withTransaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      broken = rollbackError as Error; // discard the connection instead of reusing it
    }
    throw err;
  } finally {
    client.release(broken);
  }
}
