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
 * Pool settings for a hosted Postgres URL, direct or through a transaction pooler (Neon's
 * "-pooler" host, PgBouncer). That is safe here because the app uses no session state:
 * no named prepared statements, no SET, no multi-query transactions.
 *
 * TLS is set here and sslmode is removed from the URL, because pg lets the URL override `ssl`.
 */
export function poolConfig(databaseUrl: string): pg.PoolConfig {
  const host = databaseUrl.match(/^[a-z]+:\/\/(?:.*@)?([^:/?]+)/i)?.[1]?.toLowerCase() ?? "";
  const sslmode = databaseUrl.match(/[?&]sslmode=([a-z-]+)/i)?.[1]?.toLowerCase();
  const [base, query = ""] = databaseUrl.split(/\?(?=[^?]*$)/);
  const params = query.split("&").filter((p) => p && !/^(sslmode|channel_binding)=/i.test(p));

  let ssl: pg.PoolConfig["ssl"];
  if (sslmode === "disable") ssl = false;
  else if (host.endsWith(".neon.tech") || sslmode === "verify-full" || sslmode === "verify-ca") ssl = { rejectUnauthorized: true };
  // sslmode=require means "encrypt" in libpq; some hosts use a private CA that Node can't verify.
  else if (sslmode === "require" || /\.(render|supabase)\.com$|\.supabase\.co$/.test(host)) ssl = { rejectUnauthorized: false };

  return {
    connectionString: params.length ? `${base}?${params.join("&")}` : base,
    ssl,
    max: 5, // two instances overlap during a deploy, and free poolers allow few connections
    connectionTimeoutMillis: 15_000, // a serverless database may need to wake up
    idleTimeoutMillis: 30_000,
    keepAlive: true,
  };
}

/**
 * DATABASE_URL set -> Postgres (production). Otherwise embedded Postgres via PGlite,
 * persisted to dataDir, or in memory when dataDir is "memory://" (tests, eval).
 */
export async function openDb(opts: { databaseUrl?: string; dataDir?: string }): Promise<Db> {
  let db: Db;
  if (opts.databaseUrl) {
    const pool = new pg.Pool(poolConfig(opts.databaseUrl));
    // The server closes idle connections (Neon does when it scales to zero). Without a listener
    // that "error" event would crash the process; the pool opens a new connection by itself.
    pool.on("error", (err) => console.warn(`idle database connection closed: ${err.message}`));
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
