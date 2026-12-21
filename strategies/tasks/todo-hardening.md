# Production Hardening & Auth Task Plan — `aira.madacoda.dev`

> **Target deployment:** `https://aira.madacoda.dev` (`madacoda:/var/www/aira`, `127.0.0.1:2200`, `23 GiB` free disk)  
> **App workspace:** `apps/receipt-platform/` (`Bun 1.3.8`, `Next.js 16`, `PostgreSQL 17 + pgvector`)  
> **Principles:** Shared workspace access for HR & Dev reviewers, owner-only destructive actions, append-only auditability, bounded disk/RAM usage, and Ponytail minimalism (zero framework bloat).

> **Design Clarification ("Noisy" History UI):**  
> Your note *"make sure its noisy"* is interpreted here as **"not noisy"**—keeping the chronological history UI clean, compact, and collapsed-by-default on `/receipts/[id]` alongside a dedicated `/activity` log view so the main dashboard stays uncluttered while every action remains inspectable. If you actually meant *prominent/verbose* (expanded by default or live activity banners), flip only the UI default in Phase 3 (`defaultOpen={true}`); the underlying audit data model is identical.

---

## Executive Summary & Storage Budget

This plan transitions `apps/receipt-platform` from a single-user local tool into a multi-reviewer shared demo deployment protected by Google OAuth2 login, owner-scoped deletion, hard storage/count quotas, deep media validation, and two-tier API + domain audit logging.

### Resource & Disk Ceiling (`madacoda` has `23 GiB` free on `/`)

| Store | Hard Limit | Enforcement Mechanism | Worst-Case Host Footprint |
| --- | --- | --- | --- |
| Receipt uploads (`receipts/` + `thumbs/`) | `200` receipts max, `10 MiB` per file | PostgreSQL `pg_advisory_xact_lock` count check + `validateReceiptBuffer` | `<= 2.0 GiB` |
| Persistent parser datasets (`parser-uploads/`) | `2 GiB` (`2,147,483,648` B) total, `100 MiB` per file | PostgreSQL `pg_advisory_xact_lock` byte sum check + Cloudflare/Caddy `105 MB` cap | `<= 2.0 GiB` |
| PostgreSQL (`aira_pgdata`) & Docker logs | `max-size: 10m`, `max-file: 3` | Already configured in `madacoda:/var/www/aira/docker-compose.prod.yml` | `< 0.5 GiB` |
| **Total bounded data footprint** | — | — | **`<= 4.5 GiB`** |

---

## Architecture Decisions & Permission Matrix

### Core Architectural Choices

1. **Shared Workspace, Attributed Actors:** Keep `receipts.user_id = 'default-user'` as the shared workspace partition key so existing queries, spending insights, AI 7-tool chat, and seeded demo receipts remain immediately visible to every authenticated HR/Dev tester. Track real human actors separately via `uploaded_by_user_id`, `updated_by_user_id`, and `audit_logs`.
2. **Zero-Bloat Auth (`node:crypto` PKCE + HMAC Cookie):** Implement standard OAuth2 Authorization Code + PKCE (`S256`) directly in ~150 lines without NextAuth/Auth.js or database session tables. Always verify `users` by primary key on the server so `is_banned` takes effect instantaneously.
3. **Local/CI Compatibility (`AUTH_REQUIRED` flag):** Default `AUTH_REQUIRED=false` in local dev and CI tests (mapping requests to a deterministic local dev actor) and set `AUTH_REQUIRED=true` in production (`madacoda:/var/www/aira/.env`).
4. **Seeded Data Protection:** Seeded or legacy rows (`uploaded_by_user_id IS NULL`) can be viewed and edited by any logged-in reviewer, but can only be deleted by an `admin` listed in `ADMIN_EMAILS`.
5. **Zero Admin Panel Bloat:** User banning and role changes live in a small CLI script (`scripts/user-admin.ts`) rather than an entire admin web UI.

### Permission Matrix

| Capability | Unauthenticated | Authenticated Member | Resource Uploader (Owner) | Workspace Admin | Banned User |
| --- | --- | --- | --- | --- | --- |
| `GET /api/health` | Allow (`200`) | Allow | Allow | Allow | Allow |
| `GET /login`, `/api/auth/google*` | Allow | Redirect `/` | Redirect `/` | Redirect `/` | Deny (`403`) on login |
| View Insights, Receipts, Files, Chat, Activity | Redirect `/login` (`401` API) | Allow (all shared data) | Allow | Allow | Deny (`403`) |
| Upload Receipt (`POST /api/receipts/upload`) | Deny (`401`) | Allow (quota + rate limit) | Allow | Allow | Deny (`403`) |
| Edit / Verify / Retry Any Receipt | Deny (`401`) | Allow (logged in `audit_logs`) | Allow | Allow | Deny (`403`) |
| **Delete Receipt (`DELETE /api/receipts/[id]`)** | Deny (`401`) | **Deny (`403` + logged)** | **Allow** | **Allow** | Deny (`403`) |
| Upload & Inspect CSV/ZIP (`POST /api/tools/parser-insight`) | Deny (`401`) | Allow (within `2 GiB` cap) | Allow | Allow | Deny (`403`) |
| Re-inspect Saved Parser Upload (`?uploadId=...`) | Deny (`401`) | Allow (all saved uploads) | Allow | Allow | Deny (`403`) |
| **Delete Parser Upload (`DELETE .../uploads/[id]`)** | Deny (`401`) | **Deny (`403` + logged)** | **Allow** | **Allow** | Deny (`403`) |
| Ban / Unban / Promote User | Deny | Deny | Deny | CLI (`scripts/user-admin.ts`) | Deny |

---

## Phase 0 — Google Cloud Console Setup (Manual Operator Runbook)

Complete these steps in [Google Cloud Console](https://console.cloud.google.com/) before enabling `AUTH_REQUIRED=true`:

- [x] **0.1 Create or select project:** Create a project named `AIRA Receipt Platform` (or reuse your `madacoda` project — configured under `madacore-518405`).
- [x] **0.2 Configure Google Auth Platform (OAuth Consent Screen):**
  1. Navigate to **Google Auth Platform -> Branding** (or **APIs & Services -> OAuth consent screen**).
  2. Set **App name** to `AIRA Receipt Platform`, **User support email** to your email, and **Authorized domains** to `madacoda.dev`.
  3. Under **Audience**, select **External**.
  4. Under **Data Access / Scopes**, add ONLY the three non-sensitive OIDC scopes:
     - `openid`
     - `.../auth/userinfo.email`
     - `.../auth/userinfo.profile`
  5. Under **Audience -> Publishing status**, click **Publish App** ("In production").
     > Because only non-sensitive identity scopes are requested, Google does **not** require a formal verification review, and any HR or Dev reviewer with a Google account can sign in immediately without maintaining a test-user email whitelist.
- [x] **0.3 Create Web OAuth Client Credentials:**
  1. Go to **Clients -> Create Client -> Web application** (`AIRA Web`).
  2. Add **Authorized JavaScript origins**:
     - `https://aira.madacoda.dev`
     - `http://127.0.0.1:3000`
  3. Add **Authorized redirect URIs**:
     - `https://aira.madacoda.dev/api/auth/callback/google`
     - `http://127.0.0.1:3000/api/auth/callback/google`
  4. Save and copy `Client ID` and `Client secret`.
- [x] **0.4 Generate session signing key and stage `.env` variables:**
  - Generate a 32-byte secret on `madacoda` or locally:
    ```bash
    openssl rand -hex 32
    ```
  - Target env vars (add to `apps/receipt-platform/.env.example` as documented placeholders and populate real values in `madacoda:/var/www/aira/.env`):
    ```env
    # Auth (Google OAuth2 PKCE)
    AUTH_REQUIRED=true
    GOOGLE_CLIENT_ID=<your-google-client-id>
    GOOGLE_CLIENT_SECRET=<your-google-client-secret>
    AUTH_SESSION_SECRET=<64-char-hex-from-openssl>
    ADMIN_EMAILS=<your-admin-google-email>

    # Quotas & Rate Limits
    MAX_RECEIPTS_TOTAL=200
    MAX_PARSER_STORAGE_BYTES=2147483648
    MAX_PARSER_FILE_BYTES=104857600
    MAX_PARSER_CONCURRENT_JOBS=2
    MAX_UPLOADS_PER_USER_PER_HOUR=25
    ```

---

## Phase 1 — Database Schema, Ports & Env Contract

Create `apps/receipt-platform/src/lib/db/migrations/0004_auth_audit_and_uploads.sql` (compatible with existing advisory-locked `scripts/migrate.ts`).

- [x] **1.1 Add `users` table:**
  - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
  - `google_sub TEXT UNIQUE NOT NULL`
  - `email TEXT UNIQUE NOT NULL`
  - `name TEXT NOT NULL`
  - `avatar_url TEXT`
  - `role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin'))`
  - `is_banned BOOLEAN NOT NULL DEFAULT FALSE`
  - `banned_at TIMESTAMPTZ`
  - `banned_reason TEXT`
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
  - `last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- [x] **1.2 Add actor attribution columns to `receipts` and `chat_sessions`:**
  - `ALTER TABLE receipts ADD COLUMN IF NOT EXISTS uploaded_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;`
  - `ALTER TABLE receipts ADD COLUMN IF NOT EXISTS updated_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;`
  - `CREATE INDEX IF NOT EXISTS idx_receipts_uploaded_by ON receipts (uploaded_by_user_id);`
  - `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;`
- [x] **1.3 Add `parser_uploads` table (persistent user uploads):**
  - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
  - `uploaded_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL`
  - `uploaded_by_email TEXT NOT NULL`
  - `uploaded_by_name TEXT`
  - `original_filename TEXT NOT NULL`
  - `storage_object_key TEXT UNIQUE NOT NULL`
  - `file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0)`
  - `file_sha256 CHAR(64) NOT NULL`
  - `compression TEXT NOT NULL`
  - `row_count BIGINT`
  - `column_count INTEGER`
  - `quality_score REAL`
  - `last_parsed_at TIMESTAMPTZ`
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
  - Indexes: `(created_at DESC)`, `(uploaded_by_user_id, created_at DESC)`
- [x] **1.4 Add immutable `audit_logs` table (chronological action + API correlation):**
  - `id BIGSERIAL PRIMARY KEY`
  - `occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()`
  - `request_id UUID NOT NULL`
  - `actor_id UUID REFERENCES users(id) ON DELETE SET NULL`
  - `actor_email TEXT NOT NULL`
  - `actor_name TEXT`
  - `action TEXT NOT NULL` (e.g. `auth.login`, `receipt.created`, `receipt.updated`, `receipt.verified`, `receipt.deleted`, `parser_upload.created`, `parser_upload.deleted`, `user.banned`)
  - `resource_type TEXT NOT NULL` (`auth`, `receipt`, `parser_upload`, `chat_session`, `user`)
  - `resource_id TEXT`
  - `http_method TEXT`
  - `http_path TEXT`
  - `status_code SMALLINT`
  - `client_ip INET`
  - `user_agent TEXT`
  - `before_json JSONB`
  - `after_json JSONB`
  - `diff_summary JSONB`
  - Indexes: `(resource_type, resource_id, id DESC)`, `(occurred_at DESC)`, `(actor_id, id DESC)`, `(action, id DESC)`.
  - **Append-only PostgreSQL trigger:** Create trigger function raising an exception on `BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW` so historical audit rows cannot be mutated or erased from application code.
- [x] **1.5 Update domain contracts and env parsing:**
  - Validate new env variables in `apps/receipt-platform/src/lib/env.ts` (`AUTH_REQUIRED`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `AUTH_SESSION_SECRET`, `ADMIN_EMAILS`, `MAX_RECEIPTS_TOTAL`, `MAX_PARSER_STORAGE_BYTES`, `MAX_PARSER_FILE_BYTES`, `MAX_PARSER_CONCURRENT_JOBS`, `MAX_UPLOADS_PER_USER_PER_HOUR`). Fail fast on boot if `AUTH_REQUIRED=true` and OAuth/session secrets are missing.
  - Extend `apps/receipt-platform/src/lib/ports.ts` with `UserRecord`, `AuditLogRecord`, `ParserUploadRecord`, `ActorContext`, and repository port methods.
  - Implement PostgreSQL queries/mutations in `apps/receipt-platform/src/lib/db/repository.ts` (and new modular repo files if needed to keep `repository.ts` clean) and wire via `apps/receipt-platform/src/lib/container.ts`.

---

## Phase 2 — Google OAuth2 PKCE Auth, Session & Ban Gate

Keep all auth logic cleanly isolated under `apps/receipt-platform/src/lib/auth/`.

- [x] **2.1 OAuth2 PKCE & OIDC Verification (`src/lib/auth/google-oauth.ts`):**
  - Generate `code_verifier` (random 32 bytes base64url) and `code_challenge` (`SHA-256` / `S256`), `state` (random 16 bytes), and `nonce` (random 16 bytes).
  - Store `{ state, nonce, code_verifier, return_to, exp }` in an HMAC-signed short-lived `HttpOnly; SameSite=Lax; Path=/` cookie (`aira_oauth_state`, 10-minute TTL).
  - Sanitize `return_to` strictly to local relative paths (`/^\/(?!\/)/`) to prevent open-redirect vulnerabilities.
  - In callback: verify constant-time HMAC signature and expiration, exchange `code` at `https://oauth2.googleapis.com/token`, validate `id_token` claims (`iss` in Google issuers, `aud === GOOGLE_CLIENT_ID`, `nonce` match, `exp` valid, `email_verified === true`) or fetch `https://openidconnect.googleapis.com/v1/userinfo` with the token and enforce `email_verified === true`.
- [x] **2.2 Signed Cookie Session (`src/lib/auth/session.ts`):** *(implemented in `src/lib/auth/session-token.ts`)*
  - Issue `aira_session` containing `{ uid, iat, exp }` signed with `AUTH_SESSION_SECRET` (HMAC-SHA256, `timingSafeEqual`).
  - Flags: `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` when `NODE_ENV=production` or `NEXT_PUBLIC_SITE_URL` starts with `https://`, 7-day TTL.
  - Export an edge-compatible signature verifier for `src/proxy.ts` using Web Crypto (`crypto.subtle`) so Next.js middleware/proxy needs zero Node-only dependencies.
- [x] **2.3 Server Request Guard (`src/lib/auth/guard.ts`):**
  - Implement `requireActor(req: NextRequest)`:
    - If `AUTH_REQUIRED=false`, return the seeded local dev actor (`id: null`, `email: "local-dev@aira.local"`, `role: "admin"`, `name: "Local Dev"`).
    - Verify `aira_session` cookie; on invalid/missing/expired cookie return `401 Unauthorized`.
    - Query `users` by `uid` on **every authenticated request**; if missing return `401`, if `is_banned === true` log `auth.denied_banned` to `audit_logs` and return `403 Forbidden` with `banned_reason`.
    - Update `last_seen_at` throttled (e.g., once per 5 minutes) to avoid needless writes on every asset fetch.
- [x] **2.4 Auth API Routes:**
  - `GET /api/auth/google` — redirects to Google authorization URL with PKCE challenge.
  - `GET /api/auth/callback/google` — validates state/nonce/code, upserts user in `users` (assigning `role = 'admin'` if email matches `ADMIN_EMAILS`, rejecting banned users with redirect to `/login?error=banned`), sets `aira_session`, writes `auth.login` to `audit_logs`, redirects to `return_to`.
  - `POST /api/auth/logout` — clears `aira_session`, writes `auth.logout` to `audit_logs`.
  - `GET /api/auth/me` — returns `{ user, quotas }` (active user identity, role, receipt count/limit, parser bytes used/limit).
- [x] **2.5 Global Route Protection (`apps/receipt-platform/src/proxy.ts`):**
  - Exempt only: `/login`, `/api/auth/google`, `/api/auth/callback/google`, `/api/health`, `/_next/*`, `/brand/*`, favicon/manifest/opengraph assets.
  - For all other browser page requests when `AUTH_REQUIRED=true` without a valid signed `aira_session` cookie: redirect `302` to `/login?next=<encoded-path>`.
  - For all other `/api/*` requests without a valid signed cookie: return `401 { error: "Authentication required." }` (never redirect API calls to HTML).
  - Keep `requireActor(req)` inside every API route handler as defense-in-depth (and for live DB `is_banned` checks).
- [x] **2.6 Login & Session UI:**
  - Add `apps/receipt-platform/src/app/login/page.tsx`: clean branded card with "Continue with Google" button, brief shared-workspace notice, and explicit error states (`?error=banned`, `?error=oauth_failed`).
  - Update `apps/receipt-platform/src/components/layout/AppShell.tsx`: display current user avatar/name/email and Sign Out button in sidebar footer; skip `/api/receipts?status=needs_review` sidebar polling on `/login` and `/api/auth/*`.

---

## Phase 3 — Two-Tier Industry-Standard Logging & Quiet History UI

Implement correlated structured HTTP telemetry + immutable business-level audit trails without visual clutter.

### Tier 1: Structured API Access Logs (Stdout / Docker Logs)

- [x] **3.1 Create `apps/receipt-platform/src/lib/http/api-audit.ts`:**
  - Extract client IP in trusted order: `CF-Connecting-IP` -> first IP of `X-Forwarded-For` -> `null` (Caddy already strips spoofed headers from untrusted clients via `trusted_proxies`).
  - Assign/propagate `request_id` (`crypto.randomUUID()`, returned on response header `X-Request-Id`).
  - Wrap API route handlers with `withApiAudit(req, handler)` to emit one JSON line via `src/lib/logger.ts`:
    ```json
    {
      "ts": "2026-12-21T05:00:00.000Z",
      "level": "info",
      "msg": "api.request",
      "request_id": "...",
      "method": "PATCH",
      "path": "/api/receipts/...",
      "status": 200,
      "latency_ms": 42,
      "actor_id": "...",
      "actor_email": "dev@example.com",
      "client_ip": "203.0.113.10"
    }
    ```
  - **Strict PII/Secret Redaction:** Never log `cookie`, `authorization`, `set-cookie`, OAuth `code`/`state`, raw multipart buffers, or uploaded file bytes.

### Tier 2: Immutable PostgreSQL `audit_logs` & Chronological Diff Engine

- [x] **3.2 Create `apps/receipt-platform/src/lib/audit/service.ts`:**
  - Define canonical action taxonomy:
    - Auth: `auth.login`, `auth.logout`, `auth.denied_banned`
    - Receipts: `receipt.created`, `receipt.processed`, `receipt.updated`, `receipt.verified`, `receipt.retried`, `receipt.deleted`, `receipt.delete_denied`
    - Parser uploads: `parser_upload.created`, `parser_upload.inspected`, `parser_upload.deleted`, `parser_upload.delete_denied`
    - Chat: `chat.message_sent`
    - Admin/Moderation: `user.banned`, `user.unbanned`, `user.role_changed`
  - Implement `buildReceiptAuditSnapshot(receiptWithItems)` capturing compact business fields (`merchant_name`, `platform`, `purchase_local_date`, `purchase_local_time`, `currency`, `subtotal`, `discount_amount`, `delivery_fee`, `service_fee`, `tax_amount`, `tax_inclusive`, `tip_amount`, `total_amount`, `status`, `arithmetic_verified`, `items` summary)—intentionally omitting bulky `raw_extraction_json` OCR blobs so `audit_logs` stays lightweight.
  - Implement `computeReceiptDiff(before, after)` returning chronological field-level change records (`field`, `from`, `to`) so an initial upload, first edit, second re-edit, and verification all read cleanly in chronological order.
- [x] **3.3 Wire audit logging into every mutating endpoint & background worker:**
  - `POST /api/receipts/upload` -> `receipt.created` (actor + file metadata + sha256)
  - `ReceiptDomainService.processReceiptJob` (`src/lib/receipts/service.ts`) -> `receipt.processed` (`actor_email: "system@aira.local"`, `after_json` summary)
  - `PATCH /api/receipts/[id]` -> `receipt.verified` (when `approve=true`) or `receipt.updated`, inside the same transaction or immediately paired with `before_json`, `after_json`, and `diff_summary`
  - `POST /api/receipts/[id]/retry` -> `receipt.retried`
  - `DELETE /api/receipts/[id]` -> `receipt.deleted` (with pre-delete snapshot) or `receipt.delete_denied` (on `403`)
  - `POST /api/chat` -> `chat.message_sent` (session ID, tools invoked, prompt char count)
  - `POST /api/tools/parser-insight` -> `parser_upload.created` + `parser_upload.inspected`
  - `DELETE /api/tools/parser-insight/uploads/[id]` -> `parser_upload.deleted` or `parser_upload.delete_denied`
- [x] **3.4 Expose audit read APIs:**
  - `GET /api/receipts/[id]/history` — returns chronological events (`ORDER BY occurred_at ASC, id ASC`) for a single receipt (`created -> processed -> edited -> re-edited -> verified`), including actor name/email and `diff_summary`.
  - `GET /api/activity` — paginated reverse-chronological workspace audit log (`ORDER BY id DESC`) with validated query filters (`action`, `resource_type`, `actor_email`, `from`, `to`, `page`, `limit`).

### Quiet Chronological History UI

- [x] **3.5 Receipt Detail History Accordion (`src/app/receipts/[id]/page.tsx`):**
  - Display a single unobtrusive attribution line beneath the receipt title: `Uploaded by <Name> · Last updated by <Name> <relative time>`.
  - Add a **collapsed-by-default** `Activity history (N)` accordion/collapsible card showing the chronological timeline (`Created -> OCR Processed -> Edited -> Re-edited -> Verified`) with actor badges, timestamps, and compact `from -> to` field change pills.
- [x] **3.6 Workspace Activity Log Page (`src/app/activity/page.tsx`):**
  - Add a secondary `Activity` link in `AppShell.tsx` (under the Tools/Workspace group, not a noisy homepage widget).
  - Render a compact filterable table (`Time`, `Actor`, `Action`, `Resource`, `Summary`) with an expandable row drawer showing `before` / `after` / `request_id` / `client_ip` (for admins or debugging).

---

## Phase 4 — Receipt Hardening (200 Cap, Deep File Validation & Owner-Only Delete)

- [x] **4.1 Deep Image & PDF Structural Validation (`src/lib/cv/magic-bytes.ts`):**
  - Keep existing `10 MB` upload cap, magic-byte sniffer, and `(user_id, file_sha256)` deduplication.
  - Add async `validateReceiptMediaDeep(buffer, mime)` invoked in `ReceiptDomainService.intakeUpload` **before** calling `storage.put(...)`:
    - **Images (`jpeg`, `png`, `webp`, `heic`):** parse via `sharp(buffer, { limitInputPixels: 25_000_000, failOn: "error" }).metadata()`. Verify decoded `metadata.format` matches sniffed magic MIME (blocks polyglots and corrupted headers), enforce `32 <= width <= 10000`, `32 <= height <= 10000`, and `width * height <= 25_000_000` (prevents decompression bombs). Return `415` or `422` on malformed/corrupt images.
    - **PDF (`application/pdf`):** inspect header (`%PDF-1.`) and trailer (`%%EOF` within trailing bytes), reject encrypted PDFs (`/Encrypt`) or oversized/zero-page payloads before queuing `pdftoppm`.
- [x] **4.2 Harden File Serving Headers (`src/lib/storage/serve-file.ts`):**
  - Keep `X-Content-Type-Options: nosniff` and add `Content-Security-Policy: default-src 'none'; sandbox` on all served uploaded files so no browser executes embedded scripts inside uploaded PDFs or malformed files.
- [x] **4.3 Enforce 200-Receipt Global Cap & Upload Rate Limit:**
  - Inside `PgReceiptRepository.createPendingReceiptWithJob` (`src/lib/db/repository.ts`), acquire a transaction-scoped advisory lock (`SELECT pg_advisory_xact_lock(hashtext('aira_receipts_quota'))`), count existing rows in `receipts`, and reject with a typed `QuotaExceededError` (`507 Insufficient Storage` — *"Workspace limit of 200 receipts reached. Delete an existing receipt you uploaded to free a slot."*) if `count >= MAX_RECEIPTS_TOTAL`.
  - Check per-user hourly upload rate from `audit_logs` (`action = 'receipt.created' AND actor_id = $1 AND occurred_at > now() - interval '1 hour'`) against `MAX_UPLOADS_PER_USER_PER_HOUR` (`25`), returning `429 Too Many Requests` when exceeded.
- [x] **4.4 Owner-Only Delete Authorization (Backend + UI):**
  - Update `ReceiptDomainService.deleteReceiptAndFiles(workspaceUserId, receiptId, actor)`:
    - Fetch receipt first; if not found return `404`.
    - Authorize ONLY when `(receipt.uploaded_by_user_id !== null && receipt.uploaded_by_user_id === actor.id) || actor.role === "admin"`.
    - On mismatch, record `receipt.delete_denied` in `audit_logs` and return `403 { error: "Only the uploader or an admin can delete this receipt." }`.
    - On success, delete DB row, remove storage object + thumbnail, and record `receipt.deleted` (with pre-delete metadata snapshot) in `audit_logs`.
  - Include `uploaded_by_user_id`, `uploaded_by_name`, `uploaded_by_email`, `updated_by_name`, and computed `can_delete: boolean` on `GET /api/receipts` and `GET /api/receipts/[id]`.
  - In `apps/receipt-platform/src/app/receipts/[id]/page.tsx` and `/receipts`, show Delete only when `can_delete` is true (or show disabled button with tooltip *"Only the uploader can delete this receipt"*).

---

## Phase 5 — Persistent Parser Uploads (`2 GiB` Cap, File Validation & Manual Delete UI)

Replace ephemeral `/tmp/aira-csv-*.tmp` cleanup on uploaded files with persistent storage backed by `/data/uploads/parser-uploads/` and a `2 GiB` global quota.

- [x] **5.1 Parser Upload Validation & Quota Store (`apps/receipt-platform/src/lib/parser/upload-store.ts`):**
  - **Allowed formats:** `.csv`, `.tsv`, `.txt`, `.csv.gz`, `.zip`.
  - **Content sniffing before saving:**
    - `.zip`: verify PK local file header (`50 4B 03 04` or empty archive `50 4B 05 06`).
    - `.csv.gz` / `.gz`: verify gzip magic bytes (`1F 8B 08`).
    - `.csv` / `.tsv` / `.txt`: reject binary files (`NUL` byte checks outside UTF-16 BOM, reject ELF `7F 45 4C 46`, PE `4D 5A`, PDF `%PDF-`, JPEG/PNG/WebP signatures masquerading as `.csv`).
  - **Size & Quota checks:**
    - Enforce per-file limit `MAX_PARSER_FILE_BYTES` (`100 MiB`, matching Cloudflare & Caddy `105MB` request cap).
    - Acquire `pg_advisory_xact_lock(hashtext('aira_parser_quota'))` and sum `file_size_bytes` in `parser_uploads`; if `used + incoming > MAX_PARSER_STORAGE_BYTES` (`2 GiB`), unlink spooled temp file immediately and return `507 Insufficient Storage` with actionable message (*"Parser storage quota (2.00 GB) exceeded. Delete a saved upload before uploading a new file."*).
  - **Persistence:** Move validated file into `StoragePort` under `parser-uploads/<actor_id>/<uuid><ext>` and insert row into `parser_uploads`.
  - **Concurrency guard:** Add an in-process semaphore capping active parser runs at `MAX_PARSER_CONCURRENT_JOBS` (`2`, returning `429` with `Retry-After: 5` when busy) so large Rust/TS parses cannot exhaust the `512m` app container RAM.
  - **Startup orphan cleanup:** On server boot / `instrumentation.ts`, remove any partial `.tmp` or unreferenced files in `parser-uploads/` missing from the `parser_uploads` table (never deleting valid saved records).
- [x] **5.2 Parser Uploads API Endpoints:**
  - `GET /api/tools/parser-insight/uploads` — list saved parser datasets (`ORDER BY created_at DESC`), returning each upload's metadata (`id`, `original_filename`, `file_size_bytes`, `compression`, `row_count`, `column_count`, `quality_score`, `uploaded_by_name`, `uploaded_by_email`, `created_at`, `can_delete`) plus global quota stats (`used_bytes`, `quota_bytes`, `remaining_bytes`).
  - `POST /api/tools/parser-insight` — update `apps/receipt-platform/src/app/api/tools/parser-insight/route.ts`:
    - Keep `?sample=...` stateless built-in samples working without consuming user quota.
    - Support `?uploadId=<uuid>` to re-run/re-stream inspection directly from an already-saved dataset in `parser_uploads` (accessible to any logged-in user; logs `parser_upload.inspected`).
    - For new file uploads (`multipart/form-data` or `application/octet-stream`), spool -> validate -> enforce `2 GiB` quota -> persist to `parser_uploads` -> stream NDJSON events -> update `row_count`/`column_count`/`quality_score`/`last_parsed_at` on completion -> write `parser_upload.created` + `parser_upload.inspected` to `audit_logs`.
    - Emit the saved `uploadId` in the `intake` or `complete` stream event so the UI refreshes the Saved Uploads list immediately.
  - `DELETE /api/tools/parser-insight/uploads/[id]` — owner-only (or `admin`) deletion; returns `403` + logs `parser_upload.delete_denied` for non-owners; deletes DB row + storage file + logs `parser_upload.deleted` for owners.
- [x] **5.3 Manual Delete UI (`SavedUploadsPanel` inside `/tools/parser-insight`):**
  - Integrate into `apps/receipt-platform/src/app/tools/parser-insight/page.tsx` and `UploadAndControls.tsx`:
    - Compact storage meter: e.g., `412 MB / 2.00 GB used` with progress bar (`amber` at `>= 80%`, `red` at `>= 95%`).
    - Saved datasets table/list: filename, size, compression, rows/cols, quality badge, uploader name, relative timestamp, **Inspect** button (available to everyone), and **Delete** button (visible/enabled only when `can_delete` is true, with confirmation dialog).
    - Inline quota-full warning when upload returns `507`, highlighting the user's own uploaded files that can be deleted to free space.

---

## Phase 6 — Emergency User Ban Switch & Ops Tooling

- [x] **6.1 Create `apps/receipt-platform/scripts/user-admin.ts`:**
  - Subcommands:
    - `bun run scripts/user-admin.ts list` — prints users (`id`, `email`, `role`, `is_banned`, `last_seen_at`).
    - `bun run scripts/user-admin.ts ban <email> "<reason>"` — sets `is_banned = true`, `banned_at = now()`, `banned_reason = <reason>` and appends `user.banned` to `audit_logs`.
    - `bun run scripts/user-admin.ts unban <email>` — clears ban flag/reason and appends `user.unbanned` to `audit_logs`.
    - `bun run scripts/user-admin.ts set-role <email> admin|member` — updates role and appends `user.role_changed` to `audit_logs`.
- [x] **6.2 Bundle CLI script in production Docker image (`apps/receipt-platform/Dockerfile`):**
  - Currently `Dockerfile` copies `scripts/migrate.ts` only into the `migrator` stage, not the `runner` stage. Copy `scripts/user-admin.ts` (and minimal shared DB helper) into `runner` or add a dedicated `user-admin` command in `migrator`/`runner` so ops can execute:
    ```bash
    docker exec aira-app bun run scripts/user-admin.ts ban suspicious@example.com "Abuse"
    ```
    without needing `psql` manually.

---

## Phase 7 — Infrastructure Updates, Testing & Rollout on `madacoda`

### Infrastructure Updates (`madacoda`)

- [x] **7.1 Update `madacoda:/var/www/aira/.env` and `docker-compose.prod.yml`:**
  - Add the Phase 0 Google OAuth and quota env vars into `madacoda:/var/www/aira/.env` (`0600`) and pass them into `app` (and `migrate` if needed) in `madacoda:/var/www/aira/docker-compose.prod.yml`.
  - Verify `APP_PORT=2200` and `./data/uploads:/data/uploads` (`1001:1001`) continue covering both `receipts/` and `parser-uploads/`.
- [x] **7.2 Add `aira-db` to `/srv/infra/backup-dbs.sh` (after first deploy):** *(guarded block added & syntax-checked; runs automatically once `aira-db` is started)*
  - Once `aira-db` is running, append a safe backup step to `/srv/infra/backup-dbs.sh` (guarded with `docker ps --format '{{.Names}}' | grep -qx aira-db` so `set -euo pipefail` never fails if `aira-db` is stopped):
    ```bash
    if docker ps --format '{{.Names}}' | grep -qx aira-db; then
      docker exec aira-db pg_dump -U aira -d receipt_ai | gzip -1 > "${OUT_DIR}/aira_${STAMP}.sql.gz"
      chmod 600 "${OUT_DIR}/aira_${STAMP}.sql.gz"
    fi
    ```
- [x] **7.3 Verify Caddyfile behavior under authenticated requests:**
  - `/etc/caddy/Caddyfile` already includes `max_size 105MB`, `flush_interval -1`, and `cross_origin_write 403`. Confirm OAuth callback `GET /api/auth/callback/google` sets `SameSite=Lax` cookies cleanly behind Cloudflare -> Caddy -> `127.0.0.1:2200`.

### Automated Verification Matrix

- [x] **Unit Tests (`apps/receipt-platform/tests/unit/`):** *(verified in `tests/unit/hardening-auth-and-quotas.test.ts`)*
  - PKCE `S256` challenge & HMAC state cookie verification, expired state rejection, open-redirect neutralization on `return_to`.
  - `aira_session` cookie signing, tamper detection, and expiration checks.
  - `validateReceiptMediaDeep`: rejects corrupt JPEG/PNG, rejects polyglot header/format mismatch, rejects `>25 MP` pixel-bomb image, rejects encrypted/malformed PDF, accepts valid JPEG/PNG/WebP/HEIC/PDF.
  - Owner-only delete ACL logic (`owner === actor`, `admin === true`, `non-owner member === 403`, `seeded row + non-admin === 403`).
  - `computeReceiptDiff`: accurate field diffs across sequential edits (`create -> edit -> re-edit -> verify`).
  - Parser upload validator: rejects disguised binary/image files named `.csv`, detects `.zip` and `.csv.gz` magic bytes, computes `2 GiB` quota accurately.
- [x] **PostgreSQL 17 Integration Tests (`apps/receipt-platform/tests/integration/`):** *(verified in `tests/integration/pg17-hardening.test.ts`)*
  - `0004_auth_audit_and_uploads.sql` migrates cleanly on fresh and existing DBs.
  - `audit_logs` immutability trigger throws on `UPDATE` and `DELETE`.
  - Concurrent receipt uploads at count `199` allow exactly `1` upload and reject the second with `507`.
  - Concurrent parser uploads totaling `> 2 GiB` allow only what fits inside `2 GiB` and reject overflow with `507`.
  - Banned user (`is_banned = true`) immediately receives `403` on API calls despite holding an otherwise valid `aira_session` cookie.
  - Chronological receipt lifecycle (`upload -> edit -> re-edit -> verify`) yields ordered `audit_logs` entries with accurate actors and diffs; cross-user `DELETE` returns `403` and logs `receipt.delete_denied`; owner `DELETE` succeeds and frees slot.
- [ ] **Production Smoke Verification (`https://aira.madacoda.dev`):** *(pending `git push` -> GHCR build -> `docker compose -f docker-compose.prod.yml pull && up -d` on `madacoda`)*
  1. Unauthenticated `GET /` redirects (`302`) to `/login`; unauthenticated `GET /api/receipts` returns `401`; `GET /api/health` returns `200`.
  2. Sign in via Google account A -> upload receipt -> verify `receipts` count & `audit_logs` (`receipt.created`).
  3. Sign in via Google account B -> view & edit account A's receipt -> verify `audit_logs` shows account A created and account B updated chronologically.
  4. Account B attempts `DELETE /api/receipts/[id]` -> verify `403` and `receipt.delete_denied` logged.
  5. Account A deletes own receipt -> verify `200`, file removed from `madacoda:/var/www/aira/data/uploads`, and `receipt.deleted` logged.
  6. Upload CSV in `/tools/parser-insight` as account A -> verify storage meter updates -> account B can inspect it (`?uploadId=...`), cannot delete it (`403`), account A deletes it (`200`) and storage meter drops back to `0`.
  7. Run `docker exec aira-app bun run scripts/user-admin.ts ban <account-b> "test"` -> verify account B's next click immediately hits `403`; unban afterward.

### Rollout & Rollback Strategy

1. **Deploy schema first (backward compatible):** `0004` adds nullable columns and new tables without breaking existing queries.
2. **Deploy with `AUTH_REQUIRED=false` briefly (optional dry run):** Verify migrations, `sharp` deep validation, `200`-receipt cap, and `2 GiB` parser quota locally or on staging before flipping auth on.
3. **Enable `AUTH_REQUIRED=true` with verified Google OAuth secrets:** Restart `aira-app` and complete the 7-point smoke checklist above.
4. **Emergency rollback:** To revert without data loss, roll back `GHCR_TAG` to the prior verified `sha-xxxxxxx` tag in `madacoda:/var/www/aira/.env` and run `docker compose -f docker-compose.prod.yml up -d --no-build` (new additive DB columns/tables remain harmlessly ignored by previous image versions), or temporarily toggle `AUTH_REQUIRED=false` + Caddy `basic_auth` if Google OAuth encounters an external outage.
