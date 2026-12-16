/* ============================================================================
   Nativize App Migration — connector wizard (Lovable Cloud → Supabase).

   Lovable Cloud cannot be connected directly, so the user deploys a tiny,
   temporary, read-only "migrate-helper" edge function we generate. Nativize's
   hosted migration-run function then reads from that helper and writes into
   the user's target Supabase project (schema + rows, auth users, storage).

   Foreground destination credentials live in tab memory and are used
   transiently by the server. Opt-in background runs keep encrypted credentials
   only while a job is active. Access requires Max or a migration credit.
   ============================================================================ */
(function (mount) {
  "use strict";
  window.NativizeMigration = { mount: mount };
  var standalone = document.getElementById("migrationApp");
  if (standalone) mount(standalone);
})(function mount(root, host) {
  "use strict";
  function byId(id) { return host ? root.querySelector("#" + id) : document.getElementById(id); }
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
  if (!host && accessToken) persistentSet(SESSION.access, accessToken);
  if (!host && refreshToken) persistentSet(SESSION.refresh, refreshToken);

  // The draft (including the temporary source helper) is scoped to this tab.
  var draft = load(K.draft, null) || { step: 0, accessKey: "", helperUrl: "", targetUrl: "", source: { tables: 0, users: 0, buckets: 0, objects: 0 }, targetEmpty: null, projectId: "" };
  // Destination credentials stay in memory and are re-entered after a reload.
  var creds = { targetConn: "", targetKey: "" };
  var completedMigration = null;
  var access = null;         // { access:'max'|'credit'|'none', credits_available }
  var runState = null;       // live run progress
  var checkoutPending = false;
  var singleOffer = null;
  var jobCapability = null;
  var preflight = null;
  var verification = null;
  var verificationBusy = false;
  var finalSyncBusy = false;
  var pauseAtCheckpoint = {};

  function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function load(key, fb) { try { return JSON.parse(sessionStorage.getItem(key)) || fb; } catch (_e) { return fb; } }
  function save() { if (host && !host.active()) return; try { sessionStorage.setItem(K.draft, JSON.stringify(draft)); } catch (_e) {} }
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
    if (host && !host.active()) return;
    if (host) host.status("");
    completedMigration = { projectId: draft.projectId, source: draft.source, sourceProvider: sourceProvider(), report: runState, verification: verification, schemaOnly: draft.schemaOnly, sourceRef: helperProjectRef(draft.helperUrl), targetRef: deriveTarget(creds.targetConn)?.ref };
    verification = null;
    preflight = null;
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
  async function api(method, args) {
    args = args || [];
    if (host) {
      var result = await host.request(method, args, host.active);
      if (!host.active()) throw new Error("Migration session ended.");
      return result;
    }
    try { return await Billing[method].apply(Billing, [accessToken].concat(args)); }
    catch (err) {
      if (!refreshToken || !err || (err.status !== 401 && err.status !== 403)) throw err;
      await renew();
      return Billing[method].apply(Billing, [accessToken].concat(args));
    }
  }
  function signIn(pending) {
    if (host) return host.signIn();
    if (pending) sessionStorage.setItem(K.pending, pending);
    if (location.origin === "https://nativize.dev") {
      save();
      location.assign("/app/?returnTo=" + encodeURIComponent(location.pathname + location.search));
      return Promise.resolve();
    }
    var returnUrl = new URL(location.href.split("#")[0]);
    if (root.dataset.view === "wizard") returnUrl.searchParams.delete("source");
    return Billing.createPkce().then(function (p) {
      sessionStorage.setItem(K.verifier, p.codeVerifier);
      location.href = Billing.authorizeUrl(returnUrl.toString(), { codeChallenge: p.codeChallenge, codeChallengeMethod: p.codeChallengeMethod });
    });
  }
  function clearAuthParams() { var u = new URL(location.href); var ch = !!u.hash; u.hash = ""; ["code", "access_token", "refresh_token", "provider_token", "expires_at", "expires_in", "token_type", "state", "error", "error_description"].forEach(function (k) { if (u.searchParams.has(k)) { u.searchParams.delete(k); ch = true; } }); if (ch) history.replaceState(null, "", u.pathname + (u.search || "")); }
  function handleAuth() { var t = Billing.parseAuthTokens(location.href); if (t.error) { clearAuthParams(); return Promise.reject(new Error(t.error)); } if (!t.code) return Promise.resolve(); var v = sessionStorage.getItem(K.verifier) || ""; if (!v) { clearAuthParams(); return Promise.reject(new Error("Sign-in check failed. Start again.")); } return Billing.exchangeCodeForSession(t.code, v).then(function (s) { sessionStorage.removeItem(K.verifier); if (!s.accessToken) throw new Error("Sign-in did not return a session."); saveTokens(s); clearAuthParams(); }); }
  function currentUrl(params) { var u = new URL(location.href); u.hash = ""; u.search = host ? "?migration=new" : ""; Object.keys(params || {}).forEach(function (k) { u.searchParams.set(k, params[k]); }); return u.toString(); }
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
    byId("migSignin").onclick = function () {
      var button = this;
      button.disabled = true;
      button.textContent = "Opening GitHub…";
      signIn("migration").catch(function () { renderSignIn("Could not open GitHub. Try signing in again."); });
    };
  }

  /* ---------- shared chrome ---------- */
  var STEPS = host ? ["Connect", "Supabase", "Review", "Migrate", "Done"] : ["Source", "Destination", "Review", "Transfer", "Results"];
  function head(sub) {
    if (host) return sub ? '<p class="migration-summary">' + esc(sub) + '</p>' : "";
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
    var source = byId("migrationSource");
    if (source) source.onchange = function () {
      draft.sourceProvider = this.value;
      draft.accessKey = ""; draft.helperUrl = ""; draft.source = null;
      draft.targetUrl = ""; draft.targetEmpty = null; creds = { targetConn: "", targetKey: "" };
      save(); render(); byId("migrationSource").focus();
    };
    var gen = byId("mhGen"); if (gen) gen.onclick = function () { draft.accessKey = Helper.randomKey(); save(); render(); toast("Your unique helper code is ready"); };
    var regen = byId("mhRegen"); if (regen) regen.onclick = function () { if (!confirm("Generate a new key? You'll need to paste and redeploy the helper code again.")) return; draft.accessKey = Helper.randomKey(); draft.source = { tables: 0, users: 0, buckets: 0, objects: 0 }; save(); render(); };
    var cp = root.querySelector("[data-copy-code]"); if (cp) cp.onclick = function () { navigator.clipboard.writeText(code).then(function () { toast("Helper code copied"); }).catch(function () { root.querySelector(".mig-reveal").open = true; toast("Copy the code from the preview"); }); };
    var urlEl = byId("mhUrl"); if (urlEl) urlEl.oninput = function () {
      draft.helperUrl = this.value.trim(); draft.source = null; draft.targetEmpty = null; save();
      byId("mhNext").hidden = true;
      byId("mhTest").hidden = false;
    };
    var testEl = byId("mhTest"); if (testEl) testEl.onclick = testSource;
    var nextEl = byId("mhNext"); if (nextEl) nextEl.onclick = function () { draft.step = 1; save(); render(); };
  }
  function step(n, title, body) { return '<div class="mig-step"><div class="n">' + n + '</div><div class="body"><h4>' + esc(title) + '</h4><div class="body-copy">' + body + "</div></div></div>"; }

  // Ping the helper directly from the browser (it is CORS-enabled + key-gated).
  function testSource() {
    if (!draft.accessKey) { renderConnect("Generate your helper code first (Step 2)."); return; }
    var btn = byId("mhTest");
    var url = (byId("mhUrl").value || "").trim();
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
  function needsStorageKey() { return !draft.schemaOnly && (draft.source && (draft.source.objects || draft.source.buckets)) > 0; }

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
      (!resume && !draft.projectId ? '<label class="mig-check"><input type="checkbox" id="migrationSandbox"' + (draft.schemaOnly ? ' checked' : '') + '><span><b>Rehearse in an empty sandbox</b><small>Copy schema and policies. Download synthetic test data when the rehearsal finishes. Production rows, auth and files stay behind.</small></span></label>' : '') + keyField +
      (resume ? '' : '<label class="mig-check"><input type="checkbox" id="tgBlank"' + (draft.targetEmpty !== null ? " checked" : "") + '><span>I confirm this is a <b>fresh / empty</b> Supabase project.</span></label>') +
      (draft.targetEmpty === false ? note("warn", "⚠ The target already has tables in <code class=\"inline\">public</code>. You can continue — existing rows aren’t overwritten (insert-if-absent).") : "") +
      safePanel() +
      (resume ? '<div class="mig-actions"><button class="btn btn-primary" id="tgTest">Reconnect</button></div></div>' : '<div class="mig-actions"><button class="btn btn-ghost" id="tgBack">← Back</button><span class="spacer"></span>' +
        '<button class="btn btn-glass" id="tgTest">Test connection</button>' +
        '<button class="btn btn-primary" id="tgNext" ' + (draft.targetEmpty === null ? "disabled" : "") + '>Continue</button></div></div>');
    root.innerHTML = head() + progress(1) + body;
    var sandbox = root.querySelector("#migrationSandbox");
    if (sandbox) sandbox.onchange = function () { draft.schemaOnly = this.checked; if (this.checked) creds.targetKey = ""; draft.targetEmpty = null; preflight = null; save(); renderTarget(); };
    var connEl = byId("tgConn");
    connEl.oninput = function () {
      creds.targetConn = this.value.trim();
      preflight = null;
      // Live-update the "project detected" hint without a full re-render.
      var d = deriveTarget(creds.targetConn); var hint = connEl.parentNode.querySelector(".mig-note");
      if (d) { if (!hint) { hint = document.createElement("div"); hint.className = "mig-note ok"; hint.style.margin = "8px 0 0"; connEl.parentNode.appendChild(hint); } hint.innerHTML = "✓ Project detected: <b>" + esc(d.ref) + "</b> — we\'ll fill in the rest."; }
      else if (hint) hint.remove();
    };
    var keyEl = byId("tgKey"); if (keyEl) keyEl.oninput = function () { creds.targetKey = this.value.trim(); };
    byId("tgTest").onclick = testTarget;
    if (!resume) {
      byId("tgBack").onclick = function () { draft.step = 0; save(); render(); };
      byId("tgNext").onclick = function () { if (draft.targetEmpty !== null) { draft.step = 2; save(); render(); } };
    }
  }
  function testTarget() {
    if (!accessToken) { signIn("target"); return; }
    var btn = byId("tgTest");
    var conn = (byId("tgConn").value || "").trim();
    var keyEl = byId("tgKey");
    if (!/^postgres(ql)?:\/\/.+@.+/.test(conn)) { renderTarget("Paste your Supabase Postgres connection string (from the Connect button in your dashboard)."); return; }
    var derived = deriveTarget(conn);
    if (!derived) { renderTarget("Couldn\'t read your project ref from that string. Copy the full connection string from Supabase → Connect."); return; }
    if (sameSourceProject(derived)) { renderTarget("Choose a different Supabase project. The source and destination must be separate."); return; }
    if (needsStorageKey() && !(keyEl && keyEl.value.trim())) { renderTarget("Add your secret key so we can copy your storage files, or it will be skipped."); return; }
    if (draft.checkpoint && derived.url !== draft.targetUrl) { renderTarget("Use the original destination Supabase project to resume."); return; }
    if (!draft.checkpoint && !byId("tgBlank").checked) { renderTarget("Please confirm the target project is fresh / empty."); return; }
    creds.targetConn = conn; if (keyEl) creds.targetKey = keyEl.value.trim(); draft.targetUrl = derived.url; save();
    btn.disabled = true; btn.textContent = "Testing…";
    api("runMigrationStep", [{ phase: "test", sourceProvider: sourceProvider(), schemaOnly: !!draft.schemaOnly, projectId: draft.projectId, helperUrl: draft.helperUrl, helperKey: draft.accessKey, targetConn: conn, targetUrl: derived.url }])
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
        if ((sourceProvider() === "supabase-src" || draft.schemaOnly) && !draft.projectId && !r.targetEmpty) {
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
    byId("accessBack").onclick = function () { draft.step = 0; save(); render(); };
    byId("reloadAccess").onclick = function () { this.disabled = true; loadAccess(); };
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
      note("ok", draft.schemaOnly ? "Sandbox rehearsal: copies schema and policies only. This uses your existing Max access or one migration credit." : "Copies your <b>database schema &amp; rows</b>, <b>auth users with password hashes</b>, <b>storage files &amp; buckets</b>, and row-level-security policies.") +
      '<div class="mig-feature"><h3>Preflight check</h3><p>Check extension availability, supported tables and known storage limits.</p>' +
      (!draft.schemaOnly && s.buckets ? '<div class="mig-field"><label for="rvStorageLimit">Destination global upload limit (MiB) <span class="hint">Optional</span></label><input type="number" min="1" max="500000" step="any" id="rvStorageLimit" value="' + esc(draft.storageLimitMiB || '') + '" placeholder="From Supabase Storage Settings"></div>' : '') +
      '<button type="button" class="btn btn-glass" id="rvPreflight">Run preflight</button><div id="preflightResult" role="status">' + preflightHtml() + '</div></div>' +
      (jobCapability && jobCapability.available && !draft.checkpoint && (!preflight || !preflight.unsafeRetry || draft.schemaOnly) ? '<label class="mig-check"><input type="checkbox" id="rvBackground"' + (draft.background ? ' checked' : '') + '><span><b>Run in the background</b><small>Close this tab after the job starts. Encrypted credentials are cleared when the job ends or expires after 24 hours.</small></span></label>' + (jobCapability.emailAvailable ? '<label class="mig-check"><input type="checkbox" id="rvNotify"' + (draft.notify ? ' checked' : '') + '><span>Email me when the job finishes or needs attention</span></label>' : '') : '') +
      (draft.projectId ? '' : '<div class="mig-field"><label for="migrationName">Migration name <span class="hint">Optional</span></label><input id="migrationName" maxlength="120" placeholder="' + sourceLabel() + ' to Supabase" value="' + esc(draft.name || '') + '"></div>') +
      '<div class="mig-review-action">' + gate + '</div>' +
      '<div class="mig-actions"><button class="btn btn-ghost" id="rvBack">← Back</button><span class="spacer"></span></div></div>';
    root.innerHTML = head() + progress(2) + body;
    var limit = root.querySelector("#rvStorageLimit");
    if (limit) limit.oninput = function () {
      draft.storageLimitMiB = this.validity.valid ? this.value : "";
      preflight = null; save();
      byId("preflightResult").textContent = "Run preflight again to check this limit.";
      var start = root.querySelector("#rvStart"); if (start) start.disabled = false;
    };
    var background = root.querySelector("#rvBackground");
    if (background) background.onchange = function () { draft.background = this.checked; save(); };
    var notify = root.querySelector("#rvNotify");
    if (notify) notify.onchange = function () { draft.notify = this.checked; save(); };
    var preflightButton = root.querySelector("#rvPreflight");
    if (preflightButton) preflightButton.onclick = function () {
      if (!deriveTarget(creds.targetConn)) { draft.step = 1; return renderTarget("Reconnect your destination to run preflight."); }
      this.disabled = true;
      var panel = byId("preflightResult");
      panel.textContent = "Checking the source and destination…";
      var start = root.querySelector("#rvStart"); if (start) start.disabled = true;
      api("runMigrationStep", [step4Payload({ phase: "preflight" })]).then(function (result) { preflight = result; if (result.unsafeRetry && !draft.schemaOnly) draft.background = false; renderReview(); })
        .catch(function (e) { renderReview("Preflight could not finish: " + e.message); });
    };
    if (preflight && preflight.blocked && root.querySelector("#rvStart")) root.querySelector("#rvStart").disabled = true;
    byId("rvBack").onclick = function () { draft.step = 1; save(); render(); };
    var si = byId("rvSignin"); if (si) si.onclick = function () { signIn("review"); };
    var st = byId("rvStart"); if (st) st.onclick = startMigration;
    var name = byId("migrationName"); if (name) name.oninput = function () { draft.name = this.value; save(); };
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
  function preflightHtml() {
    if (!preflight) return "";
    return '<p>' + (preflight.issues.length ? (preflight.blocked ? "Resolve blockers before continuing." : "Review these notes before continuing.") : "Preflight found no issues in the checks it ran.") + '</p>' +
      (preflight.issues.length ? '<ul>' + preflight.issues.map(function (issue) { return '<li>' + (issue.level === "block" ? 'Blocker: ' : '') + esc(issue.text) + '</li>'; }).join("") + '</ul>' : '');
  }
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
  function showBackgroundJob(id) {
    if (host) return host.background(id);
    location.assign("/migration/project/?id=" + encodeURIComponent(id));
  }
  function startMigration() {
    if (preflight && preflight.blocked) return renderReview("Resolve the preflight blockers before starting.");
    var destination = deriveTarget(creds.targetConn);
    if (!destination || (needsStorageKey() && !creds.targetKey)) { draft.step = 1; save(); renderTarget("Re-enter your target connection string" + (needsStorageKey() ? " and secret key" : "") + " to start (not saved, for security)."); return; }
    if (sameSourceProject(destination)) return renderReview("Choose a different Supabase project. The source and destination must be separate.");
    if ((sourceProvider() === "supabase-src" || draft.schemaOnly) && !draft.projectId && (draft.targetEmpty !== true || draft.targetUrl !== destination.url)) {
      draft.step = 1; renderTarget("Test your fresh destination before starting."); return;
    }
    var btn = byId("rvStart"); if (btn) { btn.disabled = true; btn.textContent = "Preparing…"; }
    (draft.projectId ? Promise.resolve({ id: draft.projectId }) : api("createMigrationProject", [{ name: (draft.name || "").trim() || sourceLabel() + " to Supabase", source: sourceProvider(), target: "supabase", targetProjectRef: destination.ref }]))
      .then(function (created) {
        var id = Array.isArray(created) ? (created[0] && created[0].id) : created.id;
        if (!id) throw new Error("Could not create the migration project.");
        draft.projectId = id; draft.step = 3; draft.targetUrl = destination.url;
        if (draft.background && jobCapability && jobCapability.available) {
          save();
          return api("runMigrationStep", [step4Payload({ phase: "background_start", notify: !!draft.notify && jobCapability.emailAvailable })]).then(function () {
            creds = { targetConn: "", targetKey: "" }; sessionStorage.removeItem(K.draft);
            showBackgroundJob(id);
          }).catch(function (error) {
            if (error.status === 409) { sessionStorage.removeItem(K.draft); showBackgroundJob(id); return; }
            draft.step = 2; draft.background = false; save(); throw error;
          });
        }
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
    return Object.assign({ projectId: draft.projectId, helperUrl: draft.helperUrl, helperKey: draft.accessKey, targetConn: creds.targetConn, targetKey: creds.targetKey, targetUrl: draft.targetUrl, schemaOnly: !!draft.schemaOnly, storageLimitMiB: draft.storageLimitMiB }, extra || {});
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

    doSchema().then(function () {
      if (!draft.schemaOnly) return doData().then(doAuth).then(doStorage);
      for (var i = 1; i <= 3; i++) if (!done(i)) setPhase(i, "done", "Excluded from schema-only rehearsal");
    }).then(doFinalize)
      .then(function () {
        checkPause();
        runState.running = false;
        runState.pct = 100; renderRun();
      })
      .then(function () {
        if (runState.failedFiles.length) return renderStorageReview();
        if (root.dataset.inspection !== "on") return finishMigration();
        return renderVerifyGate();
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
    if (host) host.status(runState.error || runState.paused ? "Paused" : runState.pct >= 100 ? "Review" : runState.pct + "%");
    if (root.dataset.rendered !== "run") { root.innerHTML = head("Sit back — this runs automatically and resumes safely if a step retries.") + progress(3) + '<div class="mig-sheet" id="runPanel"></div>'; root.dataset.rendered = "run"; }
    var active = -1; runState.phases.forEach(function (p, i) { if (p.status === "active" || p.status === "err") active = i; });
    runState.phase = active < 0 ? runState.phases.length : active;
    var panel = byId("runPanel");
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
    var rr = byId("runRetry"); if (rr) rr.onclick = runEngine;
    var pause = byId("runPause");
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
    var search = byId("fileSearch");
    var fileLimit = 50;
    function showFiles() {
      var query = String(search.value || "").trim().toLowerCase();
      var matches = runState.failedFiles.filter(function (file) { return (file.bucket_id + "/" + file.name).toLowerCase().includes(query); });
      var visible = matches.slice(0, fileLimit);
      var container = byId("fileResults");
      container.innerHTML = visible.map(function (file, i) {
        return '<div class="mig-list-row"><div><strong>' + esc(file.bucket_id + "/" + file.name) + '</strong><p>' + esc(file.reason) +
          '</p></div><button class="btn btn-glass" data-file-action data-file-index="' + i + '" aria-label="Retry ' + esc(file.name) + '">Retry file</button></div>';
      }).join("") || '<p class="mig-empty">No matching files.</p>';
      byId("fileCount").textContent = num(visible.length) + " of " + num(matches.length) + " matching files";
      var more = byId("moreFailedFiles");
      more.hidden = visible.length >= matches.length;
      more.onclick = function () { fileLimit += 50; showFiles(); };
      container.querySelectorAll("[data-file-index]").forEach(function (button) {
        button.onclick = function () { beginFileRetry([visible[Number(button.dataset.fileIndex)]], button); };
      });
    }
    search.oninput = function () { fileLimit = 50; showFiles(); };
    showFiles();
    byId("downloadMigrationReport").onclick = function () { downloadReport(runState); };
    byId("finishWithMissingFiles").onclick = function () {
      if (confirm("Continue without these files? You can still copy them manually.")) { if (root.dataset.inspection === "on") renderVerifyGate(); else finishMigration(); }
    };
    byId("retryMissingFiles").onclick = function () { beginFileRetry(runState.failedFiles.slice(), this); };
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
    else if (root.dataset.inspection === "on") return renderVerifyGate();
    else return finishMigration();
  }

  function verificationHtml(report) {
    if (!report) return "";
    return note(report.issues || report.incomplete ? "warn" : "ok", report.issues || report.incomplete ? num(report.issues) + " differences or items to review" + (report.incomplete ? " · some checks could not finish" : "") : "Counts and storage metadata matched in the checks performed.") +
      (report.rows.length ? '<details class="mig-warns" open><summary>Verification details</summary><ul>' + report.rows.map(function (row) {
        return '<li><b>' + esc(row.name) + '</b> · ' + esc(row.issues.join("; ")) + (row.source != null ? ' (source ' + esc(row.source) + ', destination ' + esc(row.target == null ? 'missing' : row.target) + ')' : '') + '</li>';
      }).join("") + '</ul></details>' : '') +
      (report.issues > report.rows.length ? '<p class="mig-muted">The report lists the first ' + num(report.rows.length) + ' differences.</p>' : '');
  }

  async function verifyProjects(payload, status) {
    var report = { rows: [], issues: 0, incomplete: false };
    function keep(page) {
      report.issues += page.issueCount || 0;
      report.incomplete = report.incomplete || !!page.incomplete;
      report.rows = report.rows.concat((page.rows || []).filter(function (row) { return row.issues.length; })).slice(0, 200);
    }
    async function check(cursor) { return api("runMigrationStep", [Object.assign({}, payload, { phase: "verify", cursor: cursor })]); }
    status.textContent = "Reading project inventories…";
    var inventory = await check({ section: "inventory" });
    keep(inventory);
    for (var table of inventory.tables) {
      status.textContent = "Checking table " + table.name + "…";
      try { keep(await check({ section: "table", name: table.name, table: table })); }
      catch (_e) { keep({ issueCount: 1, incomplete: true, rows: [{ name: table.name, issues: ["Table could not be checked"] }] }); }
    }
    for (var bucket of inventory.buckets) {
      status.textContent = "Checking bucket " + bucket.id + "…";
      var after = "";
      try {
        do {
          var page = await check({ section: "bucket", name: bucket.id, bucket: bucket, after: after });
          keep(page); after = page.after;
          if (!page.done && !after) throw new Error("Manifest cursor unavailable");
        } while (after);
      } catch (_e) { keep({ issueCount: 1, incomplete: true, rows: [{ name: bucket.id, issues: ["Bucket could not be fully checked"] }] }); }
    }
    return report;
  }

  function renderVerifyGate(message) {
    root.innerHTML = head() + progress(4) + '<div class="mig-sheet"><h2>' + (draft.schemaOnly ? 'Check your sandbox' : 'Verify before switching') + '</h2>' +
      '<p class="lead">Read both projects independently before clearing temporary access.</p>' +
      (message ? note("warn", esc(message)) : '') + verificationHtml(verification) +
      '<p class="mig-muted">' + (draft.schemaOnly ? 'Verification checks table presence and policy settings in the sandbox.' : 'Verification checks counts, file names and sizes, and policy counts. Test real sign-in, private file access and app flows separately.') + '</p>' +
      '<div class="mig-actions"><button type="button" class="btn btn-glass" id="verifyTransfer">Run verification</button>' +
      (draft.schemaOnly ? '<button type="button" class="btn btn-glass" id="sandboxFixtures">Download synthetic data</button>' : '') +
      (!draft.schemaOnly && draft.targetEmpty === true ? '<button type="button" class="btn btn-glass" id="finalSync">Run final sync</button>' : '') +
      '<span class="spacer"></span><button type="button" class="btn btn-primary" id="verifyFinish">' + (verification ? 'Finish and clear access' : 'Finish without verification') + '</button></div>' +
      '<p id="verifyStatus" role="status" class="mig-muted"></p></div>';
    var finish = byId("verifyFinish"), verifyButton = byId("verifyTransfer"), syncButton = root.querySelector("#finalSync"), fixtures = root.querySelector("#sandboxFixtures");
    function lock(locked) { finish.disabled = verifyButton.disabled = locked; if (syncButton) syncButton.disabled = locked; if (fixtures) fixtures.disabled = locked; }
    finish.onclick = function () { lock(true); finishMigration(); };
    if (fixtures) fixtures.onclick = async function () {
      lock(true);
      var status = byId("verifyStatus"); status.textContent = "Inspecting the sandbox schema…";
      try {
        var result = await api("runMigrationStep", [step4Payload({ phase: "sandbox_fixtures", fixtureCount: 5 })]);
        if (!result.seeded || typeof result.sql !== "string") { status.textContent = "No compatible tables for starter fixtures. Add synthetic rows manually to your sandbox."; return; }
        downloadText("nativize-sandbox-fixtures.sql", result.sql);
        status.textContent = "Synthetic SQL downloaded for " + result.seeded + " tables. Review and run it in the sandbox only." + (result.skipped.length ? " Skipped tables with custom types or constraints: " + result.skipped.slice(0, 10).join(", ") + "." : "") + (result.limited ? " Generation is limited to the first 100 tables." : "");
      } catch (e) { status.textContent = "Could not generate synthetic data: " + e.message; }
      finally { lock(false); }
    };
    verifyButton.onclick = async function () {
      if (verificationBusy || finalSyncBusy) return;
      verificationBusy = true; lock(true); verification = null;
      var status = byId("verifyStatus");
      try {
        verification = await verifyProjects(step4Payload(), status); renderVerifyGate();
      } catch (e) { renderVerifyGate("Verification could not finish: " + e.message); }
      finally { verificationBusy = false; }
    };
    if (syncButton) syncButton.onclick = async function () {
      if (finalSyncBusy || verificationBusy || !confirm("Pause writes in your source app and keep writes off on the destination. Final sync re-copies supported rows and files and adds new accounts. It skips deletions, changes to existing accounts, and unsupported tables. Have you stopped writes?")) return;
      finalSyncBusy = true; lock(true); verification = null;
      var status = byId("verifyStatus");
      var checkpoint = runState.finalSync || { phase: 0, cursor: {}, tables: runState.tableNames };
      try {
        var phases = ["sync_plan", "auth", "sync_data", "storage"];
        while (checkpoint.phase < phases.length) {
          var phase = phases[checkpoint.phase];
          if (phase === "storage" && !needsStorageKey()) break;
          status.textContent = "Final sync: " + (phase === "sync_plan" ? "checking dependencies" : phase === "sync_data" ? "updating tables" : phase === "auth" ? "adding accounts" : "copying files") + "…";
          var result = await api("runMigrationStep", [step4Payload({ phase: phase, cursor: checkpoint.cursor, tables: checkpoint.tables, reportStorage: true })]);
          addWarns(result.warnings);
          (result.failedFiles || []).forEach(function (file) { addWarns([file.bucket_id + "/" + file.name + ": final sync did not copy this file."]); });
          var tables = phase === "sync_plan" ? result.tables : checkpoint.tables;
          checkpoint = result.done ? { phase: checkpoint.phase + 1, cursor: {}, tables: tables } : { phase: checkpoint.phase, cursor: result.cursor, tables: tables };
          runState.finalSync = checkpoint;
        }
        runState.finalSync = null;
        renderVerifyGate("Final sync completed for supported records. Run verification again before switching.");
      } catch (e) { renderVerifyGate("Final sync paused: " + e.message); }
      finally { finalSyncBusy = false; }
    };
  }

  function finishMigration() {
    if (runState.finishing || runState.retryingFiles) return;
    runState.finishing = true;
    root.querySelectorAll("[data-file-action]").forEach(function (control) { control.disabled = true; });
    var finishButton = byId("finishWithMissingFiles");
    var retryButton = byId("retryMissingFiles");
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
    var proof = verification || completedMigration && completedMigration.verification;
    var lines = ["Nativize migration report", "Schema tables: " + num(report.tableNames.length),
      "Rows processed: " + num(report.totals.data), "Accounts processed: " + num(report.totals.auth),
      "Files copied: " + num(report.totals.storage) + " of " + num(report.storageExpected), "", "Storage files still missing:"];
    report.failedFiles.forEach(function (file) { lines.push(file.bucket_id + "/" + file.name + " — " + file.reason); });
    lines.push("", "Other notes:", ...report.warnings, "", "Before switching: test logins, database access and storage, reconfigure auth providers, and redeploy edge functions.");
    if (proof) lines.push("", "Verification issues: " + proof.issues + (proof.incomplete ? " (incomplete)" : ""), ...proof.rows.map(function (row) { return row.name + " — " + row.issues.join("; "); }));
    downloadText("nativize-migration-report.txt", lines.join("\n"));
  }

  function downloadText(name, contents) {
    var url = URL.createObjectURL(new Blob([contents], { type: "text/plain" }));
    var link = document.createElement("a");
    link.href = url;
    link.download = name;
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
      '<h2>' + (doneData.schemaOnly ? 'Sandbox rehearsal complete' : needsReview ? 'Migration finished with items to review' : 'Migration complete') + '</h2>' +
      '<p class="lead">Check your transfer results and test the new project before you switch.</p>' +
      (report ? reportSummary(report) + reportNotes(report) + verificationHtml(doneData.verification) + '<button class="btn btn-glass" id="downloadMigrationReport">Download report</button>' : '') +
      note("ok", "Temporary helper details and target credentials have been cleared from this browser.") +
      '<h3 class="mig-subheading">Clean up temporary access</h3>' +
        cleanup.map(function (c, i) { return checkItem("cln" + i, c[0], c[1]); }).join("") +
      '<h3 class="mig-subheading">Finish the switch</h3>' +
        next.map(function (c, i) { return checkItem("nxt" + i, c[0], c[1]); }).join("") +
      '<div class="mig-actions"><a class="btn btn-ghost" href="/migration/project/">Migration history</a><a class="btn btn-glass" href="/migration/tools/?source=' + encodeURIComponent(doneData.sourceRef || '') + '&amp;target=' + encodeURIComponent(doneData.targetRef || '') + '">Switch-over tools</a><span class="spacer"></span><a class="btn btn-primary" href="/app/">Build a native app</a></div></div>';
    root.innerHTML = head() + progress(4) + body;
    if (host) {
      var restart = document.createElement("button");
      restart.type = "button";
      restart.className = "btn btn-glass";
      restart.textContent = "New migration";
      restart.onclick = host.startNew;
      root.querySelector(".mig-actions").prepend(restart);
    }
    var download = byId("downloadMigrationReport");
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
      '<div id="projectResults" class="mig-list"></div><p id="projectCount" class="mig-muted" role="status"></p><a class="btn btn-glass" href="/migration/tools/">Migration tools</a></section>';
    var search = byId("projectSearch");
    var filter = byId("projectFilter");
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
      byId("projectResults").innerHTML = items.join("") || '<p class="mig-empty">' + (list.length ? 'No migrations match these filters.' : 'No migrations yet. Completed and in-progress transfers will show here.') + '</p>';
      byId("projectCount").textContent = list.length >= 50 ? num(matching.length) + " of your latest 50 migrations" : num(matching.length) + " migrations";
    }
    search.oninput = filter.onchange = showProjects;
    showProjects();
  }
  function initProject() {
    var oldPath = location.pathname.match(/^\/migration\/([0-9a-f-]{36})/i);
    var id = host ? host.projectId : oldPath ? oldPath[1] : new URLSearchParams(location.search).get("id");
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
        '<div id="backgroundProgress" aria-live="polite"></div>' + (p.target_project_ref && (p.status === "done" || p.status === "test") ? historyVerification() : '') +
        '<div class="mig-actions"><a class="btn btn-ghost" href="/migration/project/">All migrations</a><a class="btn btn-glass" href="/migration/tools/?target=' + encodeURIComponent(p.target_project_ref || '') + '">Migration tools</a><span class="spacer"></span>' +
        (canResume ? '<a class="btn btn-primary" href="/migration/new/">Resume in this tab</a>' : '') + '</div></section>';
      var form = root.querySelector("#historyVerify");
      if (form) form.onsubmit = async function (event) {
        event.preventDefault();
        var status = byId("historyVerifyStatus"), results = byId("historyVerifyResult");
        var fields = this.elements, button = this.querySelector("button"), dest = deriveTarget(fields.destination.value);
        if (!helperProjectRef(fields.helper.value) || !dest || dest.ref !== p.target_project_ref) { status.textContent = "Use your source helper URL and the original destination connection."; return; }
        button.disabled = true; results.replaceChildren();
        try {
          var report = await verifyProjects({ projectId: p.id, targetUrl: dest.url, targetConn: fields.destination.value.trim(), helperKey: fields.key.value.trim(), helperUrl: fields.helper.value.trim(), schemaOnly: fields.schemaOnly.checked }, status);
          results.innerHTML = verificationHtml(report); status.textContent = "Verification finished. This check did not modify either project.";
        } catch (e) { status.textContent = "Verification could not finish: " + e.message; }
        finally { fields.destination.value = fields.key.value = ""; button.disabled = false; }
      };
      if (root.dataset.inspection === "on") pollJob(p.id);
    }).catch(showError);
  }

  function historyVerification() {
    return '<details class="mig-feature"><summary>Verify source and destination</summary><p>Reconnect for a read-only check using the latest source helper. Credentials are cleared from this form after the check.</p>' +
      '<form id="historyVerify" method="post" autocomplete="off"><div class="mig-field"><label for="historyHelper">Source helper URL</label><input name="helper" id="historyHelper" type="url" required></div>' +
      '<div class="mig-field"><label for="historyKey">Source helper key</label><input name="key" id="historyKey" type="password" required></div>' +
      '<div class="mig-field"><label for="historyDestination">Destination database connection</label><input name="destination" id="historyDestination" type="password" required></div>' +
      '<label class="mig-check"><input name="schemaOnly" type="checkbox"><span>Check schema only</span></label><button class="btn btn-glass" type="submit">Run verification</button></form>' +
      '<p id="historyVerifyStatus" role="status"></p><div id="historyVerifyResult"></div></details>';
  }

  function pollJob(projectId, cancel) {
    var container = byId("backgroundProgress");
    if (!container) return;
    api("runMigrationStep", [{ phase: cancel ? "background_cancel" : "background_status", projectId: projectId }]).then(function (result) {
      var job = result.job;
      if (host) host.jobStatus(projectId, job && job.status);
      if (!job) return;
      var active = job.status === "queued" || job.status === "running";
      var labels = { queued: "Queued", running: "Running", done: "Copy finished", review: "Copy finished with notes", failed: "Stopped after retries", expired: "Expired", cancelled: "Cancelled" };
      var totals = job.summary && job.summary.totals || {};
      container.innerHTML = '<div class="mig-feature"><h3>Background migration</h3><p><b>' + esc(job.cancel_requested && active ? "Cancelling after the current batch" : labels[job.status] || job.status) + '</b>' + (active && !job.cancel_requested ? ' · ' + esc(job.summary.phase || "preparing") : '') + '</p>' +
        '<p>' + num(totals.tables) + ' tables · ' + num(totals.rows) + ' rows processed · ' + num(totals.users) + ' accounts processed · ' + num(totals.files) + ' files uploaded</p>' +
        (totals.missed || totals.notes ? '<p>' + num(totals.missed) + ' unreadable files · ' + num(totals.notes) + ' other notes. Check the destination before switching.</p>' : '') +
        (active ? '<p>You can close this tab. The job will keep running.</p>' : '<p>Background access credentials were cleared. Test your app before switching.</p>') +
        (active && !job.cancel_requested ? '<button class="btn btn-glass" data-job-cancel type="button">Cancel background run</button>' : '') +
        (job.status === "done" || job.status === "review" ? '<button class="btn btn-glass" data-job-done type="button">Mark reviewed</button>' : '') + '<p data-job-message></p></div>';
      var btn = container.querySelector("[data-job-cancel]");
      var done = container.querySelector("[data-job-done]");
      var message = container.querySelector("[data-job-message]");
      if (btn) btn.onclick = function () { this.disabled = true; pollJob(projectId, true); };
      if (done) done.onclick = function () {
        this.disabled = true;
        api("updateMigrationStatus", [projectId, "done"]).then(function () {
          if (host) host.jobStatus(projectId, null);
          done.hidden = true;
          message.textContent = "Marked reviewed.";
        }).catch(function () { message.textContent = "Could not update project status."; done.disabled = false; });
      };
      if (active) setTimeout(function () { if (container.isConnected) pollJob(projectId); }, 4000);
    }).catch(function () { container.textContent = "Could not refresh background progress. Reload this page to try again."; });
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

  if (root.dataset.view === "wizard" && !draft.projectId && !draft.sourceProvider && !draft.helperUrl && draft.step === 0 && (host ? host.source : new URLSearchParams(location.search).get("source")) === "supabase") {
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
    var message = pendingPayment ? "Waiting for Stripe to confirm your access. Check again in a moment." : cs === "cancelled" ? "Checkout cancelled. Your progress is saved." : null;
    if (root.dataset.inspection === "on" && (access.access !== "none" || draft.projectId)) {
      return api("runMigrationStep", [{ phase: "background_available" }]).then(function (capability) { jobCapability = capability; }).catch(function () {}).then(function () { render(message); });
    }
    render(message);
  }

  (host ? Promise.resolve() : handleAuth()).then(function () {
    if (host) { accessToken = host.token(); return; }
    if (!accessToken && refreshToken) return renew();
  }).then(function () {
    if (!accessToken) { renderSignIn(); return; }
    // This authenticated RPC binds all migration access to auth.uid(): the
    // same Supabase user ID used by Stripe for Max and one-time purchases.
    return api("migrationAccess").then(function (a) { access = a; launchAuthenticatedApp(); });
  }).catch(function (e) { renderSignIn(e && e.message ? e.message : "Could not verify your GitHub session. Please sign in again."); });
});
