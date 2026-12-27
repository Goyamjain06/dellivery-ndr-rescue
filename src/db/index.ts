import { mkdirSync } from "node:fs";
import pg from "pg";
import { SCHEMA_SQL } from "./schema.js";

/** Minimal SQL interface shared by real Postgres and embedded PGlite (same dialect, same SQL). */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  readonly kind: "postgres" | "pglite";
}

class PgDb implements Db {
  readonly kind = "postgres" as const;
  constructor(private pool: pg.Pool) {}
  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query(sql, params as unknown[]);
    return res.rows as T[];
  }
  async exec(sql: string) {
    await this.pool.query(sql);
  }
  async close() {
    await this.pool.end();
  }
}

class PgliteDb implements Db {
  readonly kind = "pglite" as const;
  constructor(private db: import("@electric-sql/pglite").PGlite) {}
  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.db.query<T>(sql, params as unknown[]);
    return res.rows;
  }
  async exec(sql: string) {
    await this.db.exec(sql);
  }
  async close() {
    await this.db.close();
  }
}

/**
 * DATABASE_URL set -> Postgres (production). Otherwise embedded Postgres via PGlite,
 * persisted to dataDir, or in memory when dataDir is "memory://" (tests, eval).
 */
export async function openDb(opts: { databaseUrl?: string; dataDir?: string }): Promise<Db> {
  let db: Db;
  if (opts.databaseUrl) {
    const pool = new pg.Pool({
      connectionString: opts.databaseUrl,
      max: 10,
      ssl: /sslmode=require|neon\.tech|render\.com|supabase/.test(opts.databaseUrl) ? { rejectUnauthorized: false } : undefined,
    });
    db = new PgDb(pool);
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const dir = opts.dataDir ?? "memory://";
    if (!dir.startsWith("memory://")) mkdirSync(dir, { recursive: true });
    db = new PgliteDb(new PGlite(dir));
  }
  await db.exec(SCHEMA_SQL);
  return db;
}
