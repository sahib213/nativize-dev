const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const Checks = require("../website/lib/project-checks.js");
const Operations = require("../website/lib/project-operations.js");
const GitHub = require("../src/github.js");
const Billing = require("../src/billing.js");

const source = "zyxwvutsrqponmlkjihg";
const target = "abcdefghijklmnopqrst";

test("switch-over only rewrites exact public references and points to manual key files", () => {
  const plan = Checks.switchPlan({
    "src/client.ts": `const api = 'https://${source}.supabase.co'\nconst other = '${source}99'`,
    ".env.example": `VITE_SUPABASE_URL=https://${source}.supabase.co\nSUPABASE_ANON_KEY=placeholder`,
    ".env.production": `VITE_SUPABASE_URL=https://${source}.supabase.co`,
    ".github/workflows/deploy.yml": "ref: " + source,
  }, source, target);
  assert.deepEqual(Object.keys(plan.changes), ["src/client.ts"]);
  assert.match(plan.changes["src/client.ts"], new RegExp(target + "\\.supabase\\.co"));
  assert.match(plan.changes["src/client.ts"], new RegExp(source + "99"));
  assert.deepEqual(plan.locations.map(x => [x.path, x.lines, x.manual]), [[".env.example", [1], true], [".github/workflows/deploy.yml", [1], true], ["src/client.ts", [1], false]]);
  assert.throws(() => Checks.switchPlan({}, source, source), /different/);
});

test("GitHub switch-over opens a draft without updating the base branch", async () => {
  const original = global.fetch;
  const calls = [];
  let changed = false;
  global.fetch = async (url, options) => {
    const pathname = new URL(url).pathname;
    const body = options.body && JSON.parse(options.body);
    calls.push([options.method, pathname, body]);
    const data = pathname.endsWith("/pulls") ? { number: 27 } : pathname.endsWith("/git/ref/heads/main") ? { object: { sha: changed ? "changed" : "base" } } : { sha: "aaaaaaaaaaaaaaaaaaaa" };
    return new Response(JSON.stringify(data));
  };
  try {
    const snapshot = { repo: "owner/repo", branch: "main", sha: "base", tree: "base-tree", modes: { "src/a.ts": "100644" } };
    const result = await GitHub.createReviewPullRequest(snapshot, "fixture-token", { "src/a.ts": "const project = 'new';" });
    assert.equal(result.url, "https://github.com/owner/repo/pull/27");
    assert.equal(calls.some(call => call[0] === "PATCH"), false);
    assert.match(calls.find(call => call[1].endsWith("/git/refs"))[2].ref, /^refs\/heads\/nativize\//);
    assert.equal(calls.find(call => call[1].endsWith("/pulls"))[2].draft, true);
    changed = true; calls.length = 0;
    await assert.rejects(GitHub.createReviewPullRequest(snapshot, "fixture-token", { "src/a.ts": "different" }), /base branch changed/);
    assert.equal(calls.length, 1);
  } finally { global.fetch = original; }
});

test("deployment kit inventories function environment names and remains manual", () => {
  const entries = Checks.functionInventory({ "supabase/functions/payment/index.ts": 'Deno.env.get("PAYMENT_API_KEY");Deno.env.get("SUPABASE_URL");', "supabase/functions/_shared/secret.ts": "Deno.env.get('EXCLUDED')" });
  assert.deepEqual(entries, [{ name: "payment", secrets: ["PAYMENT_API_KEY"] }]);
  const files = Operations.deploymentKit(target, entries);
  assert.match(files[".github/workflows/nativize-deploy-functions.yml"], /on: workflow_dispatch/);
  assert.match(files[".github/workflows/nativize-deploy-functions.yml"], /functions deploy payment/);
  assert.match(files["NATIVIZE-SETTINGS.md"], /PAYMENT_API_KEY/);
  assert.throws(() => Operations.deploymentKit(target, [{ name: "malicious; other" }]), /supported functions/);
});

test("Auth settings kit accepts explicit HTTPS URLs and generates a reviewed manual PATCH", () => {
  const settings = Operations.authSettings("https://fixture.example", "https://fixture.example/callback\nhttps://fixture.example/callback");
  assert.deepEqual(settings, { site_url: "https://fixture.example/", uri_allow_list: "https://fixture.example/callback" });
  assert.throws(() => Operations.authSettings("", "https://fixture.example/**"), /without wildcards/);
  assert.throws(() => Operations.authSettings("http://fixture.example", ""), /public HTTPS/);
  const result = Operations.deploymentKit(target, [], settings);
  assert.deepEqual(JSON.parse(result["nativize/auth-settings.json"]), settings);
  const yaml = result[".github/workflows/nativize-deploy-functions.yml"];
  assert.match(yaml, /on: workflow_dispatch/);
  assert.match(yaml, /https:\/\/api\.supabase\.com\/v1\/projects\/[a-z]+\/config\/auth/);
  const command = yaml.split("\n").slice(-4).join("\n");
  assert.equal(spawnSync("bash", ["-n"], { input: command }).status, 0);
});

test("backups and selective restores generate valid shell and a completed snapshot boundary", () => {
  const files = Operations.backupKit(target, "weekly");
  assert.match(files[".github/workflows/nativize-backups.yml"], /17 5 \* \* 0/);
  for (const name of ["nativize/backup.sh", "nativize/restore.sh"]) {
    const check = spawnSync("bash", ["-n"], { input: files[name], encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
  }
  assert.ok(files["nativize/backup.sh"].indexOf('"$prefix/COMPLETE"') > files["nativize/backup.sh"].indexOf('"$prefix/public.dump"'));
  assert.match(files["nativize/backup.sh"], /pg_dump --dbname="\$SOURCE_DB_URL"/);
  assert.match(files["nativize/restore.sh"], /pg_restore --dbname="\$RESTORE_DB_URL"/);
  assert.match(files["nativize/restore.sh"], /--single-transaction --no-owner --no-privileges --schema=public --table=/);
  assert.match(files["nativize/restore.sh"], /noclobber/);
  assert.doesNotMatch(files["nativize/restore.sh"], /--clean|--delete/);
});

test("Studio checks distinguish review and device testing from configured values", () => {
  const checks = Checks.releaseChecks({ appId: "invalid", enablePush: true, permissions: [{ key: "camera", description: "" }] }, { "src/DeleteAccount.tsx": "example" });
  assert.deepEqual(checks.map(x => x.status), ["Review", "Review", "Device test", "Manual check", "Manual check", "Device test", "Manual check"]);
  assert.match(checks[3].explanation, /possible account deletion file/);
});

test("Studio sends push credentials once to its authenticated relay", async () => {
  let posts = 0;
  const response = await Billing.sendPushTest("fixture-session", { project: "fixture-app", googleToken: "short-lived" }, {
    supabaseUrl: "https://api.example.test", async fetch(url, options) {
      posts++;
      assert.equal(url, "https://api.example.test/functions/v1/push-test");
      assert.equal(options.cache, "no-store");
      assert.equal(options.headers.Authorization, "Bearer fixture-session");
      assert.equal(JSON.parse(options.body).googleToken, "short-lived");
      return new Response('{"accepted":true}');
    }
  });
  assert.equal(posts, 1);
  assert.deepEqual(response, { accepted: true });
});
