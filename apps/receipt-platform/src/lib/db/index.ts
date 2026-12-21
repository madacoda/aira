import { Pool, types } from "pg";
import { getEnv } from "../env";

// Return PostgreSQL DATE (OID 1082) verbatim as "YYYY-MM-DD" so local JS Date timezone never shifts calendar dates
types.setTypeParser(1082, (val: string) => val);

// ponytail: keep node-postgres (pg) instead of bun:sql so the node:24-slim runner escape hatch works with zero code edits.
// ceiling: max 10 pool connections per app replica (fits PG max_connections=30). upgrade: add PgBouncer above 3 app replicas.

const g = globalThis as typeof globalThis & { __airaReceiptPool?: Pool };

export function getPool(databaseUrl?: string): Pool {
  if (databaseUrl) {
    return new Pool({
      connectionString: databaseUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  if (!g.__airaReceiptPool) {
    const env = getEnv();
    g.__airaReceiptPool = new Pool({
      connectionString: env.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return g.__airaReceiptPool;
}

export async function closePool(): Promise<void> {
  if (g.__airaReceiptPool) {
    await g.__airaReceiptPool.end();
    g.__airaReceiptPool = undefined;
  }
}
