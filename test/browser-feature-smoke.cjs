// Run with PLAYWRIGHT_MODULE pointing at the Playwright module and a local
// website server (default http://127.0.0.1:42911). No real requests or writes.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

async function main() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await context.newPage();
  const origin = process.env.TEST_ORIGIN || "http://127.0.0.1:42911";
  const source = "zyxwvutsrqponmlkjihg", target = "abcdefghijklmnopqrst";
  const phases = [];
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await context.route("https://**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    const fulfill = value => route.fulfill({ json: value, headers: { "access-control-allow-origin": "*" } });
    if (request.method() === "OPTIONS") return route.fulfill({ headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": request.headers()["access-control-request-headers"] || "*" } });
    if (url.pathname.endsWith("/get_migration_access")) return fulfill({ access: "max" });
    if (url.pathname.endsWith("/get_billing_status")) return fulfill({ plan_id: "pro", status: "active" });
    if (url.pathname.endsWith("/create_migration_project")) return fulfill({ id: "a0000000-0000-4000-8000-000000000001" });
    if (url.pathname.endsWith("/update_migration_project_status")) return fulfill({ status: request.postDataJSON().p_status });
    if (url.pathname.endsWith("/migration-run")) {
      const input = request.postDataJSON();
      phases.push(input.phase);
      if (input.phase === "background_available") return fulfill({ available: true, emailAvailable: true });
      if (input.phase === "test") return fulfill({ ok: true, targetEmpty: true });
      if (input.phase === "preflight") return fulfill({ ok: true, issues: [{ level: "warn", text: "One file needs a separate transfer." }] });
      if (input.phase === "schema") return fulfill({ ok: true, applied: 1, tableNames: ["widgets"] });
      if (input.phase === "finalize") return fulfill({ ok: true, applied: 1 });
      if (input.phase === "sandbox_fixtures") return fulfill({ ok: true, seeded: 1, skipped: [], sql: "select 1;" });
      if (input.phase === "verify") return fulfill(input.cursor.section === "inventory" ? { tables: [{ name: "widgets" }], buckets: [], rows: [] } : { done: true, issueCount: 1, rows: [{ name: "widgets", issues: ["Policy counts differ"] }] });
    }
    if (url.pathname.endsWith("/push-test")) {
      assert.equal(request.postDataJSON().project, "fixture-app");
      return fulfill({ accepted: true });
    }
    return route.abort();
  });
  await context.addInitScript(({ source, origin }) => {
    if (location.origin !== origin) return;
    localStorage.setItem("nz_web_supabase_access", "fixture-session");
    if (location.pathname === "/migration/new/" && !sessionStorage.getItem("browserSmokeSeed")) {
      sessionStorage.setItem("browserSmokeSeed", "1");
      sessionStorage.setItem("nz_migration_draft_v2", JSON.stringify({ step: 1, targetEmpty: null, helperUrl: `https://${source}.supabase.co/functions/v1/migrate-helper`, accessKey: "fixture", source: { connected: true, tables: 1, users: 7, objects: 4, buckets: 1 } }));
    }
  }, { source, origin });
  try {
    await page.goto(origin + "/migration/new/");
    await page.getByRole("checkbox", { name: "Rehearse in an empty sandbox" }).check();
    await page.getByLabel("Database connection string").fill(`postgresql://postgres:fixture@db.${target}.supabase.co:5432/postgres`);
    await page.getByRole("checkbox", { name: /fresh \/ empty/ }).check();
    await page.getByRole("button", { name: "Test connection" }).click();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("button", { name: "Run preflight" }).click();
    await page.getByText("One file needs a separate transfer.").waitFor();
    await page.getByRole("checkbox", { name: /Run in the background/ }).waitFor();
    await page.getByRole("button", { name: "Start migration" }).click();
    await page.getByRole("button", { name: "Run verification" }).click();
    await page.getByText("Policy counts differ").waitFor();
    const sandboxDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download synthetic data" }).click();
    assert.equal((await sandboxDownload).suggestedFilename(), "nativize-sandbox-fixtures.sql");
    await page.getByRole("button", { name: "Finish and clear access" }).click();
    await page.getByRole("heading", { name: "Sandbox rehearsal complete" }).waitFor();
    assert.deepEqual(phases, ["background_available", "test", "preflight", "schema", "finalize", "verify", "verify", "sandbox_fixtures"]);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("nz_migration_draft_v2")), null);
    await page.getByRole("link", { name: "Switch-over tools" }).click();
    await page.getByRole("heading", { name: "Scheduled backups" }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("source"), source, JSON.stringify(errors));
    await page.waitForFunction(ref => document.getElementById("mtSource")?.value === ref, source, { timeout: 3000 });
    assert.equal(await page.getByLabel("Source project ref").inputValue(), source);
    assert.equal(await page.getByLabel("Destination project ref").inputValue(), target);
    await page.getByText("Include destination Auth URLs").click();
    await page.getByLabel("Auth site URL (optional)").fill("https://fixture.example");
    await page.getByLabel("Approved redirects (one per line)").fill("https://fixture.example/callback");
    const authDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download deployment kit" }).click();
    assert.equal((await authDownload).suggestedFilename(), "nativize-supabase-functions.zip");
    await page.getByLabel("Project to back up").fill(target);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download backup kit" }).click();
    assert.equal((await download).suggestedFilename(), "nativize-supabase-backup.zip");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(origin + "/app/");
    const builder = page.locator(".nz-close");
    if (await builder.isVisible()) await builder.click();
    await page.getByText("App Store readiness", { exact: true }).click();
    await page.getByRole("button", { name: "Check readiness" }).click();
    await page.getByText("Sign-in and deep links · Device test").waitFor();
    await page.getByText("Send a test push", { exact: true }).click();
    await page.getByLabel("Firebase project ID").fill("fixture-app");
    await page.getByLabel("Device registration token").fill("fixture-device-token-example");
    await page.getByLabel("Google access token", { exact: true }).fill("fixture-google-token-example");
    await page.getByRole("button", { name: "Send test", exact: true }).click();
    await page.getByText("Firebase accepted the test", { exact: false }).waitFor();
    assert.equal(await page.getByLabel("Google access token", { exact: true }).inputValue(), "");
    assert.deepEqual(errors, []);
    console.log("Chrome smoke passed: mobile sandbox, preflight, verification, credential cleanup, backup ZIP, and desktop Studio readiness/push.");
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
