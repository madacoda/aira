import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "pg";

const ADVISORY_LOCK_KEY = 84729104;

export async function runMigrations(
  databaseUrl: string,
  migrationsDir = resolve(process.cwd(), "src/lib/db/migrations"),
): Promise<{ applied: string[]; skipped: string[] }> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    await client.query("SELECT pg_advisory_lock($1)", [ADVISORY_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS _schema_migrations (
        name       TEXT PRIMARY KEY,
        sha256     CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    const existingRes = await client.query<{ name: string; sha256: string }>(
      "SELECT name, sha256 FROM _schema_migrations",
    );
    const existing = new Map(existingRes.rows.map((r) => [r.name, r.sha256.trim()]));

    for (const file of files) {
      const sqlText = await readFile(join(migrationsDir, file), "utf8");
      const hash = createHash("sha256").update(sqlText, "utf8").digest("hex");

      const prevHash = existing.get(file);
      if (prevHash) {
        if (prevHash !== hash) {
          throw new Error(
            `Migration checksum drift detected for ${file}: expected ${prevHash}, got ${hash}. Never edit applied migrations.`,
          );
        }
        skipped.push(file);
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sqlText);
        await client.query("INSERT INTO _schema_migrations (name, sha256) VALUES ($1, $2)", [file, hash]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    return { applied, skipped };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/receipt_ai";
  const result = await runMigrations(url);
  console.log(JSON.stringify({ msg: "migrations complete", ...result }));
}
