import postgres from "https://deno.land/x/postgresjs@v3.4.5/mod.js";
import { executeJobBatch, phaseData, phaseFinalize, phasePreflight, phaseSandboxFixtures, phaseSchema, phaseStorage, phaseSyncPlan, phaseVerify } from "../supabase/functions/migration-run/runner.ts";
import { newCheckpoint, sealCredentials } from "../supabase/functions/migration-run/background.ts";

const generatedFixture = Deno.env.get("TEST_SOURCE_HELPER")!;
const src = Deno.env.get("TEST_SOURCE_DATABASE")!;
const dst = Deno.env.get("TEST_DESTINATION_DATABASE")!;
const sandbox = Deno.env.get("TEST_SANDBOX_DATABASE")!;
const host = "https://aaaaaaaaaaaaaaaaaaaa.supabase.co";
const target = "https://bbbbbbbbbbbbbbbbbbbb.supabase.co";
const key = Deno.env.get("TEST_HELPER_KEY")!;

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

async function setup(url: string) {
  const sql = postgres(url, { max: 1 });
  await sql.unsafe(`create schema auth; create table auth.users (id uuid primary key);
    create schema storage; create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (bucket_id text references storage.buckets(id), name text, metadata jsonb, primary key(bucket_id,name));`);
  return sql;
}

Deno.test("generated source helper and runner move real PostgreSQL rows, enforce RLS, verify file metadata and run final sync", async () => {
  const source = await setup(src);
  const dest = await setup(dst);
  const rehearsal = await setup(sandbox);
  const queue = postgres(Deno.env.get("TEST_QUEUE_DATABASE")!, { max: 1 });
  const workerUrl = Deno.env.get("TEST_BACKGROUND_DATABASE")!;
  const workerDest = await setup(workerUrl);
  const nativeFetch = globalThis.fetch;
  const sourceActions: string[] = [];
  const copied: Record<string, string> = {};
  try {
    const textColumns = "aud role email encrypted_password confirmation_token recovery_token email_change_token_new email_change phone".split(" ");
    const timeColumns = "email_confirmed_at invited_at confirmation_sent_at recovery_sent_at email_change_sent_at last_sign_in_at created_at updated_at phone_confirmed_at banned_until deleted_at".split(" ");
    for (const db of [source, dest, rehearsal, workerDest]) await db.unsafe("alter table auth.users " + [
      ...textColumns.map(name => `add column ${name} text`), ...timeColumns.map(name => `add column ${name} timestamptz`),
      ...["raw_app_meta_data", "raw_user_meta_data"].map(name => `add column ${name} jsonb`),
      ...["is_super_admin", "is_sso_user", "is_anonymous"].map(name => `add column ${name} boolean`),
    ].join(", "));
    await source.unsafe(`
      create table public.authors (id int primary key, name text not null);
      create table public.posts (id int primary key, author_id int references public.authors(id) on delete restrict, title text not null, body jsonb);
      alter table public.authors enable row level security;
      alter table public.posts enable row level security;
      create policy allowed_author on public.authors for select to public using (id=1);
      create policy allowed_post on public.posts for select to public using (id=1);
      insert into public.authors values (1, 'Example Author');
      insert into public.posts values (1, 1, 'Fixture Story', '{"draft":true}');
      insert into storage.buckets values ('uploads','uploads',false,2048,array['text/plain']);
      insert into storage.objects values ('uploads','folder/file.txt','{"size":5}');
    `);
    Deno.env.set("SUPABASE_DB_URL", src);
    Deno.env.set("SUPABASE_URL", host);
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "local-storage-fixture");
    const helperText = generatedFixture.replace("Deno.serve(async (req) => {", "export const handle = (async (req) => {");
    const { handle } = await import("data:text/javascript," + encodeURIComponent(helperText));
    const helper = host + "/functions/v1/migrate-helper";
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.href === helper) {
        sourceActions.push(JSON.parse(String(init?.body)).action);
        return handle(new Request(url, init));
      }
      if (url.origin === host && url.pathname === "/storage/v1/object/uploads/folder/file.txt") {
        return new Response("hello", { status: 206, headers: { "content-range": "bytes 0-4/5", "content-type": "text/plain" } });
      }
      if (url.origin === target && url.pathname === "/storage/v1/bucket") {
        const bucket = JSON.parse(String(init?.body));
        await dest`insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types) values (${bucket.id},${bucket.name},${bucket.public},${bucket.file_size_limit ?? null},${bucket.allowed_mime_types ? dest.array(bucket.allowed_mime_types) : null}) on conflict do nothing`;
        return new Response("{}", { status: 200 });
      }
      if (url.origin === target && url.pathname.startsWith("/storage/v1/object/uploads/")) {
        const name = url.pathname.split("/").slice(5).join("/");
        const bytes = await new Response(init?.body).text();
        copied[name] = bytes;
        await dest`insert into storage.objects values ('uploads',${name},${dest.json({ size: bytes.length })}) on conflict (bucket_id,name) do update set metadata=excluded.metadata`;
        return new Response("{}");
      }
      throw new Error("Unexpected fixture endpoint");
    };

    const baseline = await phasePreflight(helper, key, dst);
    assert(!baseline.blocked && !baseline.unsafeRetry, "Expected a compatible and empty destination");
    const schema = await phaseSchema(helper, key, dst);
    assert(schema.tableNames.length === 2, "Both source tables must be discovered");
    assert((await dest`select relrowsecurity from pg_class where oid='public.posts'::regclass`)[0].relrowsecurity, "RLS must be on before copying data");
    let cursor = { i: 0, offset: 0 };
    for (;;) {
      const step = await phaseData(helper, key, dst, schema.tableNames, cursor);
      if (step.done) break;
      cursor = step.cursor!;
    }
    assert((await dest`select title from public.posts where id=1`)[0].title === "Fixture Story", "Database content did not arrive");
    assert((await phaseStorage(helper, key, target, "local-target-fixture", { i: 0 }, [], true)).uploaded === 1, "File copy count is wrong");
    assert(copied["folder/file.txt"] === "hello", "File contents did not survive the transfer");
    assert((await dest`select file_size_limit from storage.buckets where id='uploads'`)[0].file_size_limit === "2048", "Bucket restriction was not copied");
    await dest`update storage.buckets set file_size_limit=4 where id='uploads'`;
    assert((await phasePreflight(helper, key, dst)).blocked, "Preflight did not detect the destination bucket limit");
    await dest`update storage.buckets set file_size_limit=2048 where id='uploads'`;
    const final = await phaseFinalize(helper, key, dst);
    assert(final.warnings.length === 0, "Applying RLS/constraints failed: " + final.warnings.join(","));
    assert((await dest`select confdeltype from pg_constraint where conname='posts_author_id_fkey'`)[0].confdeltype === "r", "Original FK action was not preserved");
    await dest.unsafe("grant usage on schema public to anon; grant select on public.posts to anon; set role anon;");
    const anonymousPosts = await dest`select id from public.posts order by id`;
    await dest`reset role`;
    assert(anonymousPosts.length === 1 && anonymousPosts[0].id === 1, "The migrated RLS policy does not actually allow the expected read");

    const inv = await phaseVerify(helper, key, dst, {}, false);
    assert(inv.issueCount === 0 && inv.tables?.length === 2, "Initial inventory did not match");
    for (const table of inv.tables || []) {
      const check = await phaseVerify(helper, key, dst, { section: "table", name: table.name, ...{ table } }, false);
      assert(check.issueCount === 0, "Table verification did not match");
    }
    const bucket = inv.buckets![0];
    const objectCheck = await phaseVerify(helper, key, dst, { section: "bucket", name: bucket.id, ...{ bucket } }, false);
    assert(objectCheck.issueCount === 0, "Storage verification did not match: " + JSON.stringify(objectCheck.rows));
    await dest`update storage.objects set metadata='{"size":4}' where bucket_id='uploads'`;
    assert((await phaseVerify(helper, key, dst, { section: "bucket", name: bucket.id, ...{ bucket } }, false)).rows.some((row) => row.issues.includes("Size differs")), "Verification did not catch a file-size mismatch");

    await source`insert into public.authors values (2, 'New Fixture Author')`;
    await source`insert into public.posts values (2, 2, 'New Fixture Story', null)`;
    await source`update public.posts set title='Updated Fixture Story' where id=1`;
    const plan = await phaseSyncPlan(dst, schema.tableNames.reverse());
    assert(plan.tables.join(",") === "authors,posts", "Final sync did not respect table dependencies");
    cursor = { i: 0, offset: 0 };
    for (;;) {
      const step = await phaseData(helper, key, dst, plan.tables, cursor, true);
      if (step.done) break;
      cursor = step.cursor!;
    }
    assert((await dest`select title from public.posts order by id`).map((row: { title: string }) => row.title).join(",") === "Updated Fixture Story,New Fixture Story", "Final sync failed to add/update linked rows");
    await dest`set role anon`;
    const allowedPosts = await dest`select id from public.posts order by id`;
    await dest`reset role`;
    assert(allowedPosts.length === 1 && allowedPosts[0].id === 1, "The migrated RLS policy must hide the second record");

    sourceActions.length = 0;
    await phaseSchema(helper, key, sandbox);
    await phaseFinalize(helper, key, sandbox, true);
    assert(sourceActions.join(",") === "schema,schema", "Rehearsal requested production data");
    assert((await rehearsal`select count(*)::int as n from public.posts`)[0].n === 0, "Rehearsal contains production rows");
    const fixtures = await phaseSandboxFixtures(sandbox, 3);
    assert(fixtures.seeded === 1 && fixtures.skipped.includes("posts") && !fixtures.sql.includes("Fixture Story"), "Synthetic data is not conservative");
    await rehearsal.unsafe(fixtures.sql);
    await rehearsal.unsafe(fixtures.sql);
    const names = (await rehearsal`select name from public.authors order by id`).map((row: { name: string }) => row.name).join(",");
    assert(names === "Fixture 1,Fixture 2,Fixture 3", "Fixture inserts should be synthetic and safe to repeat");
    assert(sourceActions.join(",") === "schema,schema", "Synthetic data generation contacted the source");
    await source`insert into auth.users (id,email,encrypted_password,created_at) values ('40000000-0000-4000-8000-000000000001','fixture@example.invalid','synthetic-hash',now())`;
    const project = "a0000000-0000-4000-8000-000000000003";
    const workerKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    Deno.env.set("MIGRATION_QUEUE_KEY", workerKey);
    const sealed = await sealCredentials({ helperUrl: helper, helperKey: key, connection: workerUrl, targetUrl: target, targetKey: "", schemaOnly: false }, workerKey, project);
    await queue`alter table public.migration_projects add column status text default 'run', add column updated_at timestamptz`;
    await queue`insert into public.migration_projects (id) values (${project})`;
    await queue`insert into public.migration_background_jobs (project_id,sealed,checkpoint) values (${project},${sealed},${queue.json(newCheckpoint())})`;
    // Use the real SQL claim/lease and real destination writes. This adapter
    // stands in only for the PostgREST transport to that queue table.
    const admin = {
      async rpc() { return { data: await queue`select * from public.claim_migration_background_job()` }; },
      from(table: string) {
        if (table === "migration_projects") return { update: () => ({ eq: () => ({ in: () => queue`update public.migration_projects set status='test' where id=${project}` }) }) };
        return {
          select: () => ({ eq: () => ({ single: async () => ({ data: (await queue`select cancel_requested from public.migration_background_jobs where project_id=${project}`)[0] }) }) }),
          update: (patch: Record<string, unknown>) => ({ eq: () => ({ eq: (_column: string, lease: string) => ({ select: async () => {
            const set = Object.fromEntries(Object.entries(patch).map(([k,v]) => [k, v && typeof v === "object" ? queue.json(v) : v]));
            return { data: await queue`update public.migration_background_jobs set ${queue(set)} where project_id=${project} and lease_id=${lease} returning project_id` };
          } }) }) }),
        };
      },
    };
    for (let i = 0; i < 6; i++) if (!await executeJobBatch(admin as never)) break;
    const [job] = await queue`select status,sealed,checkpoint from public.migration_background_jobs where project_id=${project}`;
    assert(job.status === "done" && job.sealed === null && Object.keys(job.checkpoint).length === 0, "Terminal worker retained its credentials or did not finish");
    assert((await workerDest`select encrypted_password from auth.users where email='fixture@example.invalid'`)[0].encrypted_password === "synthetic-hash", "Worker did not copy the synthetic auth account");
    assert((await workerDest`select count(*)::int as n from public.posts`)[0].n === 2, "Background worker did not finish copying rows");
    console.log("Actual Postgres transfer, RLS, final sync, sandbox fixture replay, and background credentials erasure verified. Storage and PostgREST transport used fixtures.");
  } finally {
    globalThis.fetch = nativeFetch;
    await Promise.all([source.end(), dest.end(), rehearsal.end(), queue.end(), workerDest.end()]);
  }
});
