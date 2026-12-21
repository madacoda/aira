import { randomUUID } from "node:crypto";
import { Client } from "pg";

async function main() {
  const [, , cmd, emailRaw, ...rest] = process.argv;
  const dbUrl = process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/receipt_ai";
  const client = new Client({ connectionString: dbUrl });
  await client.connect();

  try {
    if (cmd === "list") {
      const res = await client.query<{
        id: string;
        email: string;
        name: string;
        role: string;
        is_banned: boolean;
        banned_reason: string | null;
        last_seen_at: Date;
      }>("SELECT id, email, name, role, is_banned, banned_reason, last_seen_at FROM users ORDER BY created_at DESC");
      console.log(JSON.stringify(res.rows, null, 2));
      return;
    }

    if (!emailRaw) {
      console.error("Usage: bun run scripts/user-admin.ts <list | ban <email> [reason] | unban <email> | set-role <email> <admin|member>>");
      process.exitCode = 1;
      return;
    }
    const email = emailRaw.trim().toLowerCase();

    if (cmd === "ban" || cmd === "unban") {
      const banned = cmd === "ban";
      const reason = banned ? rest.join(" ").trim() || "Suspended by administrator" : null;
      const upd = await client.query<{ id: string; email: string; name: string }>(
        `UPDATE users SET
           is_banned = $2,
           banned_at = CASE WHEN $2 THEN now() ELSE NULL END,
           banned_reason = $3
         WHERE LOWER(email) = LOWER($1)
         RETURNING id, email, name`,
        [email, banned, reason],
      );
      if (!upd.rows[0]) {
        console.error(`User not found: ${email}`);
        process.exitCode = 1;
        return;
      }
      const u = upd.rows[0];
      await client.query(
        `INSERT INTO audit_logs (
           request_id, actor_id, actor_email, actor_name, action, resource_type, resource_id, after_json
         ) VALUES ($1::uuid, NULL, 'cli-admin@aira.local', 'CLI Admin', $2, 'user', $3, $4::jsonb)`,
        [
          randomUUID(),
          banned ? "user.banned" : "user.unbanned",
          u.id,
          JSON.stringify({ email: u.email, is_banned: banned, reason }),
        ],
      );
      console.log(JSON.stringify({ ok: true, action: banned ? "banned" : "unbanned", email: u.email, reason }));
      return;
    }

    if (cmd === "set-role") {
      const role = rest[0];
      if (role !== "admin" && role !== "member") {
        console.error("Role must be 'admin' or 'member'.");
        process.exitCode = 1;
        return;
      }
      const upd = await client.query<{ id: string; email: string; role: string }>(
        "UPDATE users SET role = $2 WHERE LOWER(email) = LOWER($1) RETURNING id, email, role",
        [email, role],
      );
      if (!upd.rows[0]) {
        console.error(`User not found: ${email}`);
        process.exitCode = 1;
        return;
      }
      const u = upd.rows[0];
      await client.query(
        `INSERT INTO audit_logs (
           request_id, actor_id, actor_email, actor_name, action, resource_type, resource_id, after_json
         ) VALUES ($1::uuid, NULL, 'cli-admin@aira.local', 'CLI Admin', 'user.role_changed', 'user', $2, $3::jsonb)`,
        [randomUUID(), u.id, JSON.stringify({ email: u.email, role: u.role })],
      );
      console.log(JSON.stringify({ ok: true, email: u.email, role: u.role }));
      return;
    }

    console.error("Unknown command. Use: list | ban | unban | set-role");
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  await main();
}
