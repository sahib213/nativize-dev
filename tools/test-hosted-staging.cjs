// Live acceptance smoke test for the isolated Nativize staging project.
// Only creates synthetic accounts, migration records, and private files there.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");

const ref = "usaehjzvoogboqwedclv";
const organization = "aixapekwkfqheoqvlkkx";
const base = `https://${ref}.supabase.co`;
const workdir = process.env.NATIVIZE_STAGE_WORKDIR;
assert.ok(workdir, "Set NATIVIZE_STAGE_WORKDIR to the CLI workdir linked to Nativize Staging.");
const id = randomBytes(6).toString("hex");
const fakeDestinationRef = "nzstagingstub" + id.slice(0, 7);
const sample = `Nativize staging fixture ${id}\n`;

function cli(args) {
  return JSON.parse(execFileSync("supabase", ["-o", "json", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
}

function query(sql) {
  return cli(["--workdir", workdir, "db", "query", "--linked", sql]).rows;
}

async function call(path, { method = "POST", body, token, key, type = "application/json", expected = 200 } = {}) {
  const response = await fetch(base + path, {
    method, redirect: "error", signal: AbortSignal.timeout(25_000),
    headers: { ...(key ? { apikey: key } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": type },
    ...(body === undefined ? {} : { body: type === "application/json" ? JSON.stringify(body) : body }),
  });
  const payload = await response.text();
  if (response.status !== expected) throw new Error(`${method} ${path} returned ${response.status} (expected ${expected}).`);
  if ((response.headers.get("content-type") || "").includes("application/json")) return JSON.parse(payload);
  return payload;
}

function uuid(value) {
  assert.match(value, /^[0-9a-f-]{36}$/i);
  return value;
}

async function main() {
  const projects = cli(["projects", "list"]);
  const found = (Array.isArray(projects) ? projects : projects.projects).find(item => item.ref === ref || item.id === ref);
  assert.equal(found?.name, "nativize-staging");
  assert.equal(found?.organization_id, organization);
  assert.equal(found?.status, "ACTIVE_HEALTHY");
  const linked = require(require("node:path").join(workdir, "supabase/.temp/linked-project.json"));
  assert.equal(linked.ref, ref, "Refusing to query another project.");
  const keys = cli(["projects", "api-keys", "--project-ref", ref]);
  const service = keys.find(item => item.name === "service_role").api_key;
  const anon = keys.find(item => item.type === "publishable").api_key;
  assert.ok(service && anon);
  const user = async (label) => {
    const email = `nativize-staging-${label}-${id}@example.com`, password = randomBytes(24).toString("hex");
    const account = await call("/auth/v1/admin/users", { body: { email, password, email_confirm: true }, key: service, token: service });
    const session = await call("/auth/v1/token?grant_type=password", { body: { email, password }, key: anon });
    assert.equal(session.user.id, account.id);
    return { id: uuid(account.id), token: session.access_token };
  };
  const owner = await user("max");
  const other = await user("free");
  const invoke = (path, body, account, expected = 200) => call(path, { body, token: account?.token, key: anon, expected });
  const rpc = (name, body, account, expected) => invoke(`/rest/v1/rpc/${name}`, body, account, expected);
  query(`insert into public.billing_entitlements (user_id,plan_id,billing,status,apps_limit) values ('${owner.id}','max','subscription','active',10);`);
  assert.equal((await rpc("get_migration_access", {}, owner)).access, "max");
  assert.equal((await rpc("get_migration_access", {}, other)).access, "none");
  assert.match((await invoke("/functions/v1/migration-run", { phase: "test" }, other, 402)).error, /Migration access required/);
  const draft = await rpc("create_migration_project", { p_name: `Hosted smoke ${id}`, p_source: "supabase-src", p_target: "supabase", p_target_ref: fakeDestinationRef }, owner);
  const project = uuid(draft.id);
  assert.match((await invoke("/functions/v1/migration-run", { phase: "background_status", projectId: project }, other, 403)).error, /project not found/i);
  assert.equal((await invoke("/functions/v1/migration-run", { phase: "background_available" }, owner)).available, true);
  await invoke("/functions/v1/push-test", {}, undefined, 401);
  await invoke("/functions/v1/push-test", {}, other, 402);
  await invoke("/functions/v1/push-test", {}, owner, 400);
  query(`insert into public.migration_credits (user_id,source) values ('${other.id}','grant');`);
  assert.equal((await rpc("get_migration_access", {}, other)).access, "credit");
  const creditRun = await rpc("create_migration_project", { p_name: `Hosted credit smoke ${id}`, p_source: "supabase-src", p_target: "supabase", p_target_ref: fakeDestinationRef }, other);
  assert.equal(creditRun.used_credit, true);
  assert.equal((await rpc("get_migration_access", {}, other)).access, "none");
  assert.match((await rpc("create_migration_project", { p_name: `Second credit attempt ${id}`, p_source: "supabase-src", p_target: "supabase", p_target_ref: fakeDestinationRef }, other, 400)).message, /PAYMENT_REQUIRED/);
  console.log("Hosted Auth sessions, Max entitlement, single-credit consumption, free-user refusal, owner isolation, and push relay authorization passed.");

  const bucket = `nz-smoke-${id}`;
  const headers = { key: service, token: service };
  await call("/storage/v1/bucket", { ...headers, body: { id: bucket, name: bucket, public: false, allowed_mime_types: ["text/plain"] } });
  await call(`/storage/v1/object/${bucket}/fixture.txt`, { ...headers, type: "text/plain", body: sample });
  assert.equal(await call(`/storage/v1/object/${bucket}/fixture.txt`, { ...headers, method: "GET" }), sample);
  const outsider = await fetch(base + `/storage/v1/object/public/${bucket}/fixture.txt`, { signal: AbortSignal.timeout(10_000) });
  assert.ok(!outsider.ok, "The private fixture should not be publicly downloadable.");
  await outsider.body?.cancel();
  console.log("Hosted Supabase Storage preserved file bytes and denied public reads from the private bucket.");

  query(`insert into public.migration_background_jobs (project_id,sealed,checkpoint,expires_at) values ('${project}','expired-fixture-not-a-secret','{"phase":"schema"}',now()-interval '1 minute');`);
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    const [job] = query(`select status, sealed is null as cleared, checkpoint='{}'::jsonb as checkpoint_cleared from public.migration_background_jobs where project_id='${project}';`);
    if (job.status === "expired") {
      assert.equal(job.cleared, true);
      assert.equal(job.checkpoint_cleared, true);
      const [stats] = query("select count(*)::int as successful from net._http_response where status_code=200 and not timed_out;");
      assert.ok(stats.successful > 0);
      console.log("Hosted Cron callback succeeded and cleared an expired job’s credentials and checkpoint without a browser session.");
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 4_000));
  }
  throw new Error("Scheduled worker did not clear the expired staging job before the deadline.");
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
