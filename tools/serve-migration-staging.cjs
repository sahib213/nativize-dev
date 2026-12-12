// Local-only Chrome preview of the checked-out wizard against hosted staging.
// Supabase project secrets stay on the server and never reach the browser.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { createServer } = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const ref = "usaehjzvoogboqwedclv";
const base = `https://${ref}.supabase.co`;
const workdir = process.env.NATIVIZE_STAGE_WORKDIR;
const root = path.resolve(__dirname, "../website");
const port = Number(process.env.NATIVIZE_STAGE_PORT || 42917);
const origin = `http://127.0.0.1:${port}`;
const sourceHelper = `${base}/functions/v1/migrate-helper`;

function cli(args) {
  return JSON.parse(execFileSync("supabase", ["-o", "json", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
}

async function main() {
  assert.ok(workdir, "Set NATIVIZE_STAGE_WORKDIR.");
  assert.equal(require(path.join(workdir, "supabase/.temp/linked-project.json")).ref, ref);
  const helperKey = (await fs.readFile(process.env.NATIVIZE_STAGE_HELPER_KEY_FILE, "utf8")).trim();
  assert.match(helperKey, /^nzmig_[a-f0-9]{48}$/);
  const keys = cli(["projects", "api-keys", "--project-ref", ref]);
  const service = keys.find(k => k.name === "service_role").api_key;
  const anon = keys.find(k => k.type === "publishable").api_key;
  const email = `nativize-chrome-${randomBytes(6).toString("hex")}@example.com`;
  const password = randomBytes(24).toString("hex");
  const auth = async (route, key, body, isAdmin = false) => {
    const res = await fetch(base + "/auth/v1/" + route, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { apikey: key, ...(isAdmin ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Staging Auth returned ${res.status}.`);
    return res.json();
  };
  const account = await auth("admin/users", service, { email, password, email_confirm: true }, true);
  assert.match(account.id, /^[a-f0-9-]{36}$/i);
  cli(["--workdir", workdir, "db", "query", "--linked", `insert into public.billing_entitlements (user_id,plan_id,billing,status,apps_limit) values ('${account.id}','max','subscription','active',10);`]);
  const session = await auth("token?grant_type=password", anon, { email, password });
  assert.equal(account.id, session.user.id);
  let startAvailable = true;
  const types = { ".html": "text/html", ".css": "text/css", ".js": "application/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (req.headers.host !== `127.0.0.1:${port}` || req.method !== "GET") { res.writeHead(403).end(); return; }
    try {
      const url = new URL(req.url, origin);
      if (url.pathname === "/__staging_start") {
        if (!startAvailable) { res.writeHead(410).end("The preview setup was used already."); return; }
        startAvailable = false;
        const draft = { step: 0, accessKey: helperKey, helperUrl: sourceHelper, targetUrl: "", source: null, sourceProvider: "supabase-src", targetEmpty: null, projectId: "" };
        const encoded = JSON.stringify([session.access_token, session.refresh_token, JSON.stringify(draft)]).replaceAll("<", "\\u003c");
        res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><title>Opening Nativize Staging</title><script>const [a,r,d]=${encoded};localStorage.setItem('nz_web_supabase_access',a);localStorage.setItem('nz_web_supabase_refresh',r);sessionStorage.setItem('nz_migration_draft_v2',d);location.replace('/migration/new/');</script>`);
        return;
      }
      const part = decodeURIComponent(url.pathname) + (url.pathname.endsWith("/") ? "index.html" : "");
      const file = path.resolve(root, "." + part);
      if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
      let data = await fs.readFile(file);
      if (part === "/lib/billing.js") {
        data = data.toString().replace(/var SUPABASE_URL = "[^"]+";/, `var SUPABASE_URL = ${JSON.stringify(base)};`)
          .replace(/var SUPABASE_ANON_KEY = "[^"]+";/, `var SUPABASE_ANON_KEY = ${JSON.stringify(anon)};`);
      } else if (part.endsWith(".html")) {
        data = data.toString().replace(/\s*<script src="\/script\.js[^>]*><\/script>/g, "");
      }
      res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" }).end(data);
    } catch (_error) { res.writeHead(404).end("Not found"); }
  });
  server.listen(port, "127.0.0.1", () => console.log(`Open ${origin}/__staging_start once in Chrome.`));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
