// ============================================================================
// Nativize Migration — hosted transfer engine.
//
// Reads from the user's temporary migrate-helper (in their Lovable/source
// Supabase project) and writes into their TARGET Supabase project: database
// schema + rows, auth users (password hashes intact), and storage objects.
//
// Driven in resumable batches by the browser so each invocation stays well
// under the edge-function time limit and the UI shows real progress.
//
// SAFETY / PRIVACY:
//  - Source, target, and helper credentials are received per call over HTTPS,
//    used transiently, and NEVER stored or logged. Errors are redacted.
//  - Requires the Nativize user's JWT + ownership of a paid migration project
//    (Max subscription or a consumed single-migration credit).
//  - Non-destructive to the source. Target writes use INSERT ... ON CONFLICT
//    DO NOTHING and CREATE ... IF NOT EXISTS so re-runs are safe.
// ============================================================================
import postgres from "https://deno.land/x/postgresjs@v3.4.5/mod.js";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4?target=deno";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENT_RE = /^[A-Za-z0-9_]{1,63}$/;
const DATA_BATCH = 2_000;
const AUTH_BATCH = 1_000;
const AUTH_INSERT_BATCH = 100;
const MIGRATION_RATE_LIMIT_HITS = 5_000;
const STORAGE_BATCH = 4;      // objects per call (each fetched + uploaded)
const STORAGE_CHUNK_BYTES = 1_000_000;
const MAX_STORAGE_OBJECT_BYTES = 100 * 1024 * 1024;

class SourceHelperError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "SourceHelperError";
    this.status = status;
  }
}

function env(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
function ident(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error("Unsafe identifier");
  return '"' + name + '"';
}
// Redact anything credential-shaped before it can reach a response or log.
function redact(msg: string): string {
  return String(msg || "")
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "postgresql://***")
    .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, "***")
    .replace(/sb_(?:secret|publishable)_[A-Za-z0-9_-]+/g, "***")
    .replace(/nzmig_[a-f0-9]+/g, "***")
    .slice(0, 300);
}
function requestIp(req: Request): string {
  return (req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "unknown")
    .split(",")[0].trim().replace(/[^a-zA-Z0-9._:-]/g, "-").slice(0, 80) || "unknown";
}

// A source helper endpoint the user controls. Restricted to https + Supabase
// functions hosts so this cannot be pointed at arbitrary internal services.
function safeHelperUrl(raw: unknown): string {
  const s = String(raw || "").trim();
  let u: URL;
  try { u = new URL(s); } catch { throw new Error("Invalid helper URL."); }
  if (u.protocol !== "https:" || u.username || u.password || u.port) throw new Error("Helper URL must be HTTPS without credentials or a custom port.");
  if (!/\.functions\.supabase\.co$|\.supabase\.co$/.test(u.hostname)) {
    throw new Error("Helper URL must be a Supabase edge function URL.");
  }
  return u.toString();
}
function safeTargetUrl(raw: unknown): string {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  let u: URL;
  try { u = new URL(s); } catch { throw new Error("Invalid target project URL."); }
  if (u.protocol !== "https:" || !/\.supabase\.co$/.test(u.hostname)) throw new Error("Target must be a https Supabase URL.");
  return u.origin;
}
function assertConn(raw: unknown): string {
  const s = String(raw || "").trim();
  if (!/^postgres(?:ql)?:\/\/.+@.+\/.+/i.test(s)) throw new Error("Invalid Postgres connection string.");
  if (s.length > 600) throw new Error("Connection string too long.");
  return s;
}

function sourceProjectRef(helperUrl: string): string {
  return new URL(helperUrl).hostname.split(".")[0];
}

function databaseProjectRef(connection: string): string | undefined {
  const url = new URL(connection);
  const direct = url.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/);
  if (direct) return direct[1];
  if (url.hostname.endsWith(".pooler.supabase.com")) return url.username.match(/^postgres\.([a-z0-9]+)$/)?.[1];
}

function retryableHelperStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || status === 546;
}
function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function helperFetch(url: string, key: string, payload: Record<string, unknown>, retries = 2): Promise<Response> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", "x-migrate-key": key },
      body: JSON.stringify(payload),
    }).catch((e) => {
      throw new SourceHelperError(503, "Source helper network error: " + redact((e as Error).message));
    });
    if (response.ok || !retryableHelperStatus(response.status) || attempt === retries) return response;
    await delay(400 * (attempt + 1));
  }
  throw new SourceHelperError(503, "Source helper did not respond.");
}
async function callHelper(url: string, key: string, payload: Record<string, unknown>, retries = 2): Promise<Record<string, unknown>> {
  const res = await helperFetch(url, key, payload, retries);
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) }; }
  if (!res.ok) throw new SourceHelperError(res.status, "Source helper: " + redact(String(data.error || res.status)));
  return data;
}
async function callHelperPage(url: string, key: string, payload: Record<string, unknown>, preferredLimit: number) {
  const limits = Array.from(new Set([preferredLimit, 1000, 500, 250, 100, 50].filter((n) => n > 0 && n <= preferredLimit)));
  let last: SourceHelperError | null = null;
  for (const limit of limits) {
    try {
      const data = await callHelper(url, key, { ...payload, limit });
      return { data, limit };
    } catch (e) {
      if (!(e instanceof SourceHelperError) || !retryableHelperStatus(e.status)) throw e;
      last = e;
    }
  }
  throw last || new Error("Source helper failed.");
}
async function fetchStorageObject(helperUrl: string, helperKey: string, bucket: string, name: string) {
  let chunkError: unknown = null;
  try {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let total = 0;
    let contentType = "application/octet-stream";
    for (let part = 0; part < 200; part++) {
      const chunk = await callHelper(helperUrl, helperKey, { action: "storage_object_chunk", bucket, name, offset, limit: STORAGE_CHUNK_BYTES }, 2);
      const b64 = String(chunk.base64 || "");
      total = Number(chunk.total || total || 0);
      contentType = String(chunk.contentType || contentType);
      if (total > MAX_STORAGE_OBJECT_BYTES) throw new Error("file is larger than the current 100 MB migration limit");
      if (b64) {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
        chunks.push(bytes);
      }
      if (chunk.done === true) {
        const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let pos = 0;
        for (const c of chunks) { body.set(c, pos); pos += c.length; }
        return { body, contentType, size: total || body.length };
      }
      offset = Number(chunk.next || (offset + STORAGE_CHUNK_BYTES));
    }
    throw new Error("file required too many chunks");
  } catch (e) {
    chunkError = e;
  }

  try {
    const signed = await callHelper(helperUrl, helperKey, { action: "storage_signed_url", bucket, name }, 1);
    const signedUrl = String(signed.url || signed.signedURL || signed.signedUrl || "");
    if (signedUrl) {
      const res = await fetch(signedUrl);
      if (!res.ok) throw new Error("signed download failed " + res.status);
      const size = Number(res.headers.get("content-length") || 0);
      if (size > MAX_STORAGE_OBJECT_BYTES) throw new Error("file is larger than the current 100 MB migration limit");
      const bytes = new Uint8Array(await res.arrayBuffer());
      return { body: bytes, contentType: res.headers.get("content-type") || "application/octet-stream", size: size || bytes.length };
    }
  } catch (_signedErr) {
    // Fall through to the legacy helper path below. Existing pasted helpers do
    // not know the signed-url action yet.
  }

  try {
    // Back-compat for helpers pasted before chunk/signed downloads existed.
    const old = await callHelper(helperUrl, helperKey, { action: "storage_object", bucket, name }, 1);
    const b64 = String(old.base64 || "");
    const size = Number(old.size || 0);
    if (size > MAX_STORAGE_OBJECT_BYTES) throw new Error("file is larger than the current 100 MB migration limit");
    if (!b64 && size > 0) {
      throw new Error("Source helper returned an empty file body. Copy the latest migrate-helper code and retry this step.");
    }
    const bin = b64 ? atob(b64) : "";
    const bytes = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
    return { body: bytes, contentType: String(old.contentType || "application/octet-stream"), size };
  } catch (legacyErr) {
    if (legacyErr instanceof SourceHelperError && (retryableHelperStatus(legacyErr.status) || legacyErr.status === 401 || legacyErr.status === 403)) throw legacyErr;
    if (chunkError instanceof SourceHelperError && retryableHelperStatus(chunkError.status)) throw chunkError;
    throw new Error("Source helper could not download this storage object. Copy the latest migrate-helper code and retry this step. Last error: " + redact((legacyErr as Error).message || (chunkError as Error)?.message || "download failed"));
  }
}

async function checkRateLimit(supabase: ReturnType<typeof createClient<any>>, bucket: string) {
  const { error } = await supabase.rpc("nativize_check_rate_limit", { bucket, max_hits: MIGRATION_RATE_LIMIT_HITS, window_seconds: 900 });
  if (error && /too many requests/i.test(error.message || "")) {
    throw Object.assign(new Error("Too many migration requests. Wait a few minutes."), { status: 429 });
  }
}

// ---- Phase handlers -------------------------------------------------------
async function phaseTest(helperUrl: string, helperKey: string, conn: string, checkUsersAndStorage: boolean) {
  const ping = await callHelper(helperUrl, helperKey, { action: "ping" });
  const sql = postgres(conn, { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 10 });
  try {
    await sql`select 1`;
    const existing = await sql`select count(*)::int as n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'`;
    const targetTables = existing[0].n;
    let targetEmpty = targetTables === 0;
    if (targetEmpty && checkUsersAndStorage) {
      const [row] = await sql`select exists(select 1 from auth.users) or exists(select 1 from storage.buckets) as occupied`;
      targetEmpty = !row.occupied;
    }
    return {
      ok: true,
      source: { tables: ping.tables || 0, users: ping.users || 0, buckets: ping.buckets || 0, objects: ping.objects || 0 },
      targetTables,
      targetEmpty,
    };
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

async function phaseSchema(helperUrl: string, helperKey: string, conn: string) {
  const schema = await callHelper(helperUrl, helperKey, { action: "schema" });
  const sql = postgres(conn, { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 10 });
  const warnings: string[] = [];
  let applied = 0;
  async function run(stmt: string) {
    try { await sql.unsafe(stmt); applied++; }
    catch (e) { warnings.push(redact((e as Error).message)); }
  }
  async function runCritical(stmt: string, label: string) {
    try { await sql.unsafe(stmt); applied++; }
    catch (e) { throw new Error(label + ": " + redact((e as Error).message)); }
  }
  try {
    if ((schema.extensions as string[] || []).length) await run("create schema if not exists extensions");
    for (const ext of (schema.extensions as string[] || [])) await runCritical(ext, "Could not enable extension");
    await runCritical("set search_path to public, extensions", "Could not set schema search path");
    for (const t of (schema.types as string[] || [])) await run(t);
    for (const t of (schema.tables as Array<{ name: string; ddl: string }> || [])) await runCritical(t.ddl, "Could not create table " + t.name);
    const existing = await sql`select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE'`;
    const existingNames = new Set(existing.map((r: { table_name: string }) => String(r.table_name)));
    const tableNames = (schema.tableNames as string[] || []).filter((n) => IDENT_RE.test(n) && existingNames.has(n));
    return {
      ok: true, done: true, applied,
      tableNames,
      warnings: warnings.slice(0, 20),
    };
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

async function phaseData(helperUrl: string, helperKey: string, conn: string, tables: string[], cursor: { i: number; offset: number }) {
  const i = Math.max(0, cursor.i | 0);
  const offset = Math.max(0, cursor.offset | 0);
  if (i >= tables.length) return { ok: true, done: true };
  const name = tables[i];
  if (!IDENT_RE.test(name)) return { ok: true, done: false, cursor: { i: i + 1, offset: 0 } };
  const batch = await callHelperPage(helperUrl, helperKey, { action: "table", name, offset }, DATA_BATCH);
  const rows = (batch.data.rows as Record<string, unknown>[]) || [];
  const sql = postgres(conn, { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 10 });
  let inserted = 0; const warnings: string[] = [];
  try {
    if (rows.length) {
      try {
        await sql`insert into ${sql("public")}.${sql(name)} ${sql(rows)} on conflict do nothing`;
        inserted = rows.length;
      } catch (_e) {
        // Fall back to row-by-row so one bad row does not lose the batch.
        for (const r of rows) {
          try { await sql`insert into ${sql("public")}.${sql(name)} ${sql([r])} on conflict do nothing`; inserted++; }
          catch (e2) { warnings.push(name + ": " + redact((e2 as Error).message)); }
        }
        if (warnings.length) throw new Error("Could not copy rows from " + name + ": " + warnings[0]);
      }
    }
    const advanced = rows.length < batch.limit;
    return {
      ok: true,
      done: advanced && i + 1 === tables.length,
      cursor: advanced ? { i: i + 1, offset: 0 } : { i, offset: offset + rows.length },
      table: name,
      inserted,
      warnings: warnings.slice(0, 10),
    };
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

async function phaseAuth(helperUrl: string, helperKey: string, conn: string, cursor: { offset: number }) {
  const offset = Math.max(0, cursor.offset | 0);
  const batch = await callHelperPage(helperUrl, helperKey, { action: "auth_users", offset }, AUTH_BATCH);
  const rows = (batch.data.rows as Record<string, unknown>[]) || [];
  if (!rows.length) return { ok: true, done: true, inserted: 0 };
  const sql = postgres(conn, { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 10 });
  let inserted = 0; const warnings: string[] = [];
  try {
    for (let start = 0; start < rows.length; start += AUTH_INSERT_BATCH) {
      const group = rows.slice(start, start + AUTH_INSERT_BATCH);
      try {
        await sql`insert into ${sql("auth")}.${sql("users")} ${sql(group)} on conflict (id) do nothing`;
        inserted += group.length;
      } catch {
        // Keep per-user handling for batches containing a rejected account.
        for (const row of group) {
          try { await sql`insert into ${sql("auth")}.${sql("users")} ${sql([row])} on conflict (id) do nothing`; inserted++; }
          catch (error) { warnings.push("user " + redact((error as Error).message)); }
        }
      }
    }
    if (warnings.length) throw new Error("Could not copy auth users: " + warnings[0]);
    return { ok: true, done: rows.length < batch.limit, cursor: { offset: offset + rows.length }, inserted, warnings: warnings.slice(0, 10) };
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

type StorageObject = { bucket_id: string; name: string };
type StorageFailure = StorageObject & { reason: string };

async function uploadStorageObject(targetUrl: string, targetKey: string, file: StorageObject, obj: Awaited<ReturnType<typeof fetchStorageObject>>) {
  const path = encodeURIComponent(file.bucket_id) + "/" + file.name.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(targetUrl + "/storage/v1/object/" + path, {
    method: "POST",
    headers: { Authorization: "Bearer " + targetKey, apikey: targetKey, "Content-Type": obj.contentType, "x-upsert": "true" },
    body: obj.body,
  });
  if (!response.ok) throw new Error("Target upload failed (" + response.status + "). Check the destination storage settings and try again.");
}

async function retryStorageObject(helperUrl: string, helperKey: string, targetUrl: string, targetKey: string, value: unknown) {
  const file = value as Partial<StorageObject> | null;
  if (!file || typeof file.bucket_id !== "string" || !file.bucket_id || file.bucket_id.length > 255 || file.bucket_id.includes("/") ||
    typeof file.name !== "string" || file.name.length > 1024 || file.name.split("/").some((part) => !part || part === "." || part === "..")) {
    throw Object.assign(new Error("Invalid storage file."), { status: 400 });
  }
  const object = { bucket_id: file.bucket_id, name: file.name };
  const data = await fetchStorageObject(helperUrl, helperKey, object.bucket_id, object.name);
  await uploadStorageObject(targetUrl, targetKey, object, data);
  return { ok: true, done: true, uploaded: 1 };
}

async function phaseStorage(helperUrl: string, helperKey: string, targetUrl: string, targetKey: string, cursor: { i: number }, skipStorage: string[] = [], reportStorage = false) {
  // Build the full object list once (cheap) and page through it by index.
  const list = await callHelper(helperUrl, helperKey, { action: "storage_list" });
  const buckets = (list.buckets as Array<{ id: string; name: string; public: boolean }>) || [];
  const objects = (list.objects as StorageObject[]) || [];
  const i = Math.max(0, cursor.i | 0);
  const warnings: string[] = [];
  const failedFiles: StorageFailure[] = [];
  const skipped = new Set(skipStorage.map(String).filter((n) => n && n.length < 1024).slice(0, 200));

  if (i === 0) {
    // Create buckets first (idempotent).
    for (const b of buckets) {
      const bucketId = b.id || b.name;
      const res = await fetch(targetUrl + "/storage/v1/bucket", {
        method: "POST",
        headers: { Authorization: "Bearer " + targetKey, "Content-Type": "application/json", apikey: targetKey },
        body: JSON.stringify({ id: bucketId, name: b.name, public: !!b.public }),
      }).catch(() => null);
      if (res && !res.ok && res.status !== 409) {
        const errText = await res.text().catch(() => "");
        const exists = await fetch(targetUrl + "/storage/v1/bucket/" + encodeURIComponent(bucketId), {
          headers: { Authorization: "Bearer " + targetKey, apikey: targetKey },
        }).catch(() => null);
        if (!exists || !exists.ok) {
          throw new Error("Could not create storage bucket " + b.name + ": " + res.status + (errText ? " " + redact(errText) : ""));
        }
      }
      if (!res) throw new Error("Could not reach target storage while creating bucket " + b.name);
    }
  }

  let uploaded = 0;
  const end = Math.min(objects.length, i + STORAGE_BATCH);
  for (let j = i; j < end; j++) {
    const o = objects[j];
    if (!o || !o.name) continue;
    const skipKey = o.bucket_id + "/" + o.name;
    if (!reportStorage && (skipped.has(o.name) || skipped.has(skipKey))) {
      warnings.push("skipped unreadable storage file " + skipKey);
      continue;
    }
    let obj: Awaited<ReturnType<typeof fetchStorageObject>>;
    try { obj = await fetchStorageObject(helperUrl, helperKey, o.bucket_id, o.name); }
    catch (e) {
      const msg = redact((e as Error).message);
      if (/Source helper could not download this storage object|download failed 400/i.test(msg)) {
        if (reportStorage) failedFiles.push({ bucket_id: o.bucket_id, name: o.name, reason: msg });
        warnings.push("skipped unreadable storage file " + skipKey + ": source storage returned an unrecoverable download error");
        continue;
      }
      throw new Error("Storage file " + o.name + ": " + msg);
    }
    try { await uploadStorageObject(targetUrl, targetKey, o, obj); uploaded++; }
    catch (e) { throw new Error("Storage file " + o.name + ": " + redact((e as Error).message)); }
  }
  return { ok: true, done: end >= objects.length, cursor: { i: end }, total: objects.length, processed: end, uploaded, failedFiles, warnings: reportStorage ? [] : warnings };
}

async function phaseFinalize(helperUrl: string, helperKey: string, conn: string) {
  const schema = await callHelper(helperUrl, helperKey, { action: "schema" });
  const sql = postgres(conn, { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 10 });
  const warnings: string[] = []; let applied = 0;
  async function run(stmt: string) {
    try { await sql.unsafe(stmt); applied++; }
    catch (e) { warnings.push(redact((e as Error).message)); }
  }
  try {
    for (const c of (schema.constraints as string[] || [])) await run(c);
    for (const ix of (schema.indexes as string[] || [])) await run(ix);
    for (const r of (schema.rls as string[] || [])) await run(r);
    for (const s of (schema.sequences as Array<{ name: string; value: number }> || [])) {
      if (IDENT_RE.test(s.name) && Number.isFinite(s.value)) {
        await run("select setval('public." + ident(s.name) + "', " + Math.max(1, Math.floor(s.value)) + ", true)");
      }
    }
    return { ok: true, done: true, applied, warnings: warnings.slice(0, 20) };
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt) { await checkRateLimit(admin, `migrun-anon:${requestIp(req)}`); return json({ error: "Sign in required." }, 401); }
    const { data: userData, error: userErr } = await admin.auth.getUser(jwt);
    if (userErr || !userData.user) return json({ error: "Invalid session." }, 401);
    const userId = userData.user.id;

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const phase = String(body.phase || "");
    const projectId = String(body.projectId || "");
    await checkRateLimit(admin, UUID_RE.test(projectId) ? `migrun:${userId}:${projectId}` : `migrun:${userId}`);

    let targetRef: string | null = null;
    if (phase === "test" && !projectId) {
      // Connection tests run before a project/credit is created — gate on entitlement only.
      const [max, credits] = await Promise.all([
        admin.from("billing_entitlements").select("status").eq("user_id", userId).eq("plan_id", "max").maybeSingle(),
        admin.from("migration_credits").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", "unused"),
      ]);
      const hasAccess = ["active", "trialing"].includes(String(max.data?.status || "").toLowerCase()) || (credits.count || 0) > 0;
      if (!hasAccess) return json({ error: "Migration access required (Max or a single-migration credit)." }, 402);
    } else {
      // Every write phase requires an owned project. Creating it already
      // consumed a credit (or the user is on Max), so ownership = paid.
      if (!UUID_RE.test(projectId)) return json({ error: "Invalid project." }, 400);
      const { data: project } = await admin
        .from("migration_projects").select("id,user_id,target_project_ref").eq("id", projectId).eq("user_id", userId).maybeSingle();
      if (!project) return json({ error: "Migration project not found for your account." }, 403);
      targetRef = project.target_project_ref;
    }
    const helperUrl = safeHelperUrl(body.helperUrl);
    const helperKey = String(body.helperKey || "");
    if (!/^nzmig_[a-f0-9]{8,}$/.test(helperKey)) return json({ error: "Invalid helper access key." }, 400);
    const suppliedTarget = body.targetUrl ? safeTargetUrl(body.targetUrl) : "";
    const dbPhase = ["test", "schema", "data", "auth", "finalize"].includes(phase);
    const connection = dbPhase ? assertConn(body.targetConn) : "";
    const connectionRef = connection ? databaseProjectRef(connection) : undefined;
    const sourceRef = sourceProjectRef(helperUrl);
    if (suppliedTarget === "https://" + sourceRef + ".supabase.co" || connectionRef === sourceRef || targetRef === sourceRef) {
      return json({ error: "The source and destination must be different Supabase projects." }, 400);
    }
    if (targetRef && suppliedTarget !== "https://" + targetRef + ".supabase.co") {
      return json({ error: "Use the original destination Supabase project to continue this migration." }, 400);
    }
    if (dbPhase && targetRef && connectionRef !== targetRef) {
      return json({ error: "The database connection does not match this migration's destination." }, 400);
    }

    let result: Record<string, unknown>;
    if (phase === "test") {
      result = await phaseTest(helperUrl, helperKey, connection, body.sourceProvider === "supabase-src" && !projectId);
    } else if (phase === "schema") {
      result = await phaseSchema(helperUrl, helperKey, connection);
    } else if (phase === "data") {
      const tables = (Array.isArray(body.tables) ? body.tables : []).map(String).filter((n) => IDENT_RE.test(n)).slice(0, 2000);
      result = await phaseData(helperUrl, helperKey, connection, tables, (body.cursor as { i: number; offset: number }) || { i: 0, offset: 0 });
    } else if (phase === "auth") {
      result = await phaseAuth(helperUrl, helperKey, connection, (body.cursor as { offset: number }) || { offset: 0 });
    } else if (phase === "storage") {
      const skipStorage = (Array.isArray(body.skipStorage) ? body.skipStorage : []).map(String).slice(0, 200);
      result = await phaseStorage(helperUrl, helperKey, safeTargetUrl(body.targetUrl), String(body.targetKey || ""), (body.cursor as { i: number }) || { i: 0 }, skipStorage, body.reportStorage === true);
    } else if (phase === "storage_retry") {
      result = await retryStorageObject(helperUrl, helperKey, safeTargetUrl(body.targetUrl), String(body.targetKey || ""), body.file);
    } else if (phase === "finalize") {
      result = await phaseFinalize(helperUrl, helperKey, connection);
    } else {
      return json({ error: "Unknown phase." }, 400);
    }

    // Best-effort audit breadcrumb (no credentials, no data).
    if (UUID_RE.test(projectId)) {
      await admin.from("migration_audit_logs").insert({
        project_id: projectId, user_id: userId, action: "run_" + phase,
        meta: { done: result.done === true, inserted: result.inserted || null, processed: result.processed || null },
      }).then(() => {}, () => {});
    }

    return json(result);
  } catch (err) {
    const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 500;
    return json({ error: redact(err instanceof Error ? err.message : "Migration step failed.") }, status);
  }
});
