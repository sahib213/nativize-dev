const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const wizard = fs.readFileSync(path.join(__dirname, "../website/migration.js"), "utf8");

function browser({ draft, access, step, saved, projects, view = "wizard", query = "", create, inspection = false }) {
  const data = saved || new Map([["nz_migration_draft_v2", JSON.stringify(draft)]]);
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const local = new Map([["nz_web_supabase_access", "session"]]);
  const localStorage = { getItem: key => local.get(key), setItem: (key, value) => local.set(key, value), removeItem: key => local.delete(key) };
  const nodes = new Map();
  function getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, focus() {}, querySelector: () => null, querySelectorAll: () => [] });
    return nodes.get(id);
  }
  const root = getElementById("migrationApp");
  root.dataset.view = view;
  if (inspection) root.dataset.inspection = "on";
  const history = [];
  const context = vm.createContext({
    window: { NativizeBilling: {
      parseAuthTokens: () => ({}), migrationAccess: async () => access,
      listMigrationProjects: async () => projects,
      createMigrationProject: async (_token, params) => { if (create) return create(params); throw new Error("Must reuse the paid project"); },
      updateMigrationStatus: async (_token, id, status) => { history.push([id, status]); return { status }; },
      runMigrationStep: async (_token, payload) => step(payload),
    }, NativizeMigrationHelper: { helperCode: () => "fixture helper" } },
    document: { getElementById, querySelector: () => null }, localStorage, sessionStorage: storage,
    location: new URL("https://nativize.dev/migration/new/" + query), URL, URLSearchParams,
    setTimeout, Intl,
  });
  vm.runInContext(wizard, context);
  return { root, getElementById, data, history };
}

const settled = () => new Promise(resolve => setImmediate(resolve));

test("schema-only rehearsal excludes production records and reports verification differences before cleanup", async () => {
  const target = "abcdefghijklmnopqrst";
  const source = "zyxwvutsrqponmlkjihg";
  const phases = [];
  const draft = { step: 1, name: "Rehearsal", projectId: "paid-project", schemaOnly: true, targetUrl: "https://" + target + ".supabase.co", targetEmpty: true, source: { users: 32, objects: 9 }, helperUrl: "https://" + source + ".supabase.co/functions/v1/migrate-helper", accessKey: "fixture-access" };
  const app = browser({ draft, access: { access: "none" }, inspection: true, step(payload) {
    phases.push(payload.phase);
    if (payload.phase === "background_available") return { available: false };
    assert.equal(payload.schemaOnly, true);
    if (payload.phase === "schema") return { tableNames: ["widgets"], applied: 1 };
    if (payload.phase === "finalize") return { done: true };
    if (payload.phase === "verify") {
      if (payload.cursor.section === "inventory") return { tables: [{ name: "widgets" }], buckets: [], rows: [] };
      return { done: true, issueCount: 1, rows: [{ name: "widgets", issues: ["Policy counts differ"] }] };
    }
    throw new Error("Unexpected phase " + payload.phase);
  } });
  await settled();
  enterDestination(app, target);
  app.getElementById("tgNext").onclick();
  app.getElementById("rvStart").onclick();
  await settled();
  assert.match(app.root.innerHTML, /Check your sandbox/);
  await app.getElementById("verifyTransfer").onclick();
  assert.match(app.root.innerHTML, /Policy counts differ/);
  assert.deepEqual(phases, ["background_available", "schema", "finalize", "verify", "verify"]);
  app.getElementById("verifyFinish").onclick();
  await settled();
  assert.match(app.root.innerHTML, /Sandbox rehearsal complete/);
  assert.equal(app.data.has("nz_migration_draft_v2"), false);
});

function enterDestination(app, target) {
  const connection = app.getElementById("tgConn");
  connection.value = "postgresql://postgres:fixture@db." + target + ".supabase.co:5432/postgres";
  connection.parentNode = { querySelector: () => ({ innerHTML: "" }) };
  connection.oninput();
  const key = app.getElementById("tgKey");
  if (key.oninput) { key.value = "fixture-target-key"; key.oninput(); }
}

test("customers can reach the paywall before the paid Supabase test", async () => {
  const app = browser({ draft: { step: 1, source: { tables: 1 } }, access: { access: "none" } });
  await settled();
  assert.match(app.root.innerHTML, /Get migration access/);
  assert.doesNotMatch(app.root.innerHTML, /Test connection/);
});

test("the Supabase link preselects Supabase and existing Lovable drafts keep their source", async () => {
  const draft = { step: 0, source: null, helperUrl: "" };
  const fresh = browser({ draft, access: { access: "max" }, query: "?source=supabase" });
  await settled();
  assert.match(fresh.root.innerHTML, /Connect your source Supabase project/);
  assert.match(fresh.root.innerHTML, /Deploy a new function \/ Via Editor/);
  const select = fresh.getElementById("migrationSource");
  select.value = "lovable";
  select.onchange();
  const reopened = browser({ saved: fresh.data, access: { access: "max" }, query: "?source=supabase" });
  await settled();
  assert.match(reopened.root.innerHTML, /Connect your Lovable project/);
});

test("Supabase project transfers reject the source or occupied destination and record the provider", async () => {
  const source = "zyxwvutsrqponmlkjihg";
  const target = "abcdefghijklmnopqrst";
  const draft = { step: 1, sourceProvider: "supabase-src", source: { tables: 1 }, helperUrl: "https://" + source + ".supabase.co/functions/v1/migrate-helper", accessKey: "fixture-key", targetEmpty: null };
  let calls = 0;
  let created;
  const app = browser({ draft, access: { access: "max" }, create(params) {
    created = params;
    return { id: "supabase-project" };
  }, step(payload) {
    if (payload.phase === "test") return { ok: true, targetEmpty: ++calls === 2 };
    return { done: true };
  } });
  await settled();
  enterDestination(app, source);
  app.getElementById("tgBlank").checked = true;
  app.getElementById("tgTest").onclick();
  assert.match(app.root.innerHTML, /must be separate/);
  assert.equal(calls, 0);
  enterDestination(app, target);
  app.getElementById("tgTest").onclick();
  await settled();
  assert.match(app.root.innerHTML, /already has tables, auth accounts, or storage buckets/);
  app.getElementById("tgNext").onclick();
  assert.doesNotMatch(app.root.innerHTML, /Review your transfer/);
  app.getElementById("tgTest").onclick();
  await settled();
  app.getElementById("tgNext").onclick();
  app.getElementById("rvStart").onclick();
  await settled();
  assert.equal(created.source, "supabase-src");
  assert.equal(created.targetProjectRef, target);
  assert.match(app.root.innerHTML, /Migration complete/);
});

test("an existing single-credit project can retry just a missing file and clears credentials on completion", async () => {
  const target = "abcdefghijklmnopqrst";
  const draft = { step: 1, projectId: "paid-project", accessKey: "fixture-helper-key", helperUrl: "https://source.example/", targetEmpty: true, source: { tables: 1, users: 1, objects: 2 } };
  const failed = { bucket_id: "uploads", name: "projects/missing.pdf", reason: "Source download failed" };
  const phases = [];
  const app = browser({ draft, access: { access: "none" }, step(payload) {
    phases.push(payload.phase);
    assert.equal(payload.projectId, draft.projectId);
    switch (payload.phase) {
      case "schema": return { tableNames: ["profiles"], applied: 1 };
      case "data": return { done: true, inserted: 2 };
      case "auth": return { done: true, inserted: 1 };
      case "storage": return { done: true, total: 2, uploaded: 1, failedFiles: [failed] };
      case "finalize": return { done: true, applied: 2 };
      case "storage_retry":
        assert.equal(payload.file.name, failed.name);
        assert.equal(payload.file.bucket_id, failed.bucket_id);
        return { uploaded: 1 };
      default: throw new Error("Unexpected phase " + payload.phase);
    }
  } });
  await settled();
  enterDestination(app, target);
  app.getElementById("tgNext").onclick();
  await settled();
  assert.match(app.root.innerHTML, /Continue migration/);
  app.getElementById("rvStart").onclick();
  await settled();
  assert.match(app.getElementById("fileResults").innerHTML, /uploads\/projects\/missing\.pdf/);
  assert.match(app.root.innerHTML, /1 \/ 2/);
  const search = app.getElementById("fileSearch");
  search.value = "absent.jpg";
  search.oninput();
  assert.match(app.getElementById("fileResults").innerHTML, /No matching files/);
  const retry = { dataset: { fileIndex: "0" } };
  app.getElementById("fileResults").querySelectorAll = () => [retry];
  search.value = "missing.pdf";
  search.oninput();
  retry.onclick();
  await settled();
  assert.deepEqual(phases, ["schema", "data", "auth", "storage", "finalize", "storage_retry"]);
  assert.deepEqual(app.history, [["paid-project", "run"], ["paid-project", "test"], ["paid-project", "done"]]);
  assert.match(app.root.innerHTML, /2 \/ 2/);
  assert.doesNotMatch(app.root.innerHTML, /missing\.pdf|fixture-helper-key|fixture-target-key/);
  assert.equal(app.data.has("nz_migration_draft_v2"), false);
});

test("migration history filters account projects by name, destination, and completion status", async () => {
  const app = browser({ view: "project", access: { access: "max" }, projects: [
    { id: "alpha", name: "Inventory", status: "done", source_provider: "lovable", target_provider: "supabase" },
    { id: "beta", name: "Support", status: "run", target_project_ref: "testdestination", source_provider: "lovable", target_provider: "supabase" },
  ] });
  await settled();
  const results = app.getElementById("projectResults");
  assert.match(results.innerHTML, /Inventory/);
  assert.match(results.innerHTML, /Support/);
  const filter = app.getElementById("projectFilter");
  filter.value = "done";
  filter.onchange();
  assert.match(results.innerHTML, /project\/\?id=alpha/);
  assert.doesNotMatch(results.innerHTML, /Support/);
  filter.value = "all";
  const search = app.getElementById("projectSearch");
  search.value = "TESTDEST";
  search.oninput();
  assert.match(results.innerHTML, /project\/\?id=beta/);
  assert.doesNotMatch(results.innerHTML, /Inventory/);
});

test("pause saves the confirmed cursor and a reload resumes without persisting the destination credentials", async () => {
  const target = "abcdefghijklmnopqrst";
  const draft = { step: 1, projectId: "paid-project", accessKey: "fixture-helper-key", helperUrl: "https://source.example/", targetEmpty: true, source: { tables: 1, objects: 1 } };
  let finishBatch;
  const first = browser({ draft, access: { access: "none" }, step(payload) {
    if (payload.phase === "schema") return { tableNames: ["profiles"], applied: 1 };
    assert.equal(payload.phase, "data");
    return new Promise(resolve => { finishBatch = resolve; });
  } });
  await settled();
  enterDestination(first, target);
  first.getElementById("tgNext").onclick();
  await settled();
  first.getElementById("rvStart").onclick();
  await settled();
  first.getElementById("runPause").onclick();
  finishBatch({ done: false, cursor: { i: 0, offset: 25 }, inserted: 25, table: "profiles" });
  await settled();
  assert.match(first.getElementById("runPanel").innerHTML, /Resume migration/);
  const stored = first.data.get("nz_migration_draft_v2");
  assert.equal(JSON.parse(stored).checkpoint.cursors.data.offset, 25);
  assert.doesNotMatch(stored, /postgresql:|fixture-target-key/);

  const phases = [];
  const second = browser({ saved: first.data, access: { access: "none" }, step(payload) {
    phases.push(payload.phase);
    assert.equal(payload.projectId, draft.projectId);
    if (payload.phase === "test") return { ok: true, targetEmpty: false };
    if (payload.phase === "data") { assert.equal(payload.cursor.offset, 25); return { done: true, inserted: 5 }; }
    if (payload.phase === "storage") return { done: true, total: 1, uploaded: 1 };
    return { done: true };
  } });
  await settled();
  assert.match(second.root.innerHTML, /Reconnect to resume/);
  enterDestination(second, "zyxwvutsrqponmlkjihg");
  second.getElementById("tgTest").onclick();
  assert.match(second.root.innerHTML, /original destination/);
  assert.deepEqual(phases, []);
  enterDestination(second, target);
  second.getElementById("tgTest").onclick();
  await settled();
  second.getElementById("runRetry").onclick();
  await settled();
  assert.deepEqual(phases, ["test", "data", "auth", "storage", "finalize"]);
  assert.match(second.root.innerHTML, /<b>30<\/b><span>rows processed/);
  assert.equal(second.data.has("nz_migration_draft_v2"), false);
});
