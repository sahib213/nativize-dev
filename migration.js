/* ============================================================================
   Nativize App Migration — connector wizard (Lovable Cloud → Supabase).

   Lovable Cloud cannot be connected directly, so the user deploys a tiny,
   temporary, read-only "migrate-helper" edge function we generate. Nativize's
   hosted migration-run function then reads from that helper and writes into
   the user's target Supabase project (schema + rows, auth users, storage).

   Secrets (target connection string + service key) live only in this tab's
   memory during a run and are sent over HTTPS for transient use — never
   stored by Nativize. Access is gated by Max or a single-migration credit.
   ============================================================================ */
(function () {
  "use strict";

  var root = document.getElementById("migrationApp");
  var Billing = window.NativizeBilling;
  var Helper = window.NativizeMigrationHelper;
  if (!root || !Billing || (!Helper && root.dataset.view !== "project")) { if (root) root.innerHTML = '<div class="mig-loading">Migration failed to load. Refresh the page.</div>'; return; }

  var SESSION = { access: "nz_web_supabase_access", refresh: "nz_web_supabase_refresh" };
  var K = { draft: "nz_migration_draft_v2", verifier: "nz_migration_pkce_verifier", pending: "nz_migration_pending" };

  function persistentGet(key) { try { return localStorage.getItem(key) || sessionStorage.getItem(key) || ""; } catch (_e) { return ""; } }
  function persistentSet(key, value) { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); sessionStorage.removeItem(key); } catch (_e) {} }
  var accessToken = persistentGet(SESSION.access);
  var refreshToken = persistentGet(SESSION.refresh);
  // Migrate older tab-only sessions so GitHub sign-in survives browser restarts.
  if (accessToken) persistentSet(SESSION.access, accessToken);
  if (refreshToken) persistentSet(SESSION.refresh, refreshToken);

  // The draft (including the temporary source helper) is scoped to this tab.
  var draft = load(K.draft, null) || { step: 0, accessKey: "", helperUrl: "", targetUrl: "", source: { tables: 0, users: 0, buckets: 0, objects: 0 }, targetEmpty: null, projectId: "" };
  // Destination credentials stay in memory and are re-entered after a reload.
  var creds = { targetConn: "", targetKey: "" };
  var completedMigration = null;
  var access = null;         // { access:'max'|'credit'|'none', credits_available }
  var runState = null;       // live run progress
  var checkoutPending = false;
  var singleOffer = null;
  var pauseAtCheckpoint = {};

  function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function load(key, fb) { try { return JSON.parse(sessionStorage.getItem(key)) || fb; } catch (_e) { return fb; } }
  function save() { try { sessionStorage.setItem(K.draft, JSON.stringify(draft)); } catch (_e) {} }
  function saveCheckpoint() {
    draft.checkpoint = {
      phases: runState.phases.map(function (phase) { return phase.status === "done"; }),
      tableNames: runState.tableNames,
      cursors: runState.cursors,
      totals: runState.totals,
      storageExpected: runState.storageExpected,
      failedFiles: runState.failedFiles.map(function (file) { return { bucket_id: file.bucket_id, name: file.name, reason: "Storage transfer needs review." }; }),
      hasNotes: runState.warnings.length > 0,
      pct: runState.pct
    };
    save();
  }
  function restoreCheckpoint(checkpoint) {
    var state = freshRunState();
    state.phases.forEach(function (phase, i) {
      if (checkpoint.phases[i]) { phase.status = "done"; phase.detail = "Completed before reconnecting"; }
    });
    state.tableNames = checkpoint.tableNames;
    state.cursors = checkpoint.cursors;
    state.totals = checkpoint.totals;
    state.storageExpected = checkpoint.storageExpected;
    state.failedFiles = checkpoint.failedFiles;
    state.warnings = checkpoint.hasNotes ? ["Earlier steps reported items to review. Check the destination before switching."] : [];
    state.pct = checkpoint.pct;
    return state;
  }
  function forgetCompletedMigrationInfo() {
    completedMigration = { projectId: draft.projectId, source: draft.source, sourceProvider: sourceProvider(), report: runState };
    creds = { targetConn: "", targetKey: "" };
    runState = null;
    draft = { step: 4, accessKey: "", helperUrl: "", targetUrl: "", source: completedMigration.source, sourceProvider: completedMigration.sourceProvider, targetEmpty: null, projectId: completedMigration.projectId };
    try { sessionStorage.removeItem(K.draft); } catch (_e) {}
  }
  function toast(msg) { var o = document.querySelector(".mig-toast"); if (o) o.remove(); var e = document.createElement("div"); e.className = "mig-toast"; e.textContent = msg; document.body.appendChild(e); setTimeout(function () { e.remove(); }, 2400); }
  function num(n) { return Number(n || 0).toLocaleString("en-US"); }

  /* ---------- auth ---------- */
  function saveTokens(t) { accessToken = t.accessToken || ""; refreshToken = t.refreshToken || refreshToken; persistentSet(SESSION.access, accessToken); persistentSet(SESSION.refresh, refreshToken); }
  function renew() { return Billing.refreshSession(refreshToken).then(function (t) { saveTokens(t); return t; }); }
  function api(method, args) { args = args || []; return Billing[method].apply(Billing, [accessToken].concat(args)).catch(function (err) { if (!refreshToken || !err || (err.status !== 401 && err.status !== 403)) throw err; return renew().then(function () { return Billing[method].apply(Billing, [accessToken].concat(args)); }); }); }
  function signIn(pending) {
    if (pending) sessionStorage.setItem(K.pending, pending);
    var returnUrl = new URL(location.href.split("#")[0]);
    if (root.dataset.view === "wizard") returnUrl.searchParams.delete("source");
    return Billing.createPkce().then(function (p) {
      sessionStorage.setItem(K.verifier, p.codeVerifier);
      location.href = Billing.authorizeUrl(returnUrl.toString(), { codeChallenge: p.codeChallenge, codeChallengeMethod: p.codeChallengeMethod });
    });
  }
  function clearAuthParams() { var u = new URL(location.href); var ch = !!u.hash; u.hash = ""; ["code", "access_token", "refresh_token", "provider_token", "expires_at", "expires_in", "token_type", "state", "error", "error_description"].forEach(function (k) { if (u.searchParams.has(k)) { u.searchParams.delete(k); ch = true; } }); if (ch) history.replaceState(null, "", u.pathname + (u.search || "")); }
  function handleAuth() { var t = Billing.parseAuthTokens(location.href); if (t.error) { clearAuthParams(); return Promise.reject(new Error(t.error)); } if (!t.code) return Promise.resolve(); var v = sessionStorage.getItem(K.verifier) || ""; if (!v) { clearAuthParams(); return Promise.reject(new Error("Sign-in check failed. Start again.")); } return Billing.exchangeCodeForSession(t.code, v).then(function (s) { sessionStorage.removeItem(K.verifier); if (!s.accessToken) throw new Error("Sign-in did not return a session."); saveTokens(s); clearAuthParams(); }); }
  function currentUrl(params) { var u = new URL(location.href); u.hash = ""; u.search = ""; Object.keys(params || {}).forEach(function (k) { u.searchParams.set(k, params[k]); }); return u.toString(); }
  function checkout(planId) {
    if (checkoutPending) return;
    checkoutPending = true;
    root.querySelectorAll("[data-migration-plan]").forEach(function (button) { button.disabled = true; });
    var button = root.querySelector('[data-migration-plan="' + planId + '"]');
    if (button) button.textContent = "Opening Stripe…";
    return api("checkout", [planId, { successUrl: currentUrl({ checkout: "success" }), cancelUrl: currentUrl({ checkout: "cancelled" }) }])
      .then(function (r) { location.href = r.url; })
      .catch(function (e) { checkoutPending = false; render(e.message); });
  }

  function renderSignIn(err) {
    var history = root.dataset.view === "project";
    root.innerHTML = head() +
      '<section class="mig-sheet mig-entry"><div class="mig-entry-copy"><h2>' + (history ? "Sign in to see your migrations" : "Sign in with GitHub to migrate") + '</h2>' +
      '<p class="lead">Use the GitHub account linked to your Nativize plan or migration credit.</p>' +
      (err ? note("err", esc(err)) : "") +
      '<button class="btn btn-primary" id="migSignin">Sign in with GitHub</button></div>' + transferRoute() + '</section>';
    document.getElementById("migSignin").onclick = function () {
      var button = this;
      button.disabled = true;
      button.textContent = "Opening GitHub…";
      signIn("migration").catch(function () { renderSignIn("Could not open GitHub. Try signing in again."); });
    };
  }

  /* ---------- shared chrome ---------- */
  var STEPS = ["Source", "Destination", "Review", "Transfer", "Results"];
  function head(sub) {
    return '<div class="mig-top"><div class="mig-title"><a class="mig-back" href="/migration/">Nativize Migration</a>' +
      '<h1>' + (root.dataset.view === "project" ? 'Migration history' : sourceLabel() + ' to Supabase') + '</h1>' +
      (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div><nav class="mig-top-links" aria-label="Migration navigation">' +
      (root.dataset.view === "project" ? '<a href="/migration/new/">Migration wizard</a>' : '<a href="/migration/project/">Migration history</a>') +
      '<a href="/lovable-to-supabase/">Guide</a></nav></div>';
  }
  function progress(active) {
    return '<ol class="mig-stepper" aria-label="Migration steps">' + STEPS.map(function (s, i) {
      var cls = i < active ? "done" : i === active ? "active" : "wait";
      return '<li class="seg ' + cls + '"' + (i === active ? ' aria-current="step"' : '') + '><span class="dot" aria-hidden="true">' + (i < active ? "✓" : (i + 1)) + '</span><span class="lbl">' + esc(s) + '</span></li>';
    }).join("") + "</ol>";
  }
  function note(cls, html) { return '<div class="mig-note ' + cls + '"' + (cls === "err" ? ' role="alert"' : '') + '>' + html + "</div>"; }
  var LOGO = {
    supabase: '<img src="/assets/supabase-logo.svg" alt="" />',
    lovable: '<img src="/assets/lovable-logo.svg" alt="" />'
  };
  function sourceProvider() { return draft.sourceProvider === "supabase-src" ? "supabase-src" : "lovable"; }
  function sourceLabel() { return sourceProvider() === "supabase-src" ? "Supabase" : "Lovable Cloud"; }
  function helperProjectRef(raw) {
    try {
      var url = new URL(raw);
      if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash) return "";
      var dedicated = url.hostname.match(/^([a-z0-9]+)\.functions\.supabase\.co$/);
      var standard = url.hostname.match(/^([a-z0-9]+)\.supabase\.co$/);
      if (dedicated && /^\/migrate-helper\/?$/.test(url.pathname)) return dedicated[1];
      if (standard && /^\/functions\/v1\/migrate-helper\/?$/.test(url.pathname)) return standard[1];
    } catch (_e) { /* malformed URL */ }
    return "";
  }
  function sameSourceProject(destination) { return helperProjectRef(draft.helperUrl) === destination.ref; }
  function transferRoute() {
    return '<div class="mig-route" aria-label="Migration route">' +
      '<div class="mig-route-stop"><span class="mig-route-icon">' + (sourceProvider() === "supabase-src" ? LOGO.supabase : LOGO.lovable) + '</span><div><small>Supported sources</small><strong>Lovable Cloud or Supabase</strong></div></div>' +
      '<div class="mig-route-line" aria-hidden="true"></div>' +
      '<div class="mig-route-stop"><span class="mig-route-icon">' + LOGO.supabase + '</span><div><small>Destination</small><strong>Your Supabase project</strong></div></div></div>';
  }
  function connCard(kind, name, sub, connected) {
    return '<div class="mig-conn' + (connected ? " connected" : "") + '"><div class="tile ' + kind + '">' + (LOGO[kind] || "") + '</div>' +
      '<div class="meta"><b>' + esc(name) + '</b><span>' + esc(sub) + '</span></div>' +
      '<div class="pill">' + (connected ? "✓ Connected" : "Not connected") + '</div></div>';
  }
  // Reassurance panel — makes the (already real) safety properties visible.
  function safePanel(extra) {
    var rows = [
      ["01", "Your own private key", "This helper only answers requests carrying the random key baked into your copy of the code. Nobody else — not even Nativize — can call it."],
      ["02", "Read-only &amp; open", "The helper only reads. You can see every line before you deploy it, and it never writes to or deletes from your Lovable project."],
      ["03", "Temporary credentials", "The migration service uses your credentials for the transfer. The wizard clears them from this tab when you finish."],
      ["04", "You remove it after", "When the migration is done, you delete the helper — the access closes with it."]
    ].concat(extra || []);
    return '<details class="mig-safe"><summary><span class="shield" aria-hidden="true"></span> Security and privacy <span class="chev">›</span></summary><div class="safe-body">' +
      rows.map(function (r) { return '<div class="safe-row"><div class="ic">' + r[0] + '</div><div><b>' + r[1] + '</b><p>' + r[2] + '</p></div></div>'; }).join("") + "</div></details>";
  }

  /* ---------- Step 0: Connect the source ---------- */
  function renderConnect(err) {
    var isSupabase = sourceProvider() === "supabase-src";
    var hasKey = !!draft.accessKey;
    var code = hasKey ? Helper.helperCode(draft.accessKey) : "";
    var pinged = draft.source && (draft.source.connected || draft.source.tables || draft.source.users || draft.source.buckets);
    // Step 2 content: generate the unique key on the spot, then reveal the code.
    var codeStep = hasKey
      ? '<p>' + (isSupabase ? 'Replace the editor contents with this helper code.' : 'In Lovable, open <b>Cloud / Edge Functions / migrate-helper</b>. Replace the code and save.') + '</p>' +
        '<div class="mig-code-actions"><button class="btn btn-glass" data-copy-code>Copy helper code</button><button class="btn btn-ghost" id="mhRegen">New key</button></div>' +
        '<details class="mig-reveal"><summary>Preview helper code <span class="chev" aria-hidden="true">›</span></summary><div class="mig-code"><pre>' + esc(code) + '</pre></div></details>'
      : '<button class="btn btn-primary" id="mhGen">Generate helper code</button>';
    var nextAction = '<button class="btn btn-primary" id="mhNext"' + (pinged ? "" : " hidden") + '>Continue to Supabase</button>' +
      '<button class="btn btn-primary" id="mhTest"' + (pinged ? " hidden" : "") + (hasKey ? "" : " disabled") + '>Test helper</button>';
    var body = '<div class="mig-sheet">' +
      '<h2>Connect your ' + (isSupabase ? 'source Supabase project' : 'Lovable project') + '</h2>' +
      '<p class="lead">Add a temporary helper to copy your data. The helper has read-only access.</p>' +
      (draft.projectId ? '' : '<div class="mig-field"><label for="migrationSource">Source platform</label><select id="migrationSource"><option value="lovable"' + (isSupabase ? '' : ' selected') + '>Lovable Cloud</option><option value="supabase-src"' + (isSupabase ? ' selected' : '') + '>Supabase project</option></select></div>') +
      connCard(isSupabase ? "supabase" : "lovable", sourceLabel(), pinged ? num(draft.source.tables) + " tables · " + num(draft.source.users) + " users · " + num(draft.source.objects) + " files" : "Read-only source", pinged) +
      (err ? note("err", esc(err)) : "") +
      '<div class="mig-steps">' +
        step("1", "Create the helper", isSupabase ? 'Open <b>Edge Functions</b> in your source Supabase dashboard. Choose <b>Deploy a new function / Via Editor</b> and name it <code class="inline">migrate-helper</code>.' : 'Tell Lovable: <code class="inline">Create an empty edge function called migrate-helper</code>.') +
        step("2", "Add your helper code", codeStep) +
        step("3", "Deploy and connect", (isSupabase ? '<p>Deploy, open the function’s <b>Details</b> tab, and turn off <b>Verify JWT</b> for this helper. The generated key protects access. Copy the function URL.</p>' : '<p>Tell Lovable: <code class="inline">Deploy migrate-helper with verify_jwt = false</code> Then copy its function URL.</p>') +
          '<div class="mig-field"><label for="mhUrl">Helper URL</label><input type="url" id="mhUrl" placeholder="https://YOUR-REF.functions.supabase.co/migrate-helper" value="' + esc(draft.helperUrl) + '"' + (hasKey ? "" : " disabled") + '></div>') +
      '</div>' +
      safePanel() +
      '<div class="mig-actions"><a class="btn btn-ghost" href="/migration/">Cancel</a><span class="spacer"></span>' + nextAction + '</div></div>';
    root.innerHTML = head() + progress(0) + body;
    var source = document.getElementById("migrationSource");
    if (source) source.onchange = function () {
      draft.sourceProvider = this.value;
      draft.accessKey = ""; draft.helperUrl = ""; draft.source = null;
      draft.targetUrl = ""; draft.targetEmpty = null; creds = { targetConn: "", targetKey: "" };
      save(); render(); document.getElementById("migrationSource").focus();
    };
    var gen = document.getElementById("mhGen"); if (gen) gen.onclick = function () { draft.accessKey = Helper.randomKey(); save(); render(); toast("Your unique helper code is ready"); };
    var regen = document.getElementById("mhRegen"); if (regen) regen.onclick = function () { if (!confirm("Generate a new key? You'll need to paste and redeploy the helper code again.")) return; draft.accessKey = Helper.randomKey(); draft.source = { tables: 0, users: 0, buckets: 0, objects: 0 }; save(); render(); };
    var cp = document.querySelector("[data-copy-code]"); if (cp) cp.onclick = function () { navigator.clipboard.writeText(code).then(function () { toast("Helper code copied"); }).catch(function () { root.querySelector(".mig-reveal").open = true; toast("Copy the code from the preview"); }); };
    var urlEl = document.getElementById("mhUrl"); if (urlEl) urlEl.oninput = function () {
      draft.helperUrl = this.value.trim(); draft.source = null; draft.targetEmpty = null; save();
      document.getElementById("mhNext").hidden = true;
      document.getElementById("mhTest").hidden = false;
    };
    var testEl = document.getElementById("mhTest"); if (testEl) testEl.onclick = testSource;
    var nextEl = document.getElementById("mhNext"); if (nextEl) nextEl.onclick = function () { draft.step = 1; save(); render(); };
  }
  function step(n, title, body) { return '<div class="mig-step"><div class="n">' + n + '</div><div class="body"><h4>' + esc(title) + '</h4><div class="body-copy">' + body + "</div></div></div>"; }

  // Ping the helper directly from the browser (it is CORS-enabled + key-gated).
  function testSource() {
    if (!draft.accessKey) { renderConnect("Generate your helper code first (Step 2)."); return; }
    var btn = document.getElementById("mhTest");
    var url = (document.getElementById("mhUrl").value || "").trim();
    var key = draft.accessKey;
    if (!helperProjectRef(url)) { renderConnect("Enter the HTTPS URL for your migrate-helper function."); return; }
    draft.helperUrl = url; save();
    btn.disabled = true; btn.textContent = "Testing…";
    fetch(url, { method: "POST", redirect: "error", headers: { "Content-Type": "application/json", "x-migrate-key": draft.accessKey }, body: JSON.stringify({ action: "ping" }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok || !res.j.ok) throw new Error(res.j && res.j.error ? res.j.error : "Helper did not respond. Check it's deployed with verify_jwt = false and the code was saved.");
        if (draft.helperUrl !== url || draft.accessKey !== key) return;
        draft.source = { connected: true, tables: res.j.tables || 0, users: res.j.users || 0, buckets: res.j.buckets || 0, objects: res.j.objects || 0 };
        save(); render();
      })
      .catch(function (e) { if (draft.helperUrl === url && draft.accessKey === key) renderConnect("Could not reach the helper: " + e.message); });
  }

  /* ---------- Step 1: Connect Supabase ---------- */
  // Pull the project ref out of a Supabase connection string (direct OR pooler)
  // so we can auto-fill the project URL — one less thing for the user to paste.
  function deriveTarget(conn) {
    conn = String(conn || "");
    var m = conn.match(/@db\.([a-z0-9]{18,24})\.supabase\.co/i)      // direct connection
      || conn.match(/\/\/postgres\.([a-z0-9]{18,24})[:@]/i);         // session/transaction pooler
    var ref = m && m[1].toLowerCase();
    return ref ? { ref: ref, url: "https://" + ref + ".supabase.co" } : null;
  }
  // The secret key is only used to upload storage files. Skip asking for it
  // when the source project has no storage.
  function needsStorageKey() { return (draft.source && (draft.source.objects || draft.source.buckets)) > 0; }

  function renderTarget(err) {
    var derived = deriveTarget(creds.targetConn);
    var resume = !!draft.checkpoint;
    var keyField = needsStorageKey()
      ? '<div class="mig-field"><label for="tgKey">Storage secret key</label><p class="mig-field-help" id="tgKeyHelp">Find it under Supabase Settings / API Keys.</p>' +
          '<input type="password" id="tgKey" aria-describedby="tgKeyHelp" spellcheck="false" autocomplete="off" placeholder="sb_secret_… or service_role key" value="' + esc(creds.targetKey) + '"></div>'
      : "";
    var body = '<div class="mig-sheet">' +
      '<h2>' + (resume ? 'Reconnect to resume' : 'Connect your target Supabase') + '</h2>' +
      '<p class="lead">' + (resume ? 'Re-enter credentials for the same Supabase project to continue from your saved progress.' : 'Create a brand-new, empty Supabase project, click <b>Connect</b> at the top of its dashboard, and paste the connection string. We read the project details from it automatically.') + '</p>' +
      connCard("supabase", "Supabase", draft.targetEmpty === true ? "Connected · empty and ready" : derived ? "Project " + esc(derived.ref) + " · test to continue" : "Paste your connection string", draft.targetEmpty === true) +
      (err ? note("err", esc(err)) : "") +
      '<div class="mig-field"><label for="tgConn">Database connection string</label><p class="mig-field-help" id="tgConnHelp">In Supabase, open Connect and choose Direct connection or Session pooler.</p>' +
        '<textarea id="tgConn" aria-describedby="tgConnHelp" spellcheck="false" autocomplete="off" placeholder="postgresql://postgres:[YOUR-PASSWORD]@db.YOUR-REF.supabase.co:5432/postgres">' + esc(creds.targetConn) + '</textarea>' +
        (derived ? '<div class="mig-note ok" style="margin:8px 0 0">✓ Project detected: <b>' + esc(derived.ref) + '</b></div>' : '') + '</div>' +
      keyField +
      (resume ? '' : '<label class="mig-check"><input type="checkbox" id="tgBlank"' + (draft.targetEmpty !== null ? " checked" : "") + '><span>I confirm this is a <b>fresh / empty</b> Supabase project.</span></label>') +
      (draft.targetEmpty === false ? note("warn", "⚠ The target already has tables in <code class=\"inline\">public</code>. You can continue — existing rows aren’t overwritten (insert-if-absent).") : "") +
      safePanel() +
      (resume ? '<div class="mig-actions"><button class="btn btn-primary" id="tgTest">Reconnect</button></div></div>' : '<div class="mig-actions"><button class="btn btn-ghost" id="tgBack">← Back</button><span class="spacer"></span>' +
        '<button class="btn btn-glass" id="tgTest">Test connection</button>' +
        '<button class="btn btn-primary" id="tgNext" ' + (draft.targetEmpty === null ? "disabled" : "") + '>Continue</button></div></div>');
    root.innerHTML = head() + progress(1) + body;
    var connEl = document.getElementById("tgConn");
    connEl.oninput = function () {
      creds.targetConn = this.value.trim();
      // Live-update the "project detected" hint without a full re-render.
      var d = deriveTarget(creds.targetConn); var hint = connEl.parentNode.querySelector(".mig-note");
      if (d) { if (!hint) { hint = document.createElement("div"); hint.className = "mig-note ok"; hint.style.margin = "8px 0 0"; connEl.parentNode.appendChild(hint); } hint.innerHTML = "✓ Project detected: <b>" + esc(d.ref) + "</b> — we\'ll fill in the rest."; }
      else if (hint) hint.remove();
    };
    var keyEl = document.getElementById("tgKey"); if (keyEl) keyEl.oninput = function () { creds.targetKey = this.value.trim(); };
    document.getElementById("tgTest").onclick = testTarget;
    if (!resume) {
      document.getElementById("tgBack").onclick = function () { draft.step = 0; save(); render(); };
      document.getElementById("tgNext").onclick = function () { if (draft.targetEmpty !== null) { draft.step = 2; save(); render(); } };
    }
  }
  function testTarget() {
    if (!accessToken) { signIn("target"); return; }
    var btn = document.getElementById("tgTest");
    var conn = (document.getElementById("tgConn").value || "").trim();
    var keyEl = document.getElementById("tgKey");
    if (!/^postgres(ql)?:\/\/.+@.+/.test(conn)) { renderTarget("Paste your Supabase Postgres connection string (from the Connect button in your dashboard)."); return; }
    var derived = deriveTarget(conn);
    if (!derived) { renderTarget("Couldn\'t read your project ref from that string. Copy the full connection string from Supabase → Connect."); return; }
    if (sameSourceProject(derived)) { renderTarget("Choose a different Supabase project. The source and destination must be separate."); return; }
    if (needsStorageKey() && !(keyEl && keyEl.value.trim())) { renderTarget("Add your secret key so we can copy your storage files, or it will be skipped."); return; }
    if (draft.checkpoint && derived.url !== draft.targetUrl) { renderTarget("Use the original destination Supabase project to resume."); return; }
    if (!draft.checkpoint && !document.getElementById("tgBlank").checked) { renderTarget("Please confirm the target project is fresh / empty."); return; }
    creds.targetConn = conn; if (keyEl) creds.targetKey = keyEl.value.trim(); draft.targetUrl = derived.url; save();
    btn.disabled = true; btn.textContent = "Testing…";
    api("runMigrationStep", [{ phase: "test", sourceProvider: sourceProvider(), projectId: draft.projectId, helperUrl: draft.helperUrl, helperKey: draft.accessKey, targetConn: conn, targetUrl: derived.url }])
      .then(function (r) {
        if (!r.ok) throw new Error(r.error || "Target test failed.");
        if (draft.checkpoint) {
          runState = restoreCheckpoint(draft.checkpoint);
          runState.paused = true;
          draft.step = 3;
          save(); renderRun();
          return;
        }
        draft.source = r.source || draft.source;
        if (sourceProvider() === "supabase-src" && !draft.projectId && !r.targetEmpty) {
          draft.targetEmpty = null; save(); renderTarget("This destination already has tables, auth accounts, or storage buckets. Choose a fresh Supabase project."); return;
        }
        draft.targetEmpty = !!r.targetEmpty;
        save(); render();
      })
      .catch(function (e) { renderTarget("Target test failed: " + e.message); });
  }

  /* ---------- Step 2: Review + entitlement gate ---------- */
  function loadAccess() {
    return api("migrationAccess").then(function (a) { access = a; render(); })
      .catch(function () { render("Could not verify migration access. Try checking your access again."); });
  }
  function renderAccess(err) {
    root.innerHTML = head() + progress(1) + '<div class="mig-sheet"><h2>Get migration access</h2>' +
      '<p class="lead">You’ll need migration access before testing your Supabase connection.</p>' +
      (err ? note("warn", esc(err)) : "") + paywall() +
      '<div class="mig-actions"><button class="btn btn-ghost" id="accessBack">Back to source</button><button class="btn btn-glass" id="reloadAccess">Check access again</button></div></div>';
    document.getElementById("accessBack").onclick = function () { draft.step = 0; save(); render(); };
    document.getElementById("reloadAccess").onclick = function () { this.disabled = true; loadAccess(); };
    bindCheckout();
  }
  function renderReview(err) {
    var s = draft.source || {};
    var stats = '<div class="mig-stats">' +
      stat(num(s.tables), "tables") + stat(num(s.users), "users") + stat(num(s.buckets), "buckets") + stat(num(s.objects), "storage files") + '</div>';
    var gate;
    if (!accessToken) {
      gate = '<div class="mig-note">Sign in to check your access.</div><button class="btn btn-primary" id="rvSignin">Sign in with GitHub</button>';
    } else if (!access) {
      gate = '<div class="mig-note">Checking your access…</div>';
    } else if (draft.projectId) {
      gate = note("ok", "This migration already has access. Continuing uses the same project.") + '<button class="btn btn-primary" id="rvStart">Continue migration</button>';
    } else if (access.access === "max") {
      gate = note("ok", "Included with your <b>Max</b> plan. No credit is used.") + '<button class="btn btn-primary" id="rvStart">Start migration</button>';
    } else if (access.access === "credit") {
      gate = note("ok", "You have <b>" + num(access.credits_available) + "</b> single-migration credit" + (access.credits_available === 1 ? "" : "s") + ". One will be used when you start.") + '<button class="btn btn-primary" id="rvStart">Use 1 credit &amp; start</button>';
    } else {
      gate = paywall();
    }
    var body = '<div class="mig-sheet">' +
      '<h2>Review your transfer</h2>' +
      '<p class="lead">Review what will move from ' + sourceLabel() + ' to your destination Supabase project.</p>' +
      (err ? note("err", esc(err)) : "") + stats +
      (draft.targetEmpty === false ? note("warn", "Target isn’t empty — existing data is kept; only missing rows and tables are added.") : "") +
      note("ok", "Copies your <b>database schema &amp; rows</b>, <b>auth users with password hashes</b>, <b>storage files &amp; buckets</b>, and row-level-security policies. Edge functions and auth-provider settings come with a checklist afterward.") +
      (draft.projectId ? '' : '<div class="mig-field"><label for="migrationName">Migration name <span class="hint">Optional</span></label><input id="migrationName" maxlength="120" placeholder="' + sourceLabel() + ' to Supabase" value="' + esc(draft.name || '') + '"></div>') +
      '<div class="mig-review-action">' + gate + '</div>' +
      '<div class="mig-actions"><button class="btn btn-ghost" id="rvBack">← Back</button><span class="spacer"></span></div></div>';
    root.innerHTML = head() + progress(2) + body;
    document.getElementById("rvBack").onclick = function () { draft.step = 1; save(); render(); };
    var si = document.getElementById("rvSignin"); if (si) si.onclick = function () { signIn("review"); };
    var st = document.getElementById("rvStart"); if (st) st.onclick = startMigration;
    var name = document.getElementById("migrationName"); if (name) name.oninput = function () { draft.name = this.value; save(); };
    bindCheckout();
  }
  function stat(v, l) { return '<div class="mig-stat"><b>' + v + "</b><span>" + esc(l) + "</span></div>"; }
  function paywall() {
    var singlePrice = singleOffer && singleOffer.available && formatOffer(singleOffer);
    return '<div class="mig-paywall"><p class="sub" style="text-align:center">Migration is included with Max, or buy a single migration.</p>' +
      '<div class="price-row">' +
        '<div class="mig-pay-card card"><h3>Max</h3><div class="amt">$79 <span style="font-size:14px;color:var(--muted)">CAD/mo</span></div><ul><li>Unlimited migrations</li><li>Up to 10 native apps</li><li>Everything in Pro</li></ul><button class="btn btn-primary" data-migration-plan="max" style="width:100%">Get Max</button></div>' +
        '<div class="mig-pay-card card"><h3>Single migration</h3><div class="amt" data-migration-price>' + (singlePrice ? esc(singlePrice) + ' one-time' : 'One-time') + '</div><ul><li>One migration credit</li><li>Database, users and storage</li><li>No subscription</li></ul><button class="btn btn-glass" data-migration-plan="migration" style="width:100%"' + (singlePrice ? '' : ' disabled') + '>' + (singlePrice ? 'Buy one migration' : singleOffer ? 'Currently unavailable' : 'Checking availability…') + '</button></div>' +
      '</div><p style="color:var(--muted);font-size:12.5px">You stay in control · No raw secrets stored · Safe, resumable transfer</p></div>';
  }
  function formatOffer(offer) { return new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD", currencyDisplay: "code" }).format(offer.unit_amount / 100); }
  function bindCheckout() {
    root.querySelectorAll("[data-migration-plan]").forEach(function (button) {
      button.onclick = function () { checkout(button.dataset.migrationPlan); };
    });
    if (!singleOffer && root.querySelector('[data-migration-plan="migration"]')) {
      Billing.migrationOffer().then(function (offer) { singleOffer = offer; })
        .catch(function () { singleOffer = { available: false }; })
        .then(function () {
          var price = root.querySelector("[data-migration-price]");
          var button = root.querySelector('[data-migration-plan="migration"]');
          if (!price || !button || checkoutPending) return;
          if (singleOffer.available) price.textContent = formatOffer(singleOffer) + " one-time";
          button.disabled = !singleOffer.available;
          button.textContent = singleOffer.available ? "Buy one migration" : "Currently unavailable";
        });
    }
  }

  /* ---------- Step 3: Run ---------- */
  var RUN_PHASES = [
    { id: "schema", label: "Database schema", hint: "Creating tables, types and indexes" },
    { id: "data", label: "Table data", hint: "Copying rows" },
    { id: "auth", label: "Auth users", hint: "Copying accounts with password hashes" },
    { id: "storage", label: "Storage files", hint: "Copying buckets and objects" },
    { id: "finalize", label: "Keys, indexes & policies", hint: "Foreign keys, RLS and sequences" }
  ];
  function freshRunState() {
    return {
      phase: 0,
      phases: RUN_PHASES.map(function (p) { return { id: p.id, label: p.label, hint: p.hint, status: "wait", detail: "" }; }),
      tableNames: [],
      cursors: { data: { i: 0, offset: 0 }, auth: { offset: 0 }, storage: { i: 0 } },
      totals: { data: 0, auth: 0, storage: 0 },
      failedFiles: [],
      storageExpected: 0,
      warnings: [],
      pct: 0,
      error: null,
      running: false
    };
  }
  function startMigration() {
    var destination = deriveTarget(creds.targetConn);
    if (!destination || (needsStorageKey() && !creds.targetKey)) { draft.step = 1; save(); renderTarget("Re-enter your target connection string" + (needsStorageKey() ? " and secret key" : "") + " to start (not saved, for security)."); return; }
    if (sameSourceProject(destination)) return renderReview("Choose a different Supabase project. The source and destination must be separate.");
    if (sourceProvider() === "supabase-src" && !draft.projectId && (draft.targetEmpty !== true || draft.targetUrl !== destination.url)) {
      draft.step = 1; renderTarget("Test your fresh destination before starting."); return;
    }
    var btn = document.getElementById("rvStart"); if (btn) { btn.disabled = true; btn.textContent = "Preparing…"; }
    (draft.projectId ? Promise.resolve({ id: draft.projectId }) : api("createMigrationProject", [{ name: (draft.name || "").trim() || sourceLabel() + " to Supabase", source: sourceProvider(), target: "supabase", targetProjectRef: destination.ref }]))
      .then(function (created) {
        var id = Array.isArray(created) ? (created[0] && created[0].id) : created.id;
        if (!id) throw new Error("Could not create the migration project.");
        draft.projectId = id; draft.step = 3; draft.targetUrl = destination.url;
        runState = freshRunState();
        saveCheckpoint();
        render();
        api("updateMigrationStatus", [id, "run"]).catch(function () {}).then(runEngine);
      })
      .catch(function (e) {
        var extra = /PAYMENT_REQUIRED/.test(e.message) ? " No credit was used." : "";
        renderReview((/(PAYMENT_REQUIRED|402)/.test(e.message) ? "Migration access required — buy Max or a single migration." : e.message) + extra);
      });
  }

  function step4Payload(extra) {
    return Object.assign({ projectId: draft.projectId, helperUrl: draft.helperUrl, helperKey: draft.accessKey, targetConn: creds.targetConn, targetKey: creds.targetKey, targetUrl: draft.targetUrl }, extra || {});
  }
  function setPhase(i, status, detail) {
    runState.phases[i].status = status;
    if (detail != null) runState.phases[i].detail = detail;
    runState.pct = Math.round(((i + (status === "done" ? 1 : 0.5)) / RUN_PHASES.length) * 100);
    if (status === "done") saveCheckpoint();
    renderRun();
  }
  function addWarns(w) { if (w && w.length) runState.warnings = runState.warnings.concat(w).slice(0, 200); }

  function runEngine() {
    if (runState.running) return;
    runState.running = true;
    runState.paused = false;
    runState.pauseRequested = false;
    runState.error = null;
    runState.cursors = runState.cursors || { data: { i: 0, offset: 0 }, auth: { offset: 0 }, storage: { i: 0 } };
    runState.totals = runState.totals || { data: 0, auth: 0, storage: 0 };
    function fail(i, msg) { runState.phases[Math.min(i, RUN_PHASES.length - 1)].status = "err"; runState.error = msg; renderRun(); }
    function done(i) { return runState.phases[i] && runState.phases[i].status === "done"; }
    function checkPause() { if (runState.pauseRequested) throw pauseAtCheckpoint; }

    function doSchema() {
      if (done(0)) return Promise.resolve();
      setPhase(0, "active", "Reading and applying schema…");
      return api("runMigrationStep", [step4Payload({ phase: "schema" })]).then(function (r) {
        if (r.error) throw new Error(r.error);
        runState.tableNames = r.tableNames || []; addWarns(r.warnings);
        setPhase(0, "done", num(r.applied || 0) + " objects created" + (runState.tableNames.length ? " · " + num(runState.tableNames.length) + " tables" : ""));
      });
    }
    function doData() {
      checkPause();
      if (done(1)) return Promise.resolve();
      setPhase(1, "active", "Copying rows…");
      var tableNames = runState.tableNames || [];
      var cursor = runState.cursors.data || { i: 0, offset: 0 };
      var total = runState.totals.data || 0;
      function loop() {
        checkPause();
        return api("runMigrationStep", [step4Payload({ phase: "data", tables: tableNames, cursor: cursor })]).then(function (r) {
          if (r.error) throw new Error(r.error);
          addWarns(r.warnings); total += (r.inserted || 0); runState.totals.data = total;
          if (r.cursor) { cursor = r.cursor; runState.cursors.data = cursor; }
          if (r.done) { setPhase(1, "done", num(total) + " rows copied"); return; }
          runState.phases[1].detail = "Copying rows… " + num(total) + " so far" + (r.table ? " (" + r.table + ")" : ""); saveCheckpoint(); renderRun();
          return loop();
        });
      }
      return tableNames.length ? loop() : (setPhase(1, "done", "No tables"), Promise.resolve());
    }
    function doAuth() {
      checkPause();
      if (done(2)) return Promise.resolve();
      setPhase(2, "active", "Copying user accounts…");
      var cursor = runState.cursors.auth || { offset: 0 };
      var total = runState.totals.auth || 0;
      function loop() {
        checkPause();
        return api("runMigrationStep", [step4Payload({ phase: "auth", cursor: cursor })]).then(function (r) {
          if (r.error) throw new Error(r.error);
          addWarns(r.warnings); total += (r.inserted || 0); runState.totals.auth = total;
          if (r.cursor) { cursor = r.cursor; runState.cursors.auth = cursor; }
          if (r.done) { setPhase(2, "done", num(total) + " users copied (passwords intact)"); return; }
          runState.phases[2].detail = num(total) + " users so far…"; saveCheckpoint(); renderRun();
          return loop();
        });
      }
      return loop();
    }
    function doStorage() {
      checkPause();
      if (done(3)) return Promise.resolve();
      setPhase(3, "active", "Copying storage files…");
      var cursor = runState.cursors.storage || { i: 0 };
      var uploaded = runState.totals.storage || 0;
      function loop() {
        checkPause();
        return api("runMigrationStep", [step4Payload({ phase: "storage", cursor: cursor, reportStorage: true })]).then(function (r) {
          if (r.error) throw new Error(r.error);
          addWarns(r.warnings); uploaded += (r.uploaded || 0); runState.totals.storage = uploaded;
          runState.failedFiles = runState.failedFiles.concat(r.failedFiles || []);
          if (!Array.isArray(r.failedFiles) && r.warnings && r.warnings.length) {
            addWarns(["Some files were skipped. Download this report and copy the listed files manually."]);
          }
          runState.storageExpected = r.total || 0;
          if (r.cursor) { cursor = r.cursor; runState.cursors.storage = cursor; }
          if (r.done) { setPhase(3, "done", num(uploaded) + " files copied"); return; }
          runState.phases[3].detail = "Checked " + num(r.processed || 0) + " of " + num(r.total || 0) + " files…"; saveCheckpoint(); renderRun();
          return loop();
        });
      }
      return loop();
    }
    function doFinalize() {
      checkPause();
      if (done(4)) return Promise.resolve();
      setPhase(4, "active", "Applying keys, indexes and policies…");
      return api("runMigrationStep", [step4Payload({ phase: "finalize" })]).then(function (r) {
        if (r.error) throw new Error(r.error);
        addWarns(r.warnings); setPhase(4, "done", num(r.applied || 0) + " constraints/policies applied");
      });
    }

    doSchema().then(doData).then(doAuth).then(doStorage).then(doFinalize)
      .then(function () {
        checkPause();
        runState.running = false;
        runState.pct = 100; renderRun();
      })
      .then(function () {
        if (runState.failedFiles.length) return renderStorageReview();
        return finishMigration();
      })
      .catch(function (e) {
        runState.running = false;
        runState.pauseRequested = false;
        if (e !== pauseAtCheckpoint) return fail(runState.phase, e.message);
        runState.paused = true;
        renderRun();
      });
  }

  function renderRun() {
    if (root.dataset.rendered !== "run") { root.innerHTML = head("Sit back — this runs automatically and resumes safely if a step retries.") + progress(3) + '<div class="mig-sheet" id="runPanel"></div>'; root.dataset.rendered = "run"; }
    var active = -1; runState.phases.forEach(function (p, i) { if (p.status === "active" || p.status === "err") active = i; });
    runState.phase = active < 0 ? runState.phases.length : active;
    var panel = document.getElementById("runPanel");
    var status = runState.paused || runState.error ? "Paused" : runState.pauseRequested ? "Pausing after the current batch…" : runState.pct >= 100 ? "Wrapping up…" : "Keep this tab open while migrating";
    var controls = runState.running && runState.pct < 100 ? '<button class="btn btn-glass" id="runPause"' + (runState.pauseRequested ? ' disabled' : '') + '>Pause after this batch</button>' :
      runState.error || runState.paused ? '<button class="btn btn-primary" id="runRetry">' + (runState.error ? 'Retry this step' : 'Resume migration') + '</button>' : '';
    panel.innerHTML = '<div class="mig-run-head"><div class="mig-run-pct">' + runState.pct + '%</div><div class="mig-run-sub" role="status">' + status + '</div></div>' +
      '<div class="mig-bar" role="progressbar" aria-label="Migration progress" aria-valuenow="' + runState.pct + '" aria-valuemin="0" aria-valuemax="100"><i style="width:' + runState.pct + '%"></i></div>' +
      runState.phases.map(function (p) {
        var ic = p.status === "done" ? "✓" : p.status === "err" ? "!" : p.status === "active" ? "" : "";
        return '<div class="mig-phase ' + p.status + '"><div class="ic">' + ic + '</div><div class="txt"><b>' + esc(p.label) + '</b><span>' + esc(p.detail || p.hint) + '</span></div></div>';
      }).join("") +
      (runState.warnings.length ? '<details class="mig-warns"><summary>' + num(runState.warnings.length) + ' notes / items to review</summary><ul>' + runState.warnings.slice(0, 60).map(function (w) { return "<li>" + esc(w) + "</li>"; }).join("") + "</ul></details>" : "") +
      (runState.error ? note("err", "<b>Paused:</b> " + esc(runState.error)) : "") +
      (controls ? '<div class="mig-actions">' + controls + '</div>' : '');
    var rr = document.getElementById("runRetry"); if (rr) rr.onclick = runEngine;
    var pause = document.getElementById("runPause");
    if (pause) pause.onclick = function () { runState.pauseRequested = true; renderRun(); };
  }

  function reportSummary(report) {
    return '<div class="mig-stats">' + stat(num(report.tableNames.length), "schema tables") +
      stat(num(report.totals.data), "rows processed") + stat(num(report.totals.auth), "accounts processed") +
      stat(num(report.totals.storage) + ' / ' + num(report.storageExpected), "files copied") + '</div>';
  }

  function reportNotes(report) {
    if (!report.warnings.length && !report.failedFiles.length) return "";
    return '<details class="mig-warns" open><summary>Items to review before switching</summary><ul>' +
      report.failedFiles.map(function (file) { return '<li><b>' + esc(file.bucket_id + "/" + file.name) + '</b> · ' + esc(file.reason) + '</li>'; }).join("") +
      report.warnings.map(function (warning) { return '<li>' + esc(warning) + '</li>'; }).join("") + '</ul></details>';
  }

  function renderStorageReview(err) {
    root.innerHTML = head() + progress(3) + '<div class="mig-sheet"><h2>Review files that did not copy</h2>' +
      '<p class="lead">Retry a file or the full list using the same migration.</p>' +
      (err ? note("warn", esc(err)) : "") + reportSummary(runState) +
      '<div class="mig-field"><label for="fileSearch">Find a failed file</label><input type="search" id="fileSearch" placeholder="Search by bucket or filename"></div>' +
      '<div id="fileResults" class="mig-list"></div><p id="fileCount" class="mig-muted" role="status"></p><button class="btn btn-ghost" id="moreFailedFiles" data-file-action hidden>Show more files</button>' +
      '<div class="mig-actions"><button class="btn btn-ghost" id="finishWithMissingFiles" data-file-action>Finish with files skipped</button>' +
      '<button class="btn btn-glass" id="downloadMigrationReport" data-file-action>Download report</button><span class="spacer"></span>' +
      '<button class="btn btn-primary" id="retryMissingFiles" data-file-action>Retry failed files</button></div></div>';
    var search = document.getElementById("fileSearch");
    var fileLimit = 50;
    function showFiles() {
      var query = String(search.value || "").trim().toLowerCase();
      var matches = runState.failedFiles.filter(function (file) { return (file.bucket_id + "/" + file.name).toLowerCase().includes(query); });
      var visible = matches.slice(0, fileLimit);
      var container = document.getElementById("fileResults");
      container.innerHTML = visible.map(function (file, i) {
        return '<div class="mig-list-row"><div><strong>' + esc(file.bucket_id + "/" + file.name) + '</strong><p>' + esc(file.reason) +
          '</p></div><button class="btn btn-glass" data-file-action data-file-index="' + i + '" aria-label="Retry ' + esc(file.name) + '">Retry file</button></div>';
      }).join("") || '<p class="mig-empty">No matching files.</p>';
      document.getElementById("fileCount").textContent = num(visible.length) + " of " + num(matches.length) + " matching files";
      var more = document.getElementById("moreFailedFiles");
      more.hidden = visible.length >= matches.length;
      more.onclick = function () { fileLimit += 50; showFiles(); };
      container.querySelectorAll("[data-file-index]").forEach(function (button) {
        button.onclick = function () { beginFileRetry([visible[Number(button.dataset.fileIndex)]], button); };
      });
    }
    search.oninput = function () { fileLimit = 50; showFiles(); };
    showFiles();
    document.getElementById("downloadMigrationReport").onclick = function () { downloadReport(runState); };
    document.getElementById("finishWithMissingFiles").onclick = function () {
      if (confirm("Finish without these files? This clears the migration credentials. You can still copy the listed files manually.")) finishMigration();
    };
    document.getElementById("retryMissingFiles").onclick = function () { beginFileRetry(runState.failedFiles.slice(), this); };
    function beginFileRetry(files, button) {
      if (runState.retryingFiles) return;
      root.querySelectorAll("[data-file-action]").forEach(function (control) { control.disabled = true; });
      search.disabled = true;
      button.textContent = "Retrying…";
      retryFailedFiles(files);
    }
  }

  async function retryFailedFiles(files) {
    runState.retryingFiles = true;
    for (var file of files) {
      try {
        var result = await api("runMigrationStep", [step4Payload({ phase: "storage_retry", file: { bucket_id: file.bucket_id, name: file.name } })]);
        if (result.uploaded !== 1) throw new Error("The destination did not confirm the upload.");
        runState.totals.storage++;
        runState.failedFiles.splice(runState.failedFiles.indexOf(file), 1);
        saveCheckpoint();
      } catch (err) {
        file.reason = err.message;
      }
    }
    runState.retryingFiles = false;
    if (runState.failedFiles.length) renderStorageReview(num(runState.failedFiles.length) + " files still need attention.");
    else return finishMigration();
  }

  function finishMigration() {
    if (runState.finishing || runState.retryingFiles) return;
    runState.finishing = true;
    root.querySelectorAll("[data-file-action]").forEach(function (control) { control.disabled = true; });
    var finishButton = document.getElementById("finishWithMissingFiles");
    var retryButton = document.getElementById("retryMissingFiles");
    if (finishButton) finishButton.disabled = true;
    if (retryButton) retryButton.disabled = true;
    return api("updateMigrationStatus", [draft.projectId, "test"])
      .then(function (result) {
        if (result.status === "done") return;
        return api("updateMigrationStatus", [draft.projectId, "done"]);
      })
      .catch(function () { addWarns(["The transfer ended, but Nativize could not update the project status."]); })
      .then(function () { forgetCompletedMigrationInfo(); render(); });
  }

  function downloadReport(report) {
    var lines = ["Nativize migration report", "Schema tables: " + num(report.tableNames.length),
      "Rows processed: " + num(report.totals.data), "Accounts processed: " + num(report.totals.auth),
      "Files copied: " + num(report.totals.storage) + " of " + num(report.storageExpected), "", "Storage files still missing:"];
    report.failedFiles.forEach(function (file) { lines.push(file.bucket_id + "/" + file.name + " — " + file.reason); });
    lines.push("", "Other notes:", ...report.warnings, "", "Before switching: test logins, database access and storage, reconfigure auth providers, and redeploy edge functions.");
    var url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/plain" }));
    var link = document.createElement("a");
    link.href = url;
    link.download = "nativize-migration-report.txt";
    link.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ---------- Step 4: Done ---------- */
  function renderDone() {
    root.dataset.rendered = "";
    var doneData = completedMigration || { projectId: draft.projectId, source: draft.source || { tables: 0, users: 0, buckets: 0, objects: 0 } };
    var report = doneData.report;
    var needsReview = report && (report.failedFiles.length || report.warnings.length || report.totals.storage !== report.storageExpected);
    var cleanup = [
      ["Remove the migrate-helper function", "In your source project, remove the <code class=\"inline\">migrate-helper</code> Edge Function to close temporary access."],
      ["Delete the temporary secret key", "In Supabase → Settings → API Keys, delete the secret key you pasted here."],
      ["Reset your database password (optional)", "In Supabase → Database settings, rotate the postgres password used in the connection string."]
    ];
    var next = [
      ["Redeploy your edge functions", "The transfer moves data, not deployed function code. Bring your <code class=\"inline\">supabase/functions</code> source over and run <code class=\"inline\">supabase functions deploy</code>, then re-add their secrets."],
      ["Reconfigure auth providers", "Re-enable Google/Apple/GitHub sign-in and set Site URL + redirect URLs on the new project so logins keep working."],
      ["Point your app at the new project", "Update your Supabase URL + publishable (anon) key in your app, then run login, storage, and payment tests before switching for real."]
    ];
    var body = '<div class="mig-sheet">' +
      '<h2>' + (needsReview ? 'Migration finished with items to review' : 'Migration complete') + '</h2>' +
      '<p class="lead">Check your transfer results and test the new project before you switch.</p>' +
      (report ? reportSummary(report) + reportNotes(report) + '<button class="btn btn-glass" id="downloadMigrationReport">Download report</button>' : '') +
      note("ok", "Temporary helper details and target credentials have been cleared from this browser.") +
      '<h3 class="mig-subheading">Clean up temporary access</h3>' +
        cleanup.map(function (c, i) { return checkItem("cln" + i, c[0], c[1]); }).join("") +
      '<h3 class="mig-subheading">Finish the switch</h3>' +
        next.map(function (c, i) { return checkItem("nxt" + i, c[0], c[1]); }).join("") +
      '<div class="mig-actions"><a class="btn btn-ghost" href="/migration/project/">Migration history</a><span class="spacer"></span><a class="btn btn-primary" href="/app/">Build a native app</a></div></div>';
    root.innerHTML = head() + progress(4) + body;
    var download = document.getElementById("downloadMigrationReport");
    if (download) download.onclick = function () { downloadReport(report); };
    root.querySelectorAll(".mig-check-item input").forEach(function (b) {
      var key = "nz_mig_done_" + doneData.projectId + "_" + b.id;
      b.checked = localStorage.getItem(key) === "1";
      b.onchange = function () { try { localStorage.setItem(key, b.checked ? "1" : "0"); } catch (_e) {} };
    });
  }
  function checkItem(id, title, body) { return '<label class="mig-check-item" style="text-align:left"><input type="checkbox" id="' + id + '"><span><b>' + esc(title) + "</b><p>" + body + "</p></span></label>"; }

  /* ---------- Project view (/migration/:id) ---------- */
  var PROJECT_STATUS = { connect: "Setup", target: "Setup", scan: "Ready to review", run: "In progress", test: "Ready to verify", done: "Complete" };
  var PROVIDER_NAMES = { lovable: "Lovable Cloud", supabase: "Supabase", "supabase-src": "Supabase", zip: "ZIP upload" };
  function projectRoute(project) {
    return esc(PROVIDER_NAMES[project.source_provider] || project.source_provider) + ' to ' + esc(PROVIDER_NAMES[project.target_provider] || project.target_provider);
  }
  function statusLabel(project) {
    return '<span class="mig-status' + (project.status === "done" ? " complete" : "") + '">' + esc(PROJECT_STATUS[project.status] || project.status) + '</span>';
  }
  function displayDate(value) {
    var date = new Date(value);
    return value && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date) : 'Unknown date';
  }
  function renderHistory(list) {
    root.innerHTML = head("Review migrations linked to your GitHub account.") +
      '<section class="mig-sheet mig-wide"><div class="mig-history-heading"><h2>Your migrations</h2><a class="btn btn-primary" href="/migration/new/">Open migration wizard</a></div>' +
      '<div class="mig-filters"><div class="mig-field"><label for="projectSearch">Search migrations</label><input type="search" id="projectSearch" placeholder="Name or destination project ref"></div>' +
      '<div class="mig-field"><label for="projectFilter">Status</label><select id="projectFilter"><option value="all">All statuses</option><option value="active">In progress</option><option value="done">Complete</option></select></div></div>' +
      '<div id="projectResults" class="mig-list"></div><p id="projectCount" class="mig-muted" role="status"></p></section>';
    var search = document.getElementById("projectSearch");
    var filter = document.getElementById("projectFilter");
    function showProjects() {
      var query = String(search.value || "").trim().toLowerCase();
      var status = filter.value || "all";
      var matching = list.filter(function (project) {
        var statusMatches = status === "all" || (status === "done" ? project.status === "done" : project.status !== "done");
        return statusMatches && [project.name, project.target_project_ref].some(function (value) { return String(value || "").toLowerCase().includes(query); });
      });
      var items = matching.map(function (p) {
        return '<a class="mig-list-row mig-project-row" href="/migration/project/?id=' + encodeURIComponent(p.id) + '"><div><strong>' + esc(p.name) +
          '</strong><p>' + projectRoute(p) + ' · ' + esc(displayDate(p.updated_at || p.created_at)) + '</p></div>' + statusLabel(p) + '</a>';
      });
      document.getElementById("projectResults").innerHTML = items.join("") || '<p class="mig-empty">' + (list.length ? 'No migrations match these filters.' : 'No migrations yet. Completed and in-progress transfers will show here.') + '</p>';
      document.getElementById("projectCount").textContent = list.length >= 50 ? num(matching.length) + " of your latest 50 migrations" : num(matching.length) + " migrations";
    }
    search.oninput = filter.onchange = showProjects;
    showProjects();
  }
  function initProject() {
    var oldPath = location.pathname.match(/^\/migration\/([0-9a-f-]{36})/i);
    var id = oldPath ? oldPath[1] : new URLSearchParams(location.search).get("id");
    function showError(e) {
      root.innerHTML = head() + '<section class="mig-sheet mig-wide"><h2>Could not load migration</h2>' + note("err", esc(e.message)) + '<a class="btn btn-glass" href="/migration/project/">Migration history</a></section>';
    }
    if (!id) return api("listMigrationProjects").then(renderHistory).catch(showError);
    return api("getMigrationProject", [id]).then(function (data) {
      if (!data.project) throw new Error("Project not found for your account.");
      var p = data.project;
      var canResume = draft.projectId === p.id && p.status !== "done";
      root.innerHTML = head() + '<section class="mig-sheet mig-wide"><div class="mig-history-heading"><h2>' + esc(p.name) + '</h2>' + statusLabel(p) + '</div><p class="lead">' + projectRoute(p) + '</p>' +
        '<dl class="mig-project-meta"><div><dt>Started</dt><dd>' + esc(displayDate(p.created_at)) + '</dd></div><div><dt>Last updated</dt><dd>' + esc(displayDate(p.updated_at)) + '</dd></div>' +
        (p.target_project_ref ? '<div><dt>Destination project</dt><dd>' + esc(p.target_project_ref) + '</dd></div>' : '') + '</dl>' +
        (p.status !== "done" && !canResume ? '<p class="mig-muted">Use the tab where you started this migration to resume a saved transfer.</p>' : '') +
        '<div class="mig-actions"><a class="btn btn-ghost" href="/migration/project/">All migrations</a><span class="spacer"></span>' +
        (canResume ? '<a class="btn btn-primary" href="/migration/new/">Resume in this tab</a>' : '') + '</div></section>';
    }).catch(showError);
  }

  /* ---------- router ---------- */
  function render(err) {
    root.dataset.rendered = "";
    if (draft.step === 0) return renderConnect(err);
    if (draft.step === 1) {
      if (!draft.projectId && access && access.access === "none") return renderAccess(err);
      return renderTarget(err);
    }
    if (draft.step === 2) return renderReview(err);
    if (draft.step === 3) { if (!runState) { draft.step = 2; return renderReview(); } return renderRun(); }
    if (draft.step === 4) return renderDone();
    draft.step = 0; return renderConnect(err);
  }

  if (root.dataset.view === "wizard" && !draft.projectId && !draft.sourceProvider && !draft.helperUrl && draft.step === 0 && new URLSearchParams(location.search).get("source") === "supabase") {
    draft.sourceProvider = "supabase-src";
    save();
  }

  function launchAuthenticatedApp() {
    sessionStorage.removeItem(K.pending);
    if (root.dataset.view === "project") return initProject();
    var cs = new URLSearchParams(location.search).get("checkout");
    if (draft.checkpoint && draft.projectId) draft.step = 1;
    else if (draft.step === 3) draft.step = 2; // pre-checkpoint drafts restart on the same paid project
    if (cs && draft.step === 2 && !draft.targetUrl) draft.step = 1;
    var pendingPayment = cs === "success" && access.access === "none";
    render(pendingPayment ? "Waiting for Stripe to confirm your access. Check again in a moment." : cs === "cancelled" ? "Checkout cancelled. Your progress is saved." : null);
  }

  handleAuth().then(function () {
    if (!accessToken && refreshToken) return renew();
  }).then(function () {
    if (!accessToken) { renderSignIn(); return; }
    // This authenticated RPC binds all migration access to auth.uid(): the
    // same Supabase user ID used by Stripe for Max and one-time purchases.
    return api("migrationAccess").then(function (a) { access = a; launchAuthenticatedApp(); });
  }).catch(function (e) { renderSignIn(e && e.message ? e.message : "Could not verify your GitHub session. Please sign in again."); });
})();
