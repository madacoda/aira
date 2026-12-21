import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Pool } from "pg";
import type {
  AuditAction,
  AuditDiffEntry,
  AuditListFilter,
  AuditListResult,
  AuditLogInput,
  AuditLogPort,
  AuditLogRecord,
  AuditResourceType,
  AuthUserPort,
  CreateParserUploadInput,
  CreateParserUploadSessionInput,
  CreateParserUploadSessionResult,
  FinalizeSessionUploadResult,
  ParserQuotaSummary,
  ParserUploadPort,
  ParserUploadRecord,
  ParserUploadSessionPort,
  ParserUploadSessionRecord,
  ParserUploadSessionStatus,
  UserRecord,
  UserRole,
} from "../ports";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ReceiptQuotaExceededError extends Error {
  constructor(
    public readonly currentCount: number,
    public readonly maxCount: number,
  ) {
    super(
      `Workspace limit of ${maxCount} receipts reached (${currentCount}/${maxCount}). Delete an existing receipt you uploaded to free a slot.`,
    );
    this.name = "ReceiptQuotaExceededError";
  }
}

export class ParserQuotaExceededError extends Error {
  constructor(
    public readonly usedBytes: number,
    public readonly quotaBytes: number,
    public readonly incomingBytes: number,
  ) {
    const quotaGiB = (quotaBytes / (1024 * 1024 * 1024)).toFixed(2);
    const usedMiB = (usedBytes / (1024 * 1024)).toFixed(1);
    super(
      `Parser storage quota (${quotaGiB} GiB) exceeded (${usedMiB} MiB currently used). Delete a saved upload you own before uploading a new file.`,
    );
    this.name = "ParserQuotaExceededError";
  }
}

function toIsoTs(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? "");
}

function toOptIsoTs(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return toIsoTs(v);
}

function normalizeClientIp(raw?: string | null): string | null {
  if (!raw) return null;
  const candidate = raw.trim().replace(/^\[|\]$/g, "");
  return isIP(candidate) ? candidate : null;
}

function mapUserRow(r: Record<string, unknown>): UserRecord {
  return {
    id: String(r.id),
    google_sub: String(r.google_sub),
    email: String(r.email),
    name: String(r.name),
    avatar_url: r.avatar_url ? String(r.avatar_url) : null,
    role: (r.role === "admin" ? "admin" : "member") as UserRole,
    is_banned: Boolean(r.is_banned),
    banned_at: toOptIsoTs(r.banned_at),
    banned_reason: r.banned_reason ? String(r.banned_reason) : null,
    created_at: toIsoTs(r.created_at),
    last_seen_at: toIsoTs(r.last_seen_at),
  };
}

function mapParserUploadRow(r: Record<string, unknown>): ParserUploadRecord {
  return {
    id: String(r.id),
    uploaded_by_user_id: r.uploaded_by_user_id ? String(r.uploaded_by_user_id) : null,
    uploaded_by_email: String(r.uploaded_by_email),
    uploaded_by_name: r.uploaded_by_name ? String(r.uploaded_by_name) : null,
    original_filename: String(r.original_filename),
    storage_object_key: String(r.storage_object_key),
    file_size_bytes: Number(r.file_size_bytes ?? 0),
    file_sha256: String(r.file_sha256).trim(),
    compression: String(r.compression),
    row_count: r.row_count === null || r.row_count === undefined ? null : Number(r.row_count),
    column_count: r.column_count === null || r.column_count === undefined ? null : Number(r.column_count),
    quality_score: r.quality_score === null || r.quality_score === undefined ? null : Number(r.quality_score),
    last_parsed_at: toOptIsoTs(r.last_parsed_at),
    created_at: toIsoTs(r.created_at),
  };
}

function mapAuditRow(r: Record<string, unknown>): AuditLogRecord {
  return {
    id: Number(r.id),
    occurred_at: toIsoTs(r.occurred_at),
    request_id: String(r.request_id),
    actor_id: r.actor_id ? String(r.actor_id) : null,
    actor_email: String(r.actor_email),
    actor_name: r.actor_name ? String(r.actor_name) : null,
    action: String(r.action) as AuditAction,
    resource_type: String(r.resource_type) as AuditResourceType,
    resource_id: r.resource_id ? String(r.resource_id) : null,
    http_method: r.http_method ? String(r.http_method) : null,
    http_path: r.http_path ? String(r.http_path) : null,
    status_code: r.status_code === null || r.status_code === undefined ? null : Number(r.status_code),
    client_ip: r.client_ip ? String(r.client_ip) : null,
    user_agent: r.user_agent ? String(r.user_agent) : null,
    before_json: r.before_json ?? null,
    after_json: r.after_json ?? null,
    diff_summary: Array.isArray(r.diff_summary) ? (r.diff_summary as AuditDiffEntry[]) : null,
  };
}

function mapParserUploadSessionRow(r: Record<string, unknown>): ParserUploadSessionRecord {
  const rawChunks = Array.isArray(r.received_chunks) ? r.received_chunks : [];
  return {
    id: String(r.id),
    uploaded_by_user_id: r.uploaded_by_user_id ? String(r.uploaded_by_user_id) : null,
    uploaded_by_email: String(r.uploaded_by_email),
    uploaded_by_name: r.uploaded_by_name ? String(r.uploaded_by_name) : null,
    original_filename: String(r.original_filename),
    file_ext: String(r.file_ext),
    file_size_bytes: Number(r.file_size_bytes ?? 0),
    chunk_size_bytes: Number(r.chunk_size_bytes ?? 0),
    total_chunks: Number(r.total_chunks ?? 0),
    received_chunks: rawChunks.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0),
    file_fingerprint: r.file_fingerprint ? String(r.file_fingerprint) : null,
    status: String(r.status) as ParserUploadSessionStatus,
    result_upload_id: r.result_upload_id ? String(r.result_upload_id) : null,
    created_at: toIsoTs(r.created_at),
    updated_at: toIsoTs(r.updated_at),
    expires_at: toIsoTs(r.expires_at),
  };
}

function buildQuotaSummary(
  committedBytes: number,
  reservedBytes: number,
  fileCount: number,
  quotaBytes: number,
): ParserQuotaSummary {
  const usedBytes = committedBytes + reservedBytes;
  return {
    used_bytes: usedBytes,
    reserved_bytes: reservedBytes,
    quota_bytes: quotaBytes,
    remaining_bytes: Math.max(0, quotaBytes - usedBytes),
    file_count: fileCount,
  };
}

export class PgHardeningRepository implements AuthUserPort, AuditLogPort, ParserUploadPort, ParserUploadSessionPort {
  constructor(private readonly pool: Pool) {}

  // ===== AuthUserPort =====

  async upsertGoogleUser(input: {
    googleSub: string;
    email: string;
    name: string;
    avatarUrl: string | null;
    adminEmails: Set<string>;
  }): Promise<UserRecord> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const isAdmin = input.adminEmails.has(normalizedEmail);
    const res = await this.pool.query(
      `INSERT INTO users (google_sub, email, name, avatar_url, role, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (google_sub) DO UPDATE SET
         email = EXCLUDED.email,
         name = EXCLUDED.name,
         avatar_url = EXCLUDED.avatar_url,
         role = CASE WHEN $6 THEN 'admin' ELSE users.role END,
         last_seen_at = now()
       RETURNING *`,
      [input.googleSub, normalizedEmail, input.name.trim() || normalizedEmail, input.avatarUrl, isAdmin ? "admin" : "member", isAdmin],
    );
    return mapUserRow(res.rows[0]!);
  }

  async findUserById(userId: string): Promise<UserRecord | null> {
    if (!UUID_RE.test(userId)) return null;
    const res = await this.pool.query("SELECT * FROM users WHERE id = $1 LIMIT 1", [userId]);
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const res = await this.pool.query("SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1", [email.trim()]);
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async touchLastSeen(userId: string): Promise<void> {
    if (!UUID_RE.test(userId)) return;
    await this.pool.query(
      "UPDATE users SET last_seen_at = now() WHERE id = $1 AND last_seen_at < now() - interval '5 minutes'",
      [userId],
    );
  }

  async setUserBan(email: string, banned: boolean, reason?: string | null): Promise<UserRecord | null> {
    const res = await this.pool.query(
      `UPDATE users SET
         is_banned = $2,
         banned_at = CASE WHEN $2 THEN now() ELSE NULL END,
         banned_reason = CASE WHEN $2 THEN $3 ELSE NULL END
       WHERE LOWER(email) = LOWER($1)
       RETURNING *`,
      [email.trim(), banned, reason?.trim() || null],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async setUserRole(email: string, role: UserRole): Promise<UserRecord | null> {
    const res = await this.pool.query(
      "UPDATE users SET role = $2 WHERE LOWER(email) = LOWER($1) RETURNING *",
      [email.trim(), role],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async listUsers(limit = 100): Promise<UserRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const res = await this.pool.query("SELECT * FROM users ORDER BY created_at DESC LIMIT $1", [safeLimit]);
    return res.rows.map(mapUserRow);
  }

  // ===== AuditLogPort =====

  async record(entry: AuditLogInput): Promise<void> {
    const safeReqId = UUID_RE.test(entry.request_id) ? entry.request_id : randomUUID();
    const safeActorId = entry.actor_id && UUID_RE.test(entry.actor_id) ? entry.actor_id : null;
    const safeIp = normalizeClientIp(entry.client_ip);
    const safeUa = entry.user_agent ? entry.user_agent.slice(0, 512) : null;
    await this.pool.query(
      `INSERT INTO audit_logs (
         request_id, actor_id, actor_email, actor_name, action, resource_type, resource_id,
         http_method, http_path, status_code, client_ip, user_agent,
         before_json, after_json, diff_summary
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11::inet, $12, $13::jsonb, $14::jsonb, $15::jsonb)`,
      [
        safeReqId,
        safeActorId,
        entry.actor_email,
        entry.actor_name,
        entry.action,
        entry.resource_type,
        entry.resource_id ?? null,
        entry.http_method ?? null,
        entry.http_path ? entry.http_path.slice(0, 512) : null,
        entry.status_code ?? null,
        safeIp,
        safeUa,
        entry.before_json !== undefined && entry.before_json !== null ? JSON.stringify(entry.before_json) : null,
        entry.after_json !== undefined && entry.after_json !== null ? JSON.stringify(entry.after_json) : null,
        entry.diff_summary && entry.diff_summary.length > 0 ? JSON.stringify(entry.diff_summary) : null,
      ],
    );
  }

  async listForResource(resourceType: AuditResourceType, resourceId: string): Promise<AuditLogRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM audit_logs
       WHERE resource_type = $1 AND resource_id = $2
       ORDER BY occurred_at ASC, id ASC
       LIMIT 200`,
      [resourceType, resourceId],
    );
    return res.rows.map(mapAuditRow);
  }

  async listActivity(filter: AuditListFilter): Promise<AuditListResult> {
    const page = Math.max(1, filter.page ?? 1);
    const limit = Math.max(1, Math.min(100, filter.limit ?? 25));
    const offset = (page - 1) * limit;

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.action) {
      params.push(filter.action);
      clauses.push(`action = $${params.length}`);
    }
    if (filter.resource_type) {
      params.push(filter.resource_type);
      clauses.push(`resource_type = $${params.length}`);
    }
    if (filter.actor_email) {
      params.push(`%${filter.actor_email.trim().toLowerCase()}%`);
      clauses.push(`LOWER(actor_email) LIKE $${params.length}`);
    }
    if (filter.from) {
      params.push(filter.from);
      clauses.push(`occurred_at >= $${params.length}::date`);
    }
    if (filter.to) {
      params.push(filter.to);
      clauses.push(`occurred_at < ($${params.length}::date + interval '1 day')`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const [rowsRes, countRes] = await Promise.all([
      this.pool.query(
        `SELECT * FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      ),
      this.pool.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM audit_logs ${whereSql}`,
        params,
      ),
    ]);

    return {
      items: rowsRes.rows.map(mapAuditRow),
      total: Number(countRes.rows[0]?.total ?? 0),
      page,
      limit,
    };
  }

  async countRecentActorActions(actorId: string, action: AuditAction, windowMinutes: number): Promise<number> {
    if (!UUID_RE.test(actorId)) return 0;
    const res = await this.pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs
       WHERE actor_id = $1::uuid
         AND action = $2
         AND occurred_at >= now() - make_interval(mins => $3)`,
      [actorId, action, Math.max(1, windowMinutes)],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ===== ParserUploadPort =====

  private async queryQuotaTotals(
    q: Pick<Pool, "query">,
    excludeSessionId?: string,
  ): Promise<{ committedBytes: number; reservedBytes: number; fileCount: number }> {
    const committedRes = await q.query<{ used_bytes: string; file_count: number }>(
      `SELECT COALESCE(SUM(file_size_bytes), 0)::bigint::text AS used_bytes,
              COUNT(*)::int AS file_count
       FROM parser_uploads`,
    );
    const reservedRes = excludeSessionId && UUID_RE.test(excludeSessionId)
      ? await q.query<{ reserved_bytes: string }>(
          `SELECT COALESCE(SUM(file_size_bytes), 0)::bigint::text AS reserved_bytes
           FROM parser_upload_sessions
           WHERE status IN ('uploading', 'completing')
             AND expires_at > now()
             AND id <> $1::uuid`,
          [excludeSessionId],
        )
      : await q.query<{ reserved_bytes: string }>(
          `SELECT COALESCE(SUM(file_size_bytes), 0)::bigint::text AS reserved_bytes
           FROM parser_upload_sessions
           WHERE status IN ('uploading', 'completing')
             AND expires_at > now()`,
        );
    return {
      committedBytes: Number(committedRes.rows[0]?.used_bytes ?? 0),
      reservedBytes: Number(reservedRes.rows[0]?.reserved_bytes ?? 0),
      fileCount: Number(committedRes.rows[0]?.file_count ?? 0),
    };
  }

  async getStorageSummary(quotaBytes: number): Promise<ParserQuotaSummary> {
    const { committedBytes, reservedBytes, fileCount } = await this.queryQuotaTotals(this.pool);
    return buildQuotaSummary(committedBytes, reservedBytes, fileCount, quotaBytes);
  }

  async listUploads(limit = 100): Promise<ParserUploadRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const res = await this.pool.query(
      "SELECT * FROM parser_uploads ORDER BY created_at DESC, id DESC LIMIT $1",
      [safeLimit],
    );
    return res.rows.map(mapParserUploadRow);
  }

  async getUploadById(id: string): Promise<ParserUploadRecord | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await this.pool.query("SELECT * FROM parser_uploads WHERE id = $1::uuid LIMIT 1", [id]);
    return res.rows[0] ? mapParserUploadRow(res.rows[0]) : null;
  }

  async createUploadWithQuota(input: CreateParserUploadInput, quotaBytes: number): Promise<ParserUploadRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('aira_parser_quota'))");
      const { committedBytes, reservedBytes } = await this.queryQuotaTotals(client);
      const usedBytes = committedBytes + reservedBytes;
      if (usedBytes + input.file_size_bytes > quotaBytes) {
        await client.query("ROLLBACK");
        throw new ParserQuotaExceededError(usedBytes, quotaBytes, input.file_size_bytes);
      }

      const id = input.id && UUID_RE.test(input.id) ? input.id : randomUUID();
      const safeActorId =
        input.uploaded_by_user_id && UUID_RE.test(input.uploaded_by_user_id)
          ? input.uploaded_by_user_id
          : null;
      const ins = await client.query(
        `INSERT INTO parser_uploads (
           id, uploaded_by_user_id, uploaded_by_email, uploaded_by_name,
           original_filename, storage_object_key, file_size_bytes, file_sha256, compression
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::bigint, $8, $9)
         RETURNING *`,
        [
          id,
          safeActorId,
          input.uploaded_by_email,
          input.uploaded_by_name,
          input.original_filename.slice(0, 180),
          input.storage_object_key,
          input.file_size_bytes,
          input.file_sha256,
          input.compression,
        ],
      );
      await client.query("COMMIT");
      return mapParserUploadRow(ins.rows[0]!);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async updateParseStats(
    id: string,
    stats: { row_count: number; column_count: number; quality_score: number; compression?: string },
  ): Promise<void> {
    if (!UUID_RE.test(id)) return;
    await this.pool.query(
      `UPDATE parser_uploads SET
         row_count = $2::bigint,
         column_count = $3::int,
         quality_score = $4::real,
         compression = COALESCE($5, compression),
         last_parsed_at = now()
       WHERE id = $1::uuid`,
      [id, stats.row_count, stats.column_count, stats.quality_score, stats.compression ?? null],
    );
  }

  async deleteUpload(id: string): Promise<ParserUploadRecord | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await this.pool.query("DELETE FROM parser_uploads WHERE id = $1::uuid RETURNING *", [id]);
    return res.rows[0] ? mapParserUploadRow(res.rows[0]) : null;
  }

  // ===== ParserUploadSessionPort =====

  async createOrResumeSessionWithQuota(
    input: CreateParserUploadSessionInput,
    quotaBytes: number,
    maxActivePerActor: number,
  ): Promise<CreateParserUploadSessionResult> {
    const safeActorId =
      input.uploaded_by_user_id && UUID_RE.test(input.uploaded_by_user_id)
        ? input.uploaded_by_user_id
        : null;
    const safeFilename = input.original_filename.slice(0, 180);
    const safeFingerprint = input.file_fingerprint ? input.file_fingerprint.slice(0, 256) : null;
    const ttlHours = Math.max(1, Math.min(168, Math.trunc(input.ttl_hours)));

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('aira_parser_quota'))");

      if (safeFingerprint) {
        const resumeRes = safeActorId
          ? await client.query(
              `SELECT * FROM parser_upload_sessions
               WHERE uploaded_by_user_id = $1::uuid
                 AND file_fingerprint = $2
                 AND original_filename = $3
                 AND file_size_bytes = $4::bigint
                 AND chunk_size_bytes = $5::int
                 AND status = 'uploading'
                 AND expires_at > now()
               ORDER BY updated_at DESC
               LIMIT 1`,
              [safeActorId, safeFingerprint, safeFilename, input.file_size_bytes, input.chunk_size_bytes],
            )
          : await client.query(
              `SELECT * FROM parser_upload_sessions
               WHERE uploaded_by_user_id IS NULL
                 AND LOWER(uploaded_by_email) = LOWER($1)
                 AND file_fingerprint = $2
                 AND original_filename = $3
                 AND file_size_bytes = $4::bigint
                 AND chunk_size_bytes = $5::int
                 AND status = 'uploading'
                 AND expires_at > now()
               ORDER BY updated_at DESC
               LIMIT 1`,
              [input.uploaded_by_email, safeFingerprint, safeFilename, input.file_size_bytes, input.chunk_size_bytes],
            );

        if (resumeRes.rows[0]) {
          const updated = await client.query(
            `UPDATE parser_upload_sessions
             SET updated_at = now(),
                 expires_at = now() + make_interval(hours => $2)
             WHERE id = $1::uuid
             RETURNING *`,
            [resumeRes.rows[0].id, ttlHours],
          );
          const { committedBytes, reservedBytes, fileCount } = await this.queryQuotaTotals(client);
          await client.query("COMMIT");
          return {
            ok: true,
            session: mapParserUploadSessionRow(updated.rows[0]!),
            resumed: true,
            quota: buildQuotaSummary(committedBytes, reservedBytes, fileCount, quotaBytes),
          };
        }
      }

      const activeRes = safeActorId
        ? await client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt
             FROM parser_upload_sessions
             WHERE uploaded_by_user_id = $1::uuid
               AND status IN ('uploading', 'completing')
               AND expires_at > now()`,
            [safeActorId],
          )
        : await client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt
             FROM parser_upload_sessions
             WHERE uploaded_by_user_id IS NULL
               AND LOWER(uploaded_by_email) = LOWER($1)
               AND status IN ('uploading', 'completing')
               AND expires_at > now()`,
            [input.uploaded_by_email],
          );
      const activeCount = Number(activeRes.rows[0]?.cnt ?? 0);
      if (activeCount >= Math.max(1, maxActivePerActor)) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "too_many_sessions", activeSessions: activeCount };
      }

      const { committedBytes, reservedBytes, fileCount } = await this.queryQuotaTotals(client);
      const totalUsed = committedBytes + reservedBytes;
      if (totalUsed + input.file_size_bytes > quotaBytes) {
        await client.query("ROLLBACK");
        return {
          ok: false,
          reason: "quota_exceeded",
          quota: buildQuotaSummary(committedBytes, reservedBytes, fileCount, quotaBytes),
        };
      }

      const ins = await client.query(
        `INSERT INTO parser_upload_sessions (
           uploaded_by_user_id, uploaded_by_email, uploaded_by_name,
           original_filename, file_ext, file_size_bytes, chunk_size_bytes,
           total_chunks, file_fingerprint, expires_at
         ) VALUES ($1::uuid, $2, $3, $4, $5, $6::bigint, $7::int, $8::int, $9, now() + make_interval(hours => $10))
         RETURNING *`,
        [
          safeActorId,
          input.uploaded_by_email,
          input.uploaded_by_name,
          safeFilename,
          input.file_ext,
          input.file_size_bytes,
          input.chunk_size_bytes,
          input.total_chunks,
          safeFingerprint,
          ttlHours,
        ],
      );
      await client.query("COMMIT");
      return {
        ok: true,
        session: mapParserUploadSessionRow(ins.rows[0]!),
        resumed: false,
        quota: buildQuotaSummary(
          committedBytes,
          reservedBytes + input.file_size_bytes,
          fileCount,
          quotaBytes,
        ),
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async getUploadSessionById(id: string): Promise<ParserUploadSessionRecord | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await this.pool.query(
      "SELECT * FROM parser_upload_sessions WHERE id = $1::uuid LIMIT 1",
      [id],
    );
    return res.rows[0] ? mapParserUploadSessionRow(res.rows[0]) : null;
  }

  async markSessionChunkReceived(
    id: string,
    chunkIndex: number,
  ): Promise<{ received_chunks: number[]; total_chunks: number } | null> {
    if (!UUID_RE.test(id) || !Number.isInteger(chunkIndex) || chunkIndex < 0) return null;
    const res = await this.pool.query(
      `UPDATE parser_upload_sessions
       SET received_chunks = CASE
             WHEN $2::int = ANY(received_chunks) THEN received_chunks
             ELSE array_append(received_chunks, $2::int)
           END,
           updated_at = now()
       WHERE id = $1::uuid
         AND status = 'uploading'
         AND expires_at > now()
         AND $2::int < total_chunks
       RETURNING received_chunks, total_chunks`,
      [id, chunkIndex],
    );
    if (!res.rows[0]) return null;
    const raw = Array.isArray(res.rows[0].received_chunks) ? res.rows[0].received_chunks : [];
    return {
      received_chunks: raw.map((n: unknown) => Number(n)).sort((a: number, b: number) => a - b),
      total_chunks: Number(res.rows[0].total_chunks),
    };
  }

  async beginSessionCompletion(
    id: string,
  ): Promise<ParserUploadSessionRecord | "already_completing" | "already_completed" | "not_ready"> {
    if (!UUID_RE.test(id)) return "not_ready";
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const cur = await client.query(
        "SELECT * FROM parser_upload_sessions WHERE id = $1::uuid FOR UPDATE",
        [id],
      );
      if (!cur.rows[0]) {
        await client.query("ROLLBACK");
        return "not_ready";
      }
      const row = mapParserUploadSessionRow(cur.rows[0]);
      if (row.status === "completed") {
        await client.query("ROLLBACK");
        return "already_completed";
      }
      if (row.status === "completing") {
        await client.query("ROLLBACK");
        return "already_completing";
      }
      if (row.status !== "uploading" || new Date(row.expires_at).getTime() <= Date.now()) {
        await client.query("ROLLBACK");
        return "not_ready";
      }
      const upd = await client.query(
        `UPDATE parser_upload_sessions
         SET status = 'completing', updated_at = now()
         WHERE id = $1::uuid
         RETURNING *`,
        [id],
      );
      await client.query("COMMIT");
      return mapParserUploadSessionRow(upd.rows[0]!);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async revertSessionCompletion(id: string, nextStatus: "uploading" | "aborted"): Promise<void> {
    if (!UUID_RE.test(id)) return;
    await this.pool.query(
      `UPDATE parser_upload_sessions
       SET status = $2, updated_at = now()
       WHERE id = $1::uuid AND status = 'completing'`,
      [id, nextStatus],
    );
  }

  async finalizeSessionWithUpload(
    sessionId: string,
    uploadInput: CreateParserUploadInput,
    quotaBytes: number,
  ): Promise<FinalizeSessionUploadResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('aira_parser_quota'))");
      const { committedBytes, reservedBytes, fileCount } = await this.queryQuotaTotals(client, sessionId);
      const otherUsed = committedBytes + reservedBytes;
      if (otherUsed + uploadInput.file_size_bytes > quotaBytes) {
        await client.query("ROLLBACK");
        return {
          ok: false,
          reason: "quota_exceeded",
          quota: buildQuotaSummary(committedBytes, reservedBytes, fileCount, quotaBytes),
        };
      }

      const id = uploadInput.id && UUID_RE.test(uploadInput.id) ? uploadInput.id : randomUUID();
      const safeActorId =
        uploadInput.uploaded_by_user_id && UUID_RE.test(uploadInput.uploaded_by_user_id)
          ? uploadInput.uploaded_by_user_id
          : null;
      const ins = await client.query(
        `INSERT INTO parser_uploads (
           id, uploaded_by_user_id, uploaded_by_email, uploaded_by_name,
           original_filename, storage_object_key, file_size_bytes, file_sha256, compression
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::bigint, $8, $9)
         RETURNING *`,
        [
          id,
          safeActorId,
          uploadInput.uploaded_by_email,
          uploadInput.uploaded_by_name,
          uploadInput.original_filename.slice(0, 180),
          uploadInput.storage_object_key,
          uploadInput.file_size_bytes,
          uploadInput.file_sha256,
          uploadInput.compression,
        ],
      );
      await client.query(
        `UPDATE parser_upload_sessions
         SET status = 'completed',
             result_upload_id = $2::uuid,
             updated_at = now()
         WHERE id = $1::uuid`,
        [sessionId, id],
      );
      await client.query("COMMIT");
      return {
        ok: true,
        upload: mapParserUploadRow(ins.rows[0]!),
        quota: buildQuotaSummary(
          committedBytes + uploadInput.file_size_bytes,
          reservedBytes,
          fileCount + 1,
          quotaBytes,
        ),
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async abortUploadSession(id: string): Promise<ParserUploadSessionRecord | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await this.pool.query(
      `UPDATE parser_upload_sessions
       SET status = 'aborted', updated_at = now()
       WHERE id = $1::uuid AND status IN ('uploading', 'completing')
       RETURNING *`,
      [id],
    );
    return res.rows[0] ? mapParserUploadSessionRow(res.rows[0]) : null;
  }

  async purgeExpiredUploadSessions(staleCompletingMinutes = 15): Promise<string[]> {
    const mins = Math.max(1, Math.trunc(staleCompletingMinutes));
    const res = await this.pool.query<{ id: string }>(
      `UPDATE parser_upload_sessions
       SET status = 'expired', updated_at = now()
       WHERE (status = 'uploading' AND expires_at <= now())
          OR (status = 'completing' AND (expires_at <= now() OR updated_at <= now() - make_interval(mins => $1)))
       RETURNING id`,
      [mins],
    );
    return res.rows.map((r) => String(r.id));
  }

  async listActiveUploadSessionIds(): Promise<string[]> {
    const res = await this.pool.query<{ id: string }>(
      `SELECT id FROM parser_upload_sessions
       WHERE status IN ('uploading', 'completing') AND expires_at > now()`,
    );
    return res.rows.map((r) => String(r.id));
  }
}
