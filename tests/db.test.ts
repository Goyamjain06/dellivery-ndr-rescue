import pg from "pg";
import { describe, expect, it } from "vitest";
import { poolConfig } from "../src/db/index.js";

/** What pg will really use, after it has merged the URL with the options. */
const effective = (url: string) => new pg.Client(poolConfig(url) as pg.ClientConfig) as pg.Client & { ssl: unknown };

describe("poolConfig", () => {
  it("uses verified TLS for a Neon pooled connection string", () => {
    const c = effective("postgresql://owner:p%40ss@ep-cool-name-123456-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require");
    expect(c.ssl).toEqual({ rejectUnauthorized: true });
    expect(c.host).toBe("ep-cool-name-123456-pooler.ap-southeast-1.aws.neon.tech");
    expect(c.database).toBe("neondb");
    expect(c.password).toBe("p@ss");
  });

  it("uses TLS for Neon even when sslmode is missing", () => {
    expect(effective("postgresql://o:p@ep-x-pooler.eu-central-1.aws.neon.tech/neondb").ssl).toEqual({ rejectUnauthorized: true });
  });

  it("encrypts without CA verification for sslmode=require on other hosts", () => {
    expect(effective("postgresql://o:p@db.example.com:6543/app?sslmode=require").ssl).toEqual({ rejectUnauthorized: false });
    expect(effective("postgresql://o:p@aws-0-ap-south-1.pooler.supabase.com:5432/postgres").ssl).toEqual({ rejectUnauthorized: false });
  });

  it("uses no TLS for a private host, and keeps unrelated URL parameters", () => {
    expect(effective("postgresql://o:p@dpg-abc-a/ndr").ssl).toBe(false);
    expect(effective("postgresql://o:p@localhost/ndr?sslmode=disable").ssl).toBe(false);
    expect(poolConfig("postgresql://o:p@localhost/ndr?sslmode=disable&application_name=ndr").connectionString).toBe(
      "postgresql://o:p@localhost/ndr?application_name=ndr",
    );
  });
});
