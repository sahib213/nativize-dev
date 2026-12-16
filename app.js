/* ============================================================
   Nativize Studio (web) - same engine as the extension, in the browser.
   Auth = Supabase GitHub OAuth; the Supabase session persists on this device,
   while the GitHub provider token stays in sessionStorage.
   Billing = Supabase RPCs + Stripe Checkout edge function.
   ============================================================ */
(function () {
  "use strict";

  var Kit = window.NativizeKit;
  var Zip = window.NativizeZip;
  var GitHub = window.NativizeGitHub;
  var Panel = window.NativizePanel;
  var Plans = window.NativizePlans;
  var Billing = window.NativizeBilling;
  var Release = window.NativizeRelease;

  var $ = function (id) { return document.getElementById(id); };

  /* ---------- Storage ---------- */
  var K = {
    cfg: "nz_web_config",
    token: "nz_web_token",
    billing: "nz_web_billing",
    supabaseAccess: "nz_web_supabase_access",
    supabaseRefresh: "nz_web_supabase_refresh",
    pendingPlan: "nz_web_pending_plan",
    pkceVerifier: "nz_web_pkce_verifier",
    authReturn: "nz_web_auth_return",
    loginAttempts: "nz_web_login_attempts",
    repos: "nz_web_repos",
    projects: "nz_web_projects"
  };
  function load(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; } }
  function store(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {} }
  function loadSession(key, fallback) { try { return JSON.parse(sessionStorage.getItem(key)) || fallback; } catch (e) { return fallback; } }
  function storeSession(key, val) { try { if (val == null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, JSON.stringify(val)); } catch (e) {} }
  function loadText(key) { try { return sessionStorage.getItem(key) || ""; } catch (e) { return ""; } }
  function storeText(key, val) { try { if (val) sessionStorage.setItem(key, val); else sessionStorage.removeItem(key); } catch (e) {} }
  function loadPersistentText(key) { try { return localStorage.getItem(key) || sessionStorage.getItem(key) || ""; } catch (e) { return ""; } }
  function storePersistentText(key, val) { try { if (val) localStorage.setItem(key, val); else localStorage.removeItem(key); sessionStorage.removeItem(key); } catch (e) {} }
  function throttleLocal(key, maxHits, windowMs, message) {
    var now = Date.now();
    var attempts = load(key, []);
    attempts = Array.isArray(attempts) ? attempts.filter(function (t) { return now - Number(t) < windowMs; }) : [];
    if (attempts.length >= maxHits) throw new Error(message);
    attempts.push(now);
    store(key, attempts);
  }

  var savedToken = loadText(K.token);
  var supabaseAccess = loadPersistentText(K.supabaseAccess);
  var suffix = NativizeSetup.accountSuffix(supabaseAccess);
  // Retain pre-setup drafts for the first signed-in account on this browser.
  if (suffix && !load("nz_web_draft_owner", "") && (load(K.cfg, {}).githubRepo || Object.keys(load(K.projects, {})).length)) {
    store("nz_web_draft_owner", suffix);
  }
  var draftSuffix = NativizeSetup.draftSuffix(supabaseAccess, load("nz_web_draft_owner", ""));
  K.cfg += draftSuffix;
  K.projects += draftSuffix;
  var savedCfg = load(K.cfg, {});
  var projects = load(K.projects, {});
  function setupKey() { return "nz_web_setup" + (NativizeSetup.accountSuffix(supabaseAccess) || (supabaseAccess ? ":session" : ":guest")); }
  var entryQuery = new URLSearchParams(location.search);
  var bypassSetup = ["migration","plan","checkout","code","error","returnTo"].some(function (k) { return entryQuery.has(k); }) ||
    !!loadText(K.pendingPlan) || /access_token=|error_description=/.test(location.hash);
  var supabaseRefresh = loadPersistentText(K.supabaseRefresh);
  if (supabaseAccess) storePersistentText(K.supabaseAccess, supabaseAccess);
  if (supabaseRefresh) storePersistentText(K.supabaseRefresh, supabaseRefresh);
  var billingStatus = Billing.normalize(loadSession(K.billing, null));
  var nativizedRepos = load(K.repos, []);
  var workbench, studio, panel;

  function setStatus(message, cls) {
    var status = $("licStatus");
    if (!status) return;
    status.textContent = message || "";
    status.className = "lic-status" + (cls ? " " + cls : "");
  }

  function clearAuthCallback() {
    var url = new URL(window.location.href);
    var changed = !!url.hash;
    url.hash = "";
    ["code", "access_token", "refresh_token", "provider_token", "expires_at", "expires_in", "token_type", "state", "error", "error_description"].forEach(function (key) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        changed = true;
      }
    });
    if (changed) history.replaceState(null, "", url.pathname + (url.search ? url.search : ""));
  }

  function handleAuthRedirect() {
    var tokens = Billing.parseAuthTokens(window.location.href);
    if (tokens.error) {
      storeText(K.pkceVerifier, "");
      storeText(K.authReturn, "");
      setStatus("Sign-in failed: " + tokens.error, "err");
      clearAuthCallback();
      return;
    }
    if (tokens.accessToken || tokens.refreshToken || tokens.githubToken) {
      storeText(K.pkceVerifier, "");
      storeText(K.authReturn, "");
      setStatus("Sign-in failed a security check. Please start again.", "err");
      clearAuthCallback();
      return;
    }
    if (!tokens.code) return;

    var verifier = loadText(K.pkceVerifier);
    if (!verifier) {
      storeText(K.authReturn, "");
      setStatus("Sign-in failed a security check. Please start again.", "err");
      clearAuthCallback();
      return;
    }
    setStatus("Finishing GitHub sign-in...", "");
    Billing.exchangeCodeForSession(tokens.code, verifier)
      .then(function (session) {
        if (!session.accessToken) throw new Error("Supabase did not return a session.");
        if (!session.githubToken) throw new Error("GitHub did not return a repo token. Check the Supabase GitHub provider scopes.");
        storeText(K.pkceVerifier, "");
        supabaseAccess = session.accessToken;
        if (loadText("nz_web_skip_after_login") && !load(setupKey(), null)) store(setupKey(), {done:true});
        storeText("nz_web_skip_after_login", "");
        supabaseRefresh = session.refreshToken || supabaseRefresh;
        storePersistentText(K.supabaseAccess, supabaseAccess);
        storePersistentText(K.supabaseRefresh, supabaseRefresh || "");
        if (session.githubToken) {
          savedToken = session.githubToken;
          storeText(K.token, savedToken);
        }
        var next = window.NativizeWorkbench.migrationReturn(loadText(K.authReturn), location.origin);
        storeText(K.authReturn, "");
        clearAuthCallback();
        if (next) window.location.replace(next); else window.location.reload();
      })
      .catch(function (err) {
        storeText(K.pkceVerifier, "");
        storeText(K.authReturn, "");
        setStatus("Sign-in failed: " + (err && err.message || err), "err");
        clearAuthCallback();
      });
  }
  handleAuthRedirect();

  function currentPlanId() { return Billing.planOf(billingStatus); }
  function appsUsed() { return Number.isFinite(Number(billingStatus.appsUsed)) ? Number(billingStatus.appsUsed) : nativizedRepos.length; }

  function setBillingStatus(next) {
    var before = currentPlanId();
    billingStatus = Billing.normalize(next);
    storeSession(K.billing, billingStatus);
    renderPlan();
    if (panel && typeof panel.setPlan === "function") panel.setPlan(currentPlanId());
    // Free clears paid choices in the panel, so a paid plan reloads the saved ones.
    if (before !== currentPlanId() && currentPlanId() !== "free" && studio) mountPanel(currentNative);
    if (studio) studio.render();
    return billingStatus;
  }

  function storeSupabaseTokens(tokens) {
    supabaseAccess = tokens.accessToken || "";
    supabaseRefresh = tokens.refreshToken || supabaseRefresh || "";
    storePersistentText(K.supabaseAccess, supabaseAccess);
    storePersistentText(K.supabaseRefresh, supabaseRefresh);
  }

  function shouldRefresh(err) {
    return supabaseRefresh && err && (err.status === 401 || err.status === 403);
  }

  var renewing;
  function renewSession() {
    if (renewing) return renewing;
    var previous = supabaseRefresh;
    renewing = Billing.refreshSession(previous).then(function (tokens) {
      if (!previous || previous !== supabaseRefresh || previous !== loadPersistentText(K.supabaseRefresh)) throw signedInError("continue");
      storeSupabaseTokens(tokens);
      return tokens;
    }).finally(function () { renewing = null; });
    return renewing;
  }

  function billingStatusRequest() {
    return Billing.status(supabaseAccess).catch(function (err) {
      if (!shouldRefresh(err)) throw err;
      return renewSession().then(function () { return Billing.status(supabaseAccess); });
    });
  }

  function activateRequest(repo) {
    return Billing.activate(supabaseAccess, repo).catch(function (err) {
      if (!shouldRefresh(err)) throw err;
      return renewSession().then(function () { return Billing.activate(supabaseAccess, repo); });
    });
  }

  function checkoutRequest(planId, opts) {
    return Billing.checkout(supabaseAccess, planId, opts).catch(function (err) {
      if (!shouldRefresh(err)) throw err;
      return renewSession().then(function () { return Billing.checkout(supabaseAccess, planId, opts); });
    });
  }

  /* ---------- Plan bar ---------- */
  function renderPlan() {
    var planId = currentPlanId();
    var plan = Plans.planById(planId);
    $("planBadge").textContent = plan.name;
    $("planName").textContent = plan.name + (supabaseAccess ? "" : " (not signed in)");
    var used = appsUsed();
    var limit = billingStatus.appsLimit || plan.apps;
    var locked = Plans.lockedFeatures(planId);
    var caps = [];
    var names = { ios: "iOS", android: "Android", mac: "Mac", windows: "Windows" };
    caps.push(used + " of " + limit + (limit === 1 ? " app" : " apps") + " used");
    caps.push("Builds for " + plan.platforms.map(function (p) { return names[p] || p; }).join(", "));
    var paid = [["push", "push notifications"], ["permissions", "permissions"], ["social", "native sign-in"], ["storeUpload", "store uploads"]]
      .filter(function (pair) { return locked.indexOf(pair[0]) > -1; }).map(function (pair) { return pair[1]; });
    if (paid.length) caps.push("Paid plans add " + paid.join(", "));
    if (plan.watermark) caps.push("Builds carry a Nativize watermark");
    $("planCaps").innerHTML = caps.map(function (c) { return "<span>" + c + "</span>"; }).join("");
    $("accountBtn").hidden = !supabaseAccess;
    $("checkoutBtn").textContent = planId === "free" ? "Choose plan" : "Change plan";
    if ($("cancelSubLink")) $("cancelSubLink").hidden = !(supabaseAccess && billingStatus.billing === "subscription");
  }

  function refreshBilling(opts) {
    opts = opts || {};
    if (!supabaseAccess) {
      setBillingStatus(Billing.freeStatus({ apps_used: nativizedRepos.length }));
      if (opts.flash) setStatus("Sign in with GitHub to unlock paid plans.", "warn");
      return Promise.resolve(billingStatus);
    }
    return billingStatusRequest()
      .then(function (res) {
        setBillingStatus(res);
        if (opts.flash) setStatus("Plan refreshed.", "ok");
        return billingStatus;
      })
      .catch(function (e) {
        if (opts.flash) setStatus("Could not refresh billing: " + (e && e.message || e), "err");
        return billingStatus;
      });
  }

  function signedInError(action) {
    return new Error("Sign in with GitHub first so Supabase can verify your Nativize plan before you " + action + ".");
  }

  function requireSignedIn(action) {
    if (supabaseAccess) return Promise.resolve();
    var err = signedInError(action || "make an app");
    setStatus(err.message, "err");
    return Promise.reject(err);
  }

  function refreshBillingStrict(action) {
    return requireSignedIn(action || "make an app")
      .then(billingStatusRequest)
      .then(function (res) {
        setBillingStatus(res);
        return billingStatus;
      });
  }

  function appUrl(params) {
    var url = new URL(window.location.href);
    url.hash = "";
    url.search = "";
    Object.keys(params || {}).forEach(function (key) {
      if (params[key] != null) url.searchParams.set(key, params[key]);
    });
    return url.toString();
  }

  function signInWithGitHub(planId, destination) {
    if (destination) storeText(K.pendingPlan, "");
    if (planId) storeText(K.pendingPlan, planId);
    var next = destination || new URL(window.location.href).searchParams.get("returnTo");
    storeText(K.authReturn, planId ? "" : window.NativizeWorkbench.migrationReturn(next, location.origin));
    try {
      throttleLocal(K.loginAttempts, 5, 15 * 60 * 1000, "Too many sign-in attempts. Please wait 15 minutes and try again.");
    } catch (err) {
      setStatus(err && err.message || String(err), "err");
      return Promise.reject(err);
    }
    return Billing.createPkce().then(function (pkce) {
      storeText(K.pkceVerifier, pkce.codeVerifier);
      window.location.href = Billing.authorizeUrl(window.NativizeWorkbench.authCallback(window.location.href), {
        codeChallenge: pkce.codeChallenge,
        codeChallengeMethod: pkce.codeChallengeMethod
      });
      return new Promise(function () {});
    });
  }

  function startCheckout(planId) {
    planId = String(planId || "").trim();
    if (["starter", "pro", "max"].indexOf(planId) < 0) {
      window.location.href = "/pricing/";
      return Promise.resolve();
    }
    if (!supabaseAccess) return signInWithGitHub(planId);

    $("checkoutBtn").disabled = true;
    setStatus("Opening secure checkout...", "");
    return checkoutRequest(planId, {
      successUrl: appUrl({ checkout: "success" }),
      cancelUrl: appUrl({ checkout: "cancelled" })
    }).then(function (res) {
      window.location.href = res.url;
    }).catch(function (e) {
      setStatus("Checkout failed: " + (e && e.message || e), "err");
      $("checkoutBtn").disabled = false;
      throw e;
    });
  }

  $("accountBtn").addEventListener("click", function () {
    refreshBilling({ flash: true });
  });
  $("checkoutBtn").addEventListener("click", function () {
    window.location.href = "/pricing/";
  });

  function consumeGitHubLoginIntent() {
    var url = new URL(window.location.href);
    if (url.searchParams.get("login") !== "github") return;
    if (supabaseAccess) {
      url.searchParams.delete("login");
      history.replaceState(null, "", url.pathname + (url.search ? url.search : ""));
      refreshBilling({ flash: true });
      return;
    }
    signInWithGitHub().catch(function () {});
  }
  consumeGitHubLoginIntent();

  /* ---------- Download helper ---------- */
  function triggerDownload(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(url); }, 1000);
  }

  function cleanDownloadFilename(name, fallback) {
    var out = String(name || fallback || "Nativized App Files").trim()
      .replace(/[<>:"\\|?*\u0000-\u001f]/g, "-")
      .replace(/^[/\\]+/, "")
      .replace(/\.\.+/g, ".");
    if (!out || out === "." || out === "..") out = fallback || "Nativized App Files";
    if (!/\.zip$/i.test(out)) out += ".zip";
    return out.slice(0, 180);
  }

  function artifactDownloadFilename(artifact, state) {
    var n = String((artifact && artifact.name) || "").toLowerCase();
    if (/^nativized (ios|android) signed$/.test(n)) return artifact.name + ".zip";
    if (n.indexOf("ios-simulator-preview") >= 0 || n.indexOf("nativized ios preview") >= 0) return "Nativized iOS Preview.zip";
    if (n.indexOf("ios-xcode-project") >= 0 || n.indexOf("nativized ios") >= 0) return "Nativized iOS.zip";
    if (n.indexOf("android") >= 0 || n.indexOf("nativized android") >= 0) return "Nativized Android.zip";
    if (n.indexOf("windows") >= 0 || n.indexOf("desktop-windows") >= 0 || n.indexOf("win") >= 0) return "Nativized Windows.zip";
    if (n.indexOf("desktop") >= 0 || n.indexOf("mac") >= 0) return "Nativized Desktop.zip";
    return cleanDownloadFilename((artifact && artifact.name) || (state && state.appName), "Nativized App Files");
  }

  function sourceDownloadFilename(state) {
    var slug = Kit && Kit.slugify ? Kit.slugify((state && state.appName) || "") : "";
    return cleanDownloadFilename("Nativized Source Code" + (slug ? " - " + slug : ""), "Nativized Source Code");
  }

  // Note shown when the free/locked plan stripped features the user toggled on.
  function gatedNote(rawState) {
    var planId = currentPlanId();
    var locked = Plans.lockedFeatures(planId);
    var stripped = [];
    if (locked.indexOf("push") > -1 && rawState.enablePush) stripped.push("push notifications");
    if (locked.indexOf("permissions") > -1 && rawState.permissions && rawState.permissions.length) stripped.push("app permissions");
    if (locked.indexOf("social") > -1 && rawState.socialAuth && Object.keys(rawState.socialAuth).some(function (k) { return rawState.socialAuth[k] && rawState.socialAuth[k].enabled; })) stripped.push("social sign-in");
    if (locked.indexOf("storeUpload") > -1 && (rawState.iosUpload || rawState.androidUpload)) stripped.push("store auto-upload");
    return stripped;
  }
  function flashUpgrade(stripped) {
    if (!stripped.length) return;
    var status = $("licStatus");
    status.innerHTML = "Heads up - your plan did not include: <b>" + stripped.join(", ") +
      "</b>. <a href='/pricing/'>See plans</a>";
    status.className = "lic-status warn";
  }

  // Enforce the per-plan app cap before a NEW repo is pushed.
  function ensureCanPush(repo) {
    repo = String(repo || "").trim();
    return requireSignedIn("build an app").then(function () {
      return activateRequest(repo).then(function (res) {
        setBillingStatus(res);
        return res;
      });
    });
  }

  function recordRepo(repo) {
    if (nativizedRepos.indexOf(repo) < 0) {
      nativizedRepos.push(repo);
      store(K.repos, nativizedRepos);
      renderPlan();
    }
  }

  function signOut() {
    if (resetMigration) resetMigration();
    supabaseAccess = supabaseRefresh = savedToken = "";
    storeText(K.token, "");
    storePersistentText(K.supabaseAccess, "");
    storePersistentText(K.supabaseRefresh, "");
    storeSession(K.billing, null);
    setStatus("");
    setBillingStatus(Billing.freeStatus({ apps_used: nativizedRepos.length }));
    studio.connect();
  }

  /* ---------- Native settings ---------- */
  function withPlan(state) { return Object.assign({}, state, { plan: currentPlanId() }); }
  var currentNative = { permissions: savedCfg.permissions, socialAuth: savedCfg.socialAuth, enablePush: savedCfg.enablePush };

  function mountPanel(native) {
    native = native || {};
    currentNative = native;
    if (panel) panel.destroy();
    panel = null;
    panel = Panel.mount({
      initial: {
        token: savedToken,
        signedIn: !!supabaseAccess,
        planId: currentPlanId(),
        enablePush: native.enablePush === true,
        iosHeader: native.iosHeader === true,
        hasIcon: native.icon === true,
        iconRemoved: native.iconRemoved === true,
        permissions: Array.isArray(native.permissions) ? native.permissions : [],
        socialAuth: native.socialAuth || {}
      },
      mountInto: $("studioMount"),
      embedded: true,
      authRequired: true,
      openNow: true,
      onChange: function (state) {
        // Locked controls report empty values; keep the saved choices instead.
        if (!panel || currentPlanId() === "free") return;
        currentNative = { permissions: state.permissions, socialAuth: state.socialAuth, enablePush: state.enablePush, iosHeader: state.iosHeader, iconRemoved: state.iconRemoved, icon: !state.iconRemoved && (!!state.appIcon || currentNative.icon === true) };
        if (studio) studio.nativeChanged(currentNative);
        if (workbench) workbench.filesChanged();
      },
      onDownload: function () {
        return refreshBillingStrict("download a native kit").then(function () {
          var config = studio.config();
          if (!config) throw new Error("Choose a repository first.");
          var stripped = gatedNote(config);
          var files = Kit.generateKit(withPlan(Object.assign(config, { buildBranch: "" })));
          triggerDownload(Zip.toBlob(files), (Kit.slugify(config.appName) || "nativize") + "-native-kit.zip");
          flashUpgrade(stripped);
        });
      }
    });
    window.__nzStudio = panel;
  }
  mountPanel(currentNative);

  /* ---------- Preview, project and releases ---------- */
  workbench = window.NativizeWorkbench.mount({
    setSafeArea: function (enabled) { studio.setSafeArea(enabled); },
    planName: function () { return Plans.planById(currentPlanId()).name; },
    generateFiles: function () {
      var config = studio && studio.config();
      return { usingSample: !config, files: Kit.generateKit(withPlan(config || Object.assign({}, panel.getState(), { appName: "Habitly", githubRepo: "example/habitly" }))) };
    }
  });
  studio = window.NativizeStudio.mount({
    setupStep: NativizeSetup.entry(load(setupKey(), {}), savedCfg.githubRepo || "",
      !!savedCfg.githubRepo || !!Object.keys(projects).length || (!supabaseAccess && !!load("nz_web_draft_owner", "")), bypassSetup),
    saveSetup: function (progress) { store(setupKey(), progress); },
    brandingOnly: function (enabled) { panel.root.host.toggleAttribute("data-brand-only", enabled); },
    preview: workbench.projectChanged,
    layoutChanged: function (enabled, busy) { workbench.layoutChanged(enabled, busy); },
    kit: Kit, github: GitHub, release: Release,
    token: function () { return savedToken; },
    signedIn: function () { return !!supabaseAccess; },
    signIn: function () {
      storeText("nz_web_skip_after_login", !supabaseAccess && load(setupKey(), {}).done ? "1" : "");
      return signInWithGitHub();
    },
    signOut: signOut,
    plan: function () { return Plans.planById(currentPlanId()); },
    loadProjects: function () { return load(K.projects, projects); },
    saveProjects: function (all) { projects = all; store(K.projects, all); },
    lastRepo: function () { return load(K.cfg, {}).githubRepo || ""; },
    onProject: function (repo, draft) {
      // Settings saved before projects were kept apart belong to the last repo used.
      var native = draft.native || (repo === savedCfg.githubRepo && savedCfg.permissions ? savedCfg : {});
      store(K.cfg, { githubRepo: repo });
      mountPanel({ permissions: native.permissions, socialAuth: native.socialAuth, enablePush: native.enablePush, iosHeader: native.iosHeader, icon: native.icon });
    },
    restoreNative: function (native) { mountPanel(native); },
    nativeState: function () {
      var state = panel.getState();
      return {
        enablePush: state.enablePush, firebaseAndroidJson: state.firebaseAndroidJson, firebaseIosPlist: state.firebaseIosPlist, permissions: state.permissions,
        socialAuth: state.socialAuth, appIcon: state.appIcon, appSplash: state.appSplash, iconRemoved: state.iconRemoved, iosHeader: state.iosHeader
      };
    },
    nativeProblem: function () { return panel.problem(); },
    generate: function (config) { return Kit.generateKit(withPlan(config)); },
    onChange: function () { if (workbench) workbench.filesChanged(); },
    showFiles: function () { workbench.showFiles(); },
    startBuild: function (repo, release) {
      return ensureCanPush(repo).then(function () {
        return GitHub.commitRelease(repo, savedToken, release).then(function (result) { recordRepo(repo); return result; });
      });
    },
    authorizeRetry: function () { return refreshBillingStrict("rebuild an app"); },
    saveSecrets: function (repo, secrets) {
      return refreshBillingStrict("save store access").then(function () {
        if (!Plans.planById(currentPlanId()).storeUpload) throw new Error("Store uploads need a paid plan.");
        return GitHub.setSecrets(repo, savedToken, secrets);
      });
    },
    downloadArtifact: function (artifact, appName) {
      var state = { token: savedToken, appName: appName }, filename = artifactDownloadFilename(artifact, state);
      return refreshBillingStrict("download app files").then(function () {
        return Billing.downloadArtifact(supabaseAccess, state.token, artifact, filename);
      }).then(function (blob) { triggerDownload(blob, filename); });
    },
    downloadProject: function (repo, ref, appName) {
      var state = { token: savedToken, githubRepo: repo, appName: appName, ref: ref };
      return refreshBillingStrict("download the full project").then(function () {
        var filename = sourceDownloadFilename(state);
        return Billing.downloadProject(supabaseAccess, state.token, state.githubRepo, filename, { ref: state.ref }).then(function (blob) { triggerDownload(blob, filename); });
      });
    }
  });

  var resetMigration = window.NativizeStudioMigration.mount({
    signIn: function (destination) { return signInWithGitHub(null, destination); },
    token: function () { return supabaseAccess; },
    restore: function () { if (!supabaseAccess && supabaseRefresh) return renewSession(); },
    request: async function (method, args, active) {
      function send() {
        if (!active() || !supabaseAccess) throw signedInError("continue");
        return Billing[method].apply(Billing, [supabaseAccess].concat(args));
      }
      try { return await send(); }
      catch (err) {
        if (!active() || !shouldRefresh(err)) throw err;
        await renewSession();
        return send();
      }
    }
  });

  $("studioBackupForm").addEventListener("submit", function (event) {
    event.preventDefault();
    var status = $("studioBackupStatus");
    try {
      var files = window.NativizeProjectOperations.backupKit(this.elements.projectRef.value, this.elements.frequency.value);
      triggerDownload(Zip.toBlob(files), "nativize-supabase-backup.zip");
      status.textContent = "Backup kit downloaded. Follow the included setup guide before enabling the workflow.";
    } catch (error) { status.textContent = error.message; }
  });

  var readiness = $("studioReadiness");
  if (readiness && window.NativizeProjectChecks) readiness.onclick = async function () {
    var button = this;
    var state = studio.readiness();
    var results = $("studioReadinessResults");
    button.disabled = true; results.textContent = "Checking builder settings…";
    var files = {};
    var scanNote = "";
    var token = loadText(K.token);
    try {
      if (state.githubRepo && token) {
        var scan = await GitHub.inspectRepo(state.githubRepo, token, function (path) {
          return /privacy|delete[-_]?(?:account|profile)|account[-_]?deletion/i.test(path) && window.NativizeProjectChecks.safeCandidate(path);
        });
        files = scan.files;
        if (!scan.complete) scanNote = "Repository scan was partial.";
      } else scanNote = "Repository was not scanned. Connect it to include repository hints.";
    } catch (_e) { scanNote = "Could not scan your repository. Builder and manual checks are still shown."; }
    results.replaceChildren();
    window.NativizeProjectChecks.releaseChecks(state, files).forEach(function (check) {
      var row = document.createElement("li"), title = document.createElement("strong"), message = document.createElement("span");
      title.textContent = check.title + " · " + check.status;
      message.textContent = check.explanation;
      row.append(title, message); results.appendChild(row);
    });
    if (scanNote) { var note = document.createElement("li"); note.textContent = scanNote; results.appendChild(note); }
    button.disabled = false;
  };

  var pushForm = $("studioPushTest");
  if (pushForm) pushForm.onsubmit = async function (event) {
    event.preventDefault();
    var button = this.querySelector("button");
    var status = $("studioPushStatus");
    if (!supabaseAccess) { status.textContent = "Sign in with GitHub first."; return; }
    if (!this.reportValidity()) return;
    var form = this;
    var data = Object.fromEntries(new FormData(form));
    button.disabled = true; status.textContent = "Sending one test…";
    try {
      var result;
      try { result = await Billing.sendPushTest(supabaseAccess, data); }
      catch (err) { if (!shouldRefresh(err)) throw err; await renewSession(); result = await Billing.sendPushTest(supabaseAccess, data); }
      if (!result.accepted) throw new Error("Firebase did not confirm acceptance.");
      status.textContent = "Firebase accepted the test. Check the physical device to confirm delivery.";
    } catch (e) { status.textContent = e.message; }
    finally {
      form.elements.googleToken.value = form.elements.deviceToken.value = "";
      data.googleToken = data.deviceToken = ""; button.disabled = false;
    }
  };

  renderPlan();

  var query = new URLSearchParams(window.location.search);
  // A migration link must never resume a separate Studio subscription checkout.
  if (query.has("migration")) {
    storeText(K.pendingPlan, "");
    refreshBilling();
    return;
  }
  var requestedPlan = query.get("plan");
  var checkoutState = query.get("checkout");
  if (checkoutState === "success") {
    storeText(K.pendingPlan, "");
    setStatus("Payment received. Refreshing your plan...", "ok");
    refreshBilling();
  } else if (checkoutState === "cancelled") {
    setStatus("Checkout cancelled. Your current plan is unchanged.", "warn");
  }

  if (["starter", "pro", "max"].indexOf(requestedPlan) > -1) {
    startCheckout(requestedPlan);
  } else {
    var pendingPlan = loadText(K.pendingPlan);
    if (supabaseAccess && ["starter", "pro", "max"].indexOf(pendingPlan) > -1) {
      storeText(K.pendingPlan, "");
      startCheckout(pendingPlan);
    } else {
      refreshBilling();
    }
  }
})();
