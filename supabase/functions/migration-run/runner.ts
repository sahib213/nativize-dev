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
//    used transiently in normal mode. Opt-in background jobs hold short-lived
//    encrypted credentials in a service-only table. Errors are redacted.
//  - Requires the Nativize user's JWT + ownership of a paid migration project
//    (Max subscription or a consumed single-migration credit).
//  - Non-destructive to the source. Target writes use INSERT ... ON CONFLICT
//    DO NOTHING and CREATE ... IF NOT EXISTS so re-runs are safe.
// ============================================================================
import postgres from "https://deno.land/x/postgresjs@v3.4.5/mod.js";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4?target=deno";
import { bucketLimitIssues, compareBucket, compareObjects, compareTable, dependencyOrder, type BucketInfo, type TableInfo, type ObjectInfo } from "./inspection.ts";
import { advance, newCheckpoint, openCredentials, sealCredentials, type JobState } from "./background.ts";
import { buildFixtureSql, type FixtureTable } from "./sandbox.ts";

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
const MAX_REQUEST_BYTES = 160_000;
const DATABASE_OPTIONS = { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 10 };
type Admin = ReturnType<typeof createClient<any>>;
type JobCredentials = { helperUrl: string; helperKey: string; connection: string; targetUrl: string; targetKey: string; schemaOnly: boolean };

function runnerAuth(req: Request) {
  const expected = Deno.env.get("MIGRATION_RUNNER_TOKEN") || "";
  const supplied = req.headers.get("Authorization") || "";
  if (expected.length < 40 || supplied.length !== expected.length + 7) return false;
  const a = new TextEncoder().encode("Bearer " + expected), b = new TextEncoder().encode(supplied);
  return a.reduce((diff, n, i) => diff | (n ^ b[i]), 0) === 0;
}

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
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const reader = req.body?.getReader();
  if (!reader) throw Object.assign(new Error("Request body is required."), { status: 400 });
  const decoder = new TextDecoder();
  let size = 0, jsonText = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_REQUEST_BYTES) { await reader.cancel(); throw Object.assign(new Error("Migration request is too large."), { status: 413 }); }
    jsonText += decoder.decode(value, { stream: true });
  }
  try {
    const body = JSON.parse(jsonText + decoder.decode());
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch { throw Object.assign(new Error("Invalid migration request."), { status: 400 }); }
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
  if (s.length > 300) throw new Error("Helper URL is too long.");
  let u: URL;
  try { u = new URL(s); } catch { throw new Error("Invalid helper URL."); }
  if (u.protocol !== "https:" || u.username || u.password || u.port) throw new Error("Helper URL must be HTTPS without credentials or a custom port.");
  if (!/^[a-z0-9]{18,24}\.(?:functions\.)?supabase\.co$/.test(u.hostname) || !/^\/(?:functions\/v1\/)?migrate-helper\/?$/.test(u.pathname) || u.search || u.hash) {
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
  const url = new URL(s);
  if (!databaseProjectRef(s) || (url.port && !["5432", "6543"].includes(url.port)) || url.searchParams.has("host") || url.searchParams.has("port")) {
    throw new Error("Use a Supabase Direct or Session pooler connection string.");
  }
  for (const [key] of url.searchParams) if (key !== "sslmode") throw new Error("Use an unmodified Supabase connection string.");
  url.searchParams.set("sslmode", "require");
  return url.toString();
}

function sourceProjectRef(helperUrl: string): string {
  return new URL(helperUrl).hostname.split(".")[0];
}

function databaseProjectRef(connection: string): string | undefined {
  const url = new URL(connection);
  const direct = url.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/);
  if (direct) return direct[1];
  if (/^[a-z0-9.-]+\.pooler\.supabase\.com$/.test(url.hostname)) return url.username.match(/^postgres\.([a-z0-9]{18,24})$/)?.[1];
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
      signal: AbortSignal.timeout(30_000),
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
      const parsed = new URL(signedUrl);
      const ref = sourceProjectRef(helperUrl);
      if (parsed.protocol !== "https:" || ![ref + ".supabase.co", ref + ".storage.supabase.co"].includes(parsed.hostname) || parsed.username || parsed.password || parsed.port) throw new Error("Invalid source storage URL.");
      const res = await fetch(parsed, { redirect: "error", signal: AbortSignal.timeout(50_000) });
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
  const sql = postgres(conn, DATABASE_OPTIONS);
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

async function destinationInventory(sql: ReturnType<typeof postgres>): Promise<{ tables: TableInfo[]; buckets: BucketInfo[]; users: number }> {
  const tables = await sql<TableInfo[]>`select c.relname as name, c.relrowsecurity as rls, (select count(*)::int from pg_policy p where p.polrelid=c.oid) as policies from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and not c.relispartition order by c.relname limit 2001`;
  const buckets = await sql<BucketInfo[]>`select b.id, b.public, b.file_size_limit::text as file_size_limit, b.allowed_mime_types, count(o.name)::int as objects from storage.buckets b left join storage.objects o on o.bucket_id=b.id group by b.id order by b.id limit 2001`;
  const [counts] = await sql`select (select count(*)::int from auth.users) as users`;
  return { tables, buckets, users: counts.users as number };
}

type Inventory = { tables: TableInfo[]; buckets: BucketInfo[]; extensions: { name: string }[]; users: number; oversized: number };

async function phasePreflight(helperUrl: string, helperKey: string, conn: string, limitMiB?: unknown, schemaOnly = false) {
  const source = await callHelper(helperUrl, helperKey, { action: "inventory", maxBytes: MAX_STORAGE_OBJECT_BYTES }) as unknown as Inventory;
  if (!Array.isArray(source.tables) || !Array.isArray(source.buckets)) throw new Error("Deploy the latest source helper to run preflight.");
  const sql = postgres(conn, DATABASE_OPTIONS);
  try {
    const available = new Set((await sql`select name from pg_available_extensions`).map((row: { name: string }) => row.name));
    const targets = await destinationInventory(sql);
    const issues = [];
    for (const { name } of source.extensions) if (!available.has(name)) issues.push({ level: "block", text: `Extension unavailable at destination: ${name}` });
    for (const { name } of source.tables) if (!IDENT_RE.test(name)) issues.push({ level: "block", text: `Unsupported table name: ${name}` });
    const unsupportedPartitions = source.tables.filter((table) => table.partitioned);
    if (unsupportedPartitions.length) issues.push({ level: "block", text: "Partitioned tables need a separate schema migration: " + unsupportedPartitions.slice(0, 10).map((table) => table.name).join(", ") });
    const noPrimaryKey = source.tables.filter((table) => table.has_pk === false).length;
    if (noPrimaryKey) issues.push({ level: "warn", text: `${noPrimaryKey} tables lack primary keys. Final sync will skip those tables, and retries may duplicate rows in tables without a unique constraint.` });
    if (source.tables.length > 2000 || source.buckets.length > 2000) issues.push({ level: "block", text: "Source exceeds the migration inventory limit." });
    if (!schemaOnly) {
      if (source.oversized) issues.push({ level: "warn", text: `${source.oversized} files exceed Nativize's 100 MiB transfer limit. Move them separately.` });
      const limit = Number(limitMiB);
      const globalLimit = Number.isFinite(limit) && limit > 0 && limit <= 500_000 ? Math.floor(limit * 1_048_576) : null;
      issues.push(...bucketLimitIssues(source.buckets, targets.buckets, globalLimit));
      if (source.buckets.length && !globalLimit) issues.push({ level: "warn", text: "The project-wide upload limit and remaining storage quota were not verified. Check destination Storage Settings." });
    }
    if (targets.tables.length || targets.buckets.length || targets.users) issues.push({ level: "warn", text: "Destination already contains tables, buckets, or accounts." });
    return { ok: true, done: true, blocked: issues.some((issue) => issue.level === "block"), unsafeRetry: noPrimaryKey > 0, issues: issues.slice(0, 80), tables: source.tables.length, buckets: source.buckets.length };
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

async function phaseVerify(helperUrl: string, helperKey: string, conn: string, cursor: { section?: string; i?: number; after?: string; name?: string }, schemaOnly: boolean) {
  const sql = postgres(conn, DATABASE_OPTIONS);
  try {
    const section = cursor.section || "inventory";
    if (section === "inventory") {
      const source = await callHelper(helperUrl, helperKey, { action: "inventory", maxBytes: MAX_STORAGE_OBJECT_BYTES }) as unknown as Inventory;
      if (!Array.isArray(source.tables) || !Array.isArray(source.buckets)) throw new Error("Deploy the latest source helper to verify this transfer.");
      const target = await destinationInventory(sql);
      const tables = source.tables.slice(0, 2000);
      const buckets = schemaOnly ? [] : source.buckets.slice(0, 2000);
      const sourceTables = new Set(tables.map((row) => row.name));
      const sourceBuckets = new Set(buckets.map((row) => row.id));
      const rows = [
        ...(schemaOnly ? [] : [{ kind: "auth", name: "Auth accounts", source: source.users, target: target.users, issues: source.users === target.users ? [] : ["Account counts differ"] }]),
        ...target.tables.filter((row) => !sourceTables.has(row.name)).map((row) => ({ kind: "table", name: row.name, issues: ["Only at destination"] })),
        ...(schemaOnly ? [] : target.buckets.filter((row) => !sourceBuckets.has(row.id)).map((row) => ({ kind: "bucket", name: row.id, issues: ["Only at destination"] }))),
      ];
      return { ok: true, done: false, tables, buckets, rows: rows.slice(0, 100), issueCount: rows.filter((row) => row.issues.length).length,
        incomplete: source.tables.length > 2000 || target.tables.length > 2000 || (!schemaOnly && (source.buckets.length > 2000 || target.buckets.length > 2000)) };
    }
    const name = String(cursor.name || "");
    if (section === "table" && IDENT_RE.test(name)) {
      const [target] = await sql<TableInfo[]>`select c.relname as name, c.relrowsecurity as rls, (select count(*)::int from pg_policy p where p.polrelid=c.oid) as policies from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname=${name} and c.relkind in ('r','p')`;
      const source = (cursor as { table?: TableInfo }).table;
      if (!source || source.name !== name) throw new Error("Invalid table check.");
      const src = schemaOnly ? null : (await callHelper(helperUrl, helperKey, { action: "table_count", name })).count;
      if (!schemaOnly && typeof src !== "string") throw new Error("Source table count is unavailable.");
      const dest = target && !schemaOnly ? String((await sql`select count(*)::text as count from ${sql("public")}.${sql(name)}`)[0].count) : null;
      const row = compareTable(source, target, src as string | null, dest);
      return { ok: true, done: true, rows: [row], issueCount: row.issues.length ? 1 : 0 };
    }
    if (section === "bucket" && !schemaOnly && name.length > 0 && name.length <= 255) {
      const after = String(cursor.after || "");
      if (after.length > 1024) throw new Error("Storage manifest cursor is too long.");
      const batch = await callHelper(helperUrl, helperKey, { action: "storage_manifest", bucket: name, after });
      if (!Array.isArray(batch.objects)) throw new Error("Source storage manifest is unavailable.");
      const objects = batch.objects as ObjectInfo[];
      const next = typeof batch.after === "string" && batch.after !== after ? batch.after : null;
      const names = objects.map((object) => object.name);
      const dest = names.length ? await sql<ObjectInfo[]>`select name, metadata->>'size' as size from storage.objects where bucket_id=${name} and name in ${sql(names)}` : [];
      const mismatch = compareObjects(objects, dest);
      const rows: Array<{ kind: string; name: string; issues: string[]; source?: number | null; target?: number | null }> = mismatch.map((row) => ({ kind: "file", name: name + "/" + row.name, issues: [row.issue] }));
      if (!after) {
        const [target] = await sql<BucketInfo[]>`select b.id, b.public, b.file_size_limit::text as file_size_limit, b.allowed_mime_types, count(o.name)::int as objects from storage.buckets b left join storage.objects o on o.bucket_id=b.id where b.id=${name} group by b.id`;
        const source = (cursor as { bucket?: BucketInfo }).bucket;
        if (!source || source.id !== name) throw new Error("Invalid bucket check.");
        const summary = compareBucket(source, target);
        if (summary.issues.length) rows.push(summary);
      }
      return { ok: true, done: !next, after: next, rows: rows.slice(0, 100), issueCount: rows.length };
    }
    throw new Error("Unsupported verification check.");
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

async function phaseSchema(helperUrl: string, helperKey: string, conn: string) {
  const schema = await callHelper(helperUrl, helperKey, { action: "schema" });
  const sql = postgres(conn, DATABASE_OPTIONS);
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
    for (const s of (schema.sequences as Array<{ name: string }> || [])) if (IDENT_RE.test(s.name)) await runCritical("create sequence if not exists public." + ident(s.name), "Could not create sequence " + s.name);
    const before = new Set((await sql`select tablename from pg_tables where schemaname='public'`).map((r: { tablename: string }) => r.tablename));
    const newlyProtected: string[] = [];
    for (const t of (schema.tables as Array<{ name: string; ddl: string }> || [])) {
      if (!IDENT_RE.test(t.name)) throw new Error("Unsupported source table name.");
      if (before.has(t.name)) continue;
      try {
        await sql.begin(async (tx: ReturnType<typeof postgres>) => {
          await tx`set local search_path to public, extensions`;
          await tx`set local lock_timeout to '5s'`;
          await tx.unsafe(t.ddl);
          await tx.unsafe("alter table public." + ident(t.name) + " enable row level security");
        });
        newlyProtected.push(t.name);
        applied++;
      } catch (e) { throw new Error("Could not create table " + t.name + ": " + redact((e as Error).message)); }
    }
    if (newlyProtected.length && !Array.isArray(schema.unprotectedTables)) warnings.push("New destination tables have RLS enabled. Run verification and review any RLS differences before going live.");
    const unprotected = Array.isArray(schema.unprotectedTables) ? schema.unprotectedTables : [];
    newlyProtected.filter((name) => unprotected.includes(name)).slice(0, 10).forEach((name) => warnings.push(name + ": source RLS was off; destination RLS stays enabled for safety."));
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

async function phaseData(helperUrl: string, helperKey: string, conn: string, tables: string[], cursor: { i: number; offset: number }, finalSync = false) {
  const i = Math.max(0, cursor.i | 0);
  const offset = Math.max(0, cursor.offset | 0);
  if (i >= tables.length) return { ok: true, done: true };
  const name = tables[i];
  if (!IDENT_RE.test(name)) return { ok: true, done: false, cursor: { i: i + 1, offset: 0 } };
  const batch = await callHelperPage(helperUrl, helperKey, { action: "table", name, offset, finalSync }, DATA_BATCH);
  const rows = (batch.data.rows as Record<string, unknown>[]) || [];
  const sql = postgres(conn, { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 10 });
  let inserted = 0; const warnings: string[] = [];
  try {
    if (finalSync) {
      const nextTable = { i: i + 1, offset: 0 };
      if (batch.data.noPrimaryKey) return { ok: true, done: i + 1 === tables.length, cursor: nextTable, table: name, inserted: 0, warnings: [name + ": skipped final sync (no primary key)."] };
      const primary = Array.isArray(batch.data.primaryKey) ? batch.data.primaryKey.map(String) : [];
      if (!primary.length) throw new Error("Deploy the latest source helper before final sync.");
      const columns = await sql`select column_name from information_schema.columns where table_schema='public' and table_name=${name} and is_generated='NEVER'`;
      const fields = (columns as { column_name: string }[]).map((col) => String(col.column_name)).filter((key) => IDENT_RE.test(key) && rows.length > 0 && Object.hasOwn(rows[0], key));
      if (rows.length) {
        if (!primary.every((key) => fields.includes(key))) throw new Error("Destination primary key does not match " + name);
        const mutable = fields.filter((key) => !primary.includes(key));
        const assignments = mutable.map((key) => ident(key) + "=excluded." + ident(key)).join(",");
        const onConflict = sql.unsafe(assignments ? "do update set " + assignments : "do nothing");
        for (let start = 0; start < rows.length; start += 100) {
          const group = rows.slice(start, start + 100).map((row) => Object.fromEntries(fields.map((key) => [key, row[key]])));
          await sql`insert into ${sql("public")}.${sql(name)} ${sql(group)} on conflict (${sql(primary)}) ${onConflict}`;
        }
      }
      const moved = rows.length < batch.limit;
      return { ok: true, done: moved && i + 1 === tables.length, cursor: moved ? nextTable : { i, offset: offset + rows.length }, table: name, inserted: rows.length, warnings };
    }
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

async function phaseSyncPlan(conn: string, tables: string[]) {
  const sql = postgres(conn, { prepare: false, max: 1, connect_timeout: 10 });
  try {
    const rows = await sql<{child: string; parent: string}[]>`select c.relname as child,p.relname as parent from pg_constraint k join pg_class c on c.oid=k.conrelid join pg_class p on p.oid=k.confrelid join pg_namespace cn on cn.oid=c.relnamespace join pg_namespace pn on pn.oid=p.relnamespace where k.contype='f' and cn.nspname='public' and pn.nspname='public'`;
    const { sorted, deferred } = dependencyOrder(tables, rows);
    return { ok: true, done: true, tables: sorted, warnings: deferred.length ? ["Final sync skipped tables with cyclic foreign keys or dependencies on them: " + deferred.slice(0, 20).join(", ") + (deferred.length > 20 ? " and others." : ".")] : [] };
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

async function phaseSandboxFixtures(conn: string, count?: unknown) {
  const sql = postgres(conn, DATABASE_OPTIONS);
  try {
    const rows = await sql<FixtureTable[]>`select t.table_name as name,
      exists(select 1 from pg_constraint k where k.conrelid=c.oid and k.contype in ('f','c','x'))
      or exists(select 1 from pg_trigger tr where tr.tgrelid=c.oid and not tr.tgisinternal) as external_constraints,
      (select json_agg(json_build_object('name',col.column_name,'type',col.data_type,'required',col.is_nullable='NO','generated',col.is_generated<>'NEVER' or col.is_identity='YES','defaulted',col.column_default is not null,'max_length',col.character_maximum_length) order by col.ordinal_position)
       from information_schema.columns col where col.table_schema='public' and col.table_name=t.table_name) as columns
      from information_schema.tables t join pg_namespace n on n.nspname='public' join pg_class c on c.relnamespace=n.oid and c.relname=t.table_name
      where t.table_schema='public' and t.table_type='BASE TABLE' order by t.table_name limit 101`;
    const output = buildFixtureSql(rows.slice(0, 100), count);
    return { ok: true, done: true, ...output, limited: rows.length > 100 };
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
  const i = Math.max(0, cursor.i | 0);
  const list = await callHelper(helperUrl, helperKey, { action: "storage_list", paged: true, offset: i, limit: STORAGE_BATCH });
  const buckets = (list.buckets as Array<{ id: string; name: string; public: boolean; file_size_limit?: string | number | null; allowed_mime_types?: string[] | null }>) || [];
  const objects = (list.objects as StorageObject[]) || [];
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
        body: JSON.stringify({ id: bucketId, name: b.name, public: !!b.public,
          ...(b.file_size_limit != null ? { file_size_limit: Number(b.file_size_limit) } : {}),
          ...(Array.isArray(b.allowed_mime_types) ? { allowed_mime_types: b.allowed_mime_types } : {}) }),
        signal: AbortSignal.timeout(15_000), redirect: "error",
      }).catch(() => null);
      if (res && !res.ok && res.status !== 409) {
        const errText = await res.text().catch(() => "");
        const exists = await fetch(targetUrl + "/storage/v1/bucket/" + encodeURIComponent(bucketId), {
          headers: { Authorization: "Bearer " + targetKey, apikey: targetKey }, signal: AbortSignal.timeout(15_000), redirect: "error",
        }).catch(() => null);
        if (!exists || !exists.ok) {
          throw new Error("Could not create storage bucket " + b.name + ": " + res.status + (errText ? " " + redact(errText) : ""));
        }
      }
      if (!res) throw new Error("Could not reach target storage while creating bucket " + b.name);
    }
  }

  let uploaded = 0;
  const paged = list.paged === true;
  const total = paged ? Number(list.total) : objects.length;
  const batch = paged ? objects : objects.slice(i, i + STORAGE_BATCH);
  const end = i + batch.length;
  for (const o of batch) {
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
  return { ok: true, done: !batch.length || end >= total, cursor: { i: end }, total, processed: end, uploaded, failedFiles, warnings: reportStorage ? [] : warnings };
}

async function phaseFinalize(helperUrl: string, helperKey: string, conn: string, schemaOnly = false) {
  const schema = await callHelper(helperUrl, helperKey, { action: "schema" });
  const sql = postgres(conn, DATABASE_OPTIONS);
  const warnings: string[] = []; let applied = 0;
  async function run(stmt: string) {
    try { await sql.unsafe(stmt); applied++; }
    catch (e) { warnings.push(redact((e as Error).message)); }
  }
  try {
    for (const c of (schema.constraints as string[] || [])) await run(c);
    for (const ix of (schema.indexes as string[] || [])) await run(ix);
    for (const r of (schema.rls as string[] || [])) await run(r);
    for (const s of (schemaOnly ? [] : schema.sequences as Array<{ name: string; value: number }> || [])) {
      if (IDENT_RE.test(s.name) && Number.isFinite(s.value)) {
        await run("select setval('public." + ident(s.name) + "', " + Math.max(1, Math.floor(s.value)) + ", true)");
      }
    }
    return { ok: true, done: true, applied, warnings: warnings.slice(0, 20) };
  } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
}

async function sendJobNotification(admin: Admin, projectId: string, status: string) {
  const key = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("SUPPORT_FROM_EMAIL");
  if (!key || !from) return;
  const { data } = await admin.from("migration_projects").select("user_id").eq("id", projectId).maybeSingle();
  if (!data) return;
  const { data: account } = await admin.auth.admin.getUserById(data.user_id);
  const to = account.user?.email_confirmed_at && account.user?.email;
  if (!to) return;
  await fetch("https://api.resend.com/emails", {
    method: "POST", signal: AbortSignal.timeout(5_000),
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", "Idempotency-Key": "nativize-" + projectId + "-" + status },
    body: JSON.stringify({ from, to: [to], subject: status === "done" ? "Your Nativize transfer finished" : "Your Nativize transfer needs attention", text: "Open Migration History to see your transfer status: https://nativize.dev/migration/project/?id=" + projectId }),
  }).catch(() => {});
}

async function executeJobBatch(admin: Admin) {
  const { data, error } = await admin.rpc("claim_migration_background_job");
  if (error) throw new Error("Could not claim a background migration.");
  const job = data?.[0];
  if (!job) return false;
  const project = String(job.project_id);
  const checkpoint = job.checkpoint as JobState;
  async function save(patch: Record<string, unknown>) {
    const { data, error } = await admin.from("migration_background_jobs").update({ ...patch, updated_at: new Date().toISOString(), lease_until: null, lease_id: null })
      .eq("project_id", project).eq("lease_id", job.lease_id).select("project_id");
    if (error || !data?.length) throw new Error("Could not save the background checkpoint.");
  }
  let after;
  let failed = false;
  try {
    const c = await openCredentials<JobCredentials>(job.sealed, env("MIGRATION_QUEUE_KEY"), project);
    const { helperUrl, helperKey, connection, targetUrl, targetKey, schemaOnly } = c;
    const cursor = checkpoint.cursor;
    const phase = checkpoint.phase;
    const result = phase === "schema" ? await phaseSchema(helperUrl, helperKey, connection) :
      phase === "data" ? await phaseData(helperUrl, helperKey, connection, checkpoint.tables, { i: Number(cursor.i || 0), offset: Number(cursor.offset || 0) }) :
      phase === "auth" ? await phaseAuth(helperUrl, helperKey, connection, { offset: Number(cursor.offset || 0) }) :
      phase === "storage" ? await phaseStorage(helperUrl, helperKey, targetUrl, targetKey, { i: Number(cursor.i || 0) }, [], true) :
      await phaseFinalize(helperUrl, helperKey, connection, schemaOnly);
    after = advance(checkpoint, result, schemaOnly, !!targetKey);
  } catch { failed = true; }
  const { data: current, error: lookupError } = await admin.from("migration_background_jobs").select("cancel_requested").eq("project_id", project).single();
  if (lookupError) throw new Error("Could not check background migration status.");
  const attempts = Number(job.attempts || 1);
  const status = current.cancel_requested ? "cancelled" : failed && attempts >= 4 ? "failed" : after?.terminal ? (after.state.totals.missed || after.state.totals.notes ? "review" : "done") : "queued";
  if (status === "queued") {
    await save({ status, attempts: failed ? attempts : 0, checkpoint: after?.state || checkpoint,
      summary: { phase: after?.state.phase || checkpoint.phase, totals: after?.state.totals || checkpoint.totals },
      available_at: new Date(Date.now() + (failed ? Math.pow(2, attempts) * 15_000 : 0)).toISOString() });
  } else {
    await save({ status, sealed: null, checkpoint: {}, summary: { phase: checkpoint.phase, totals: after?.state.totals || checkpoint.totals } });
    if (status === "done" || status === "review") await admin.from("migration_projects").update({ status: "test", updated_at: new Date().toISOString() }).eq("id", project).in("status", ["connect", "target", "scan", "run"]);
    if (job.notify && status !== "cancelled") await sendJobNotification(admin, project, status).catch(() => {});
  }
  return true;
}

export async function handleMigrationRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
    const body = await readBody(req);
    const phase = String(body.phase || "");
    if (phase === "background_tick") {
      if (!runnerAuth(req)) return json({ error: "Unauthorized runner." }, 401);
      const started = Date.now();
      for (let i = 0; i < 12 && Date.now() - started < 45_000; i++) {
        if (!await executeJobBatch(admin)) break;
      }
      return json({ ok: true });
    }

    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt) { await checkRateLimit(admin, `migrun-anon:${requestIp(req)}`); return json({ error: "Sign in required." }, 401); }
    const { data: userData, error: userErr } = await admin.auth.getUser(jwt);
    if (userErr || !userData.user) return json({ error: "Invalid session." }, 401);
    const userId = userData.user.id;

    const projectId = String(body.projectId || "");
    await checkRateLimit(admin, UUID_RE.test(projectId) ? `migrun:${userId}:${projectId}` : `migrun:${userId}`);

    let targetRef: string | null = null;
    if (phase === "background_available") return json({ available: Deno.env.get("MIGRATION_BACKGROUND_ENABLED") === "true" && !!Deno.env.get("MIGRATION_QUEUE_KEY") && !!Deno.env.get("MIGRATION_RUNNER_TOKEN"), emailAvailable: !!Deno.env.get("RESEND_API_KEY") && !!Deno.env.get("SUPPORT_FROM_EMAIL") && !!userData.user.email_confirmed_at });
    if (["test", "preflight"].includes(phase) && !projectId) {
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
    if (phase === "background_status" || phase === "background_cancel") {
      if (!Deno.env.get("MIGRATION_QUEUE_KEY")) return json({ job: null });
      if (phase === "background_cancel") {
        const { error } = await admin.from("migration_background_jobs").update({ cancel_requested: true }).eq("project_id", projectId).in("status", ["running", "queued"]);
        if (error) throw new Error("Could not cancel the background migration.");
        // Erase immediately when no batch holds a lease; the worker clears in-flight jobs after that batch.
        await admin.from("migration_background_jobs").update({ status: "cancelled", sealed: null, checkpoint: {}, updated_at: new Date().toISOString() }).eq("project_id", projectId).in("status", ["running", "queued"]).is("lease_id", null);
      }
      const { data, error } = await admin.from("migration_background_jobs").select("status,summary,cancel_requested,updated_at,expires_at").eq("project_id", projectId).maybeSingle();
      if (error) throw new Error("Could not load background migration progress.");
      return json({ job: data });
    }
    const helperUrl = safeHelperUrl(body.helperUrl);
    const helperKey = String(body.helperKey || "");
    if (!/^nzmig_[a-f0-9]{8,96}$/.test(helperKey)) return json({ error: "Invalid helper access key." }, 400);
    const suppliedTarget = body.targetUrl ? safeTargetUrl(body.targetUrl) : "";
    const dbPhase = ["test", "preflight", "verify", "schema", "data", "sync_plan", "sync_data", "auth", "finalize", "background_start", "sandbox_fixtures"].includes(phase);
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
    if (dbPhase && suppliedTarget !== "https://" + connectionRef + ".supabase.co") return json({ error: "The connection and destination URL must be for the same Supabase project." }, 400);

    let result: Record<string, unknown>;
    if (phase === "background_start") {
      if (Deno.env.get("MIGRATION_BACKGROUND_ENABLED") !== "true") return json({ error: "Background migration is not enabled on this host." }, 503);
      const targetKey = String(body.targetKey || "");
      if (targetKey.length > 4096) return json({ error: "Invalid storage key." }, 400);
      const { data: prior, error: lookup } = await admin.from("migration_background_jobs").select("status").eq("project_id", projectId).maybeSingle();
      if (lookup) return json({ error: "Could not check the background migration." }, 503);
      if (prior) return json({ error: "A background job already exists for this transfer. Open it in Migration History." }, 409);
      const precheck = await phaseTest(helperUrl, helperKey, connection, true);
      if (!precheck.targetEmpty) return json({ error: "Background migrations require a fresh, empty destination." }, 400);
      if (body.schemaOnly !== true && (Number(precheck.source.buckets) || Number(precheck.source.objects)) && !targetKey) return json({ error: "Add your destination storage key before starting." }, 400);
      const safety = await phasePreflight(helperUrl, helperKey, connection, body.storageLimitMiB, body.schemaOnly === true);
      if (safety.blocked) return json({ error: "Resolve the preflight blockers before starting a background transfer." }, 400);
      if (body.schemaOnly !== true && safety.unsafeRetry) return json({ error: "Background transfer requires primary keys on all copied tables so automatic retries do not duplicate rows." }, 400);
      const job: JobCredentials = { helperUrl, helperKey, connection, targetUrl: suppliedTarget, targetKey, schemaOnly: body.schemaOnly === true };
      const checkpoint = newCheckpoint();
      const sealed = await sealCredentials(job, env("MIGRATION_QUEUE_KEY"), projectId);
      const { error } = await admin.from("migration_background_jobs").insert({ project_id: projectId, sealed, checkpoint, notify: body.notify === true, summary: { phase: checkpoint.phase, totals: checkpoint.totals } });
      if (error?.code === "23505") return json({ error: "A background job already exists for this transfer. Open it in Migration History." }, 409);
      if (error) return json({ error: "Could not save the background migration." }, 503);
      return json({ ok: true });
    }
    if (Deno.env.get("MIGRATION_QUEUE_KEY") && projectId && !["test", "preflight", "verify"].includes(phase)) {
      const { data, error } = await admin.from("migration_background_jobs").select("status").eq("project_id", projectId).maybeSingle();
      if (error || (data && ["queued", "running"].includes(data.status))) return json({ error: "This transfer is being handled by the background worker." }, 409);
    }
    if (phase === "test") {
      result = await phaseTest(helperUrl, helperKey, connection, (body.sourceProvider === "supabase-src" || body.schemaOnly === true) && !projectId);
    } else if (phase === "preflight") {
      result = await phasePreflight(helperUrl, helperKey, connection, body.storageLimitMiB, body.schemaOnly === true);
    } else if (phase === "verify") {
      result = await phaseVerify(helperUrl, helperKey, connection, (body.cursor as { section?: string }) || {}, body.schemaOnly === true);
    } else if (phase === "sandbox_fixtures" && body.schemaOnly === true) {
      result = await phaseSandboxFixtures(connection, body.fixtureCount);
    } else if (phase === "schema") {
      result = await phaseSchema(helperUrl, helperKey, connection);
    } else if (phase === "data" || phase === "sync_data" || phase === "sync_plan") {
      const tables = (Array.isArray(body.tables) ? body.tables : []).map(String).filter((n) => IDENT_RE.test(n)).slice(0, 2000);
      result = phase === "sync_plan" ? await phaseSyncPlan(connection, tables) : await phaseData(helperUrl, helperKey, connection, tables, (body.cursor as { i: number; offset: number }) || { i: 0, offset: 0 }, phase === "sync_data");
    } else if (phase === "auth") {
      result = await phaseAuth(helperUrl, helperKey, connection, (body.cursor as { offset: number }) || { offset: 0 });
    } else if (phase === "storage") {
      const skipStorage = (Array.isArray(body.skipStorage) ? body.skipStorage : []).map(String).slice(0, 200);
      result = await phaseStorage(helperUrl, helperKey, safeTargetUrl(body.targetUrl), String(body.targetKey || ""), (body.cursor as { i: number }) || { i: 0 }, skipStorage, body.reportStorage === true);
    } else if (phase === "storage_retry") {
      result = await retryStorageObject(helperUrl, helperKey, safeTargetUrl(body.targetUrl), String(body.targetKey || ""), body.file);
    } else if (phase === "finalize") {
      result = await phaseFinalize(helperUrl, helperKey, connection, body.schemaOnly === true);
    } else {
      return json({ error: "Unknown phase." }, 400);
    }

    // Best-effort audit breadcrumb (no credentials, no data).
    if (UUID_RE.test(projectId) && phase !== "verify") {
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
}

export { executeJobBatch, phaseAuth, phaseData, phaseFinalize, phasePreflight, phaseSandboxFixtures, phaseSchema, phaseStorage, phaseSyncPlan, phaseVerify };
