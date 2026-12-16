/*
 * Studio's project panel: connect GitHub, set up a build, follow releases and
 * prepare store access. Everything shown about a build comes from GitHub or a
 * store check; nothing here estimates progress.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NativizeStudio = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var TITLES = { project: "Project", review: "Review build", releases: "Releases", native: "Native settings", store: "Store setup", account: "Account & plan" };
  var SPRITE = "/assets/tabler/studio.svg#";
  var STATE_ICON = { sent: "clock", queued: "clock", building: "loader", ready: "circle-check", uploaded: "circle-check", processing: "loader", testing: "circle-check", failed: "circle-x", cancelled: "minus" };
  var SENT_LIMIT = 3 * 60 * 1000;

  /* ---------- Small DOM helpers ---------- */
  function h(tag, props) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key];
      if (value == null || value === false) return;
      if (key === "class") node.className = value;
      else if (key === "onClick") node.addEventListener("click", value);
      else if (key === "onInput") node.addEventListener("input", value);
      else if (key === "onChange") node.addEventListener("change", value);
      else if (key === "onKeyDown") node.addEventListener("keydown", value);
      else if (key === "onSubmit") node.addEventListener("submit", value);
      else if (key === "value") node.value = value;
      else if (key === "checked" || key === "disabled" || key === "hidden" || key === "open") node[key] = !!value;
      else node.setAttribute(key, value === true ? "" : value);
    });
    Array.prototype.slice.call(arguments, 2).forEach(function add(child) {
      if (Array.isArray(child)) child.forEach(add);
      else if (child != null && child !== false && child !== "") node.append(child);
    });
    return node;
  }
  function icon(name, extra) {
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"), use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    svg.setAttribute("class", "ic" + (extra ? " " + extra : "")); svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", SPRITE + name); svg.append(use);
    return svg;
  }
  function link(label, url, cls) {
    return h("a", { class: cls || "studio-link", href: url, target: "_blank", rel: "noopener noreferrer" }, label, icon("arrow-up-right", "ic-sm"));
  }
  function mono(text) { return h("span", { class: "mono" }, text); }
  function ago(value) {
    var seconds = Math.max(0, (Date.now() - Date.parse(value)) / 1000);
    if (!Number.isFinite(seconds)) return "";
    if (seconds < 60) return "just now";
    if (seconds < 3600) return Math.floor(seconds / 60) + " min ago";
    if (seconds < 86400) return Math.floor(seconds / 3600) + " h ago";
    return new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  }
  function clock(ms) {
    var s = Math.max(0, Math.floor(ms / 1000)), hours = Math.floor(s / 3600), two = function (n) { return String(n).padStart(2, "0"); };
    return (hours ? hours + ":" + two(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ":" + two(s % 60);
  }
  function timer(since, until) {
    if (!Date.parse(since)) return null;
    return h("span", { class: "mono studio-time", "data-since": Date.parse(since), "data-until": Date.parse(until) || "" }, clock((Date.parse(until) || Date.now()) - Date.parse(since)));
  }
  // Repaints keep the caret, focus and scroll position where they were.
  function paint(container, children) {
    var active = document.activeElement, key = container.contains(active) && active.getAttribute("data-key"), start = null, end = null;
    try { start = active.selectionStart; end = active.selectionEnd; } catch (_e) {}
    container.replaceChildren.apply(container, [].concat(children).flat(Infinity).filter(Boolean));
    if (!key) return;
    var next = container.querySelector('[data-key="' + CSS.escape(key) + '"]');
    if (!next || next.disabled) return;
    next.focus({ preventScroll: true });
    try { if (start != null) next.setSelectionRange(start, end); } catch (_e) {}
  }

  function mount(o) {
    var R = o.release, GitHub = o.github, $ = function (id) { return document.getElementById(id); };
    var view = $("studioView"), dock = $("studioDock"), strip = $("studioStrip"), bottom = $("studioBottomAction"), scroll = $("studioScroll");
    var storeForms = {}, activityOpen = new Map(), pollTimer = null, epoch = 0;
    var ui = { view: "project", picking: false, query: "", editing: false, showBuildSettings: false, selected: "", storeTab: "ios", storeOpen: "", fieldErrors: {}, missingShown: false };
    var account = { login: "", expired: false, repos: null, reposError: "" };
    var project, review;
    var setupStep = o.setupStep, focusStep = true;
    if (setupStep) { ui.view = "setup"; document.body.dataset.pane = "project"; }

    function emptyProject(repo) {
      return {
        repo: repo || "", access: null, accessError: "", branches: null, branch: "", tip: null, detected: null, scanning: false, scanError: "",
        releases: [], pending: null, loaded: false, releasesError: "", refreshing: false, jobs: {}, jobErrors: {}, artifacts: {}, secrets: null, secretsError: "",
        starting: false, startError: "", retrying: {}, retryError: "", storeSaving: "", storeMessage: null, downloading: "", downloadError: ""
      };
    }
    project = emptyProject("");

    /* ---------- Saved project settings (never credentials) ---------- */
    function draft() { var all = o.loadProjects(); return all[project.repo.toLowerCase()] || {}; }
    function saveDraft(change) {
      var all = o.loadProjects(), key = project.repo.toLowerCase();
      if (!key) return;
      all[key] = Object.assign({}, all[key], change);
      o.saveProjects(all, project.repo);
    }
    function token() { return o.token(); }
    function connected() { return o.signedIn() && !!token() && !account.expired; }
    function plan() { return o.plan(); }
    function planAllows(p) { return plan().platforms.indexOf(p) !== -1; }
    function canPick(p) { return planAllows(p) && !(project.detected && project.detected.blocked[p]); }

    function settings() {
      var saved = draft(), d = project.detected || {}, last = R.lastFor(project.releases), meta = (last && last.meta) || {};
      var known = !!(d.appId || meta.appId), allowed = R.MOBILE.filter(canPick);
      var wanted = (saved.platforms || meta.platforms || allowed).filter(canPick);
      var appName = saved.appName != null ? saved.appName : (meta.appName || d.appName || "");
      var kind = known || saved.intent === "update" ? "existing" : saved.intent === "test" ? "new" : (saved.appKind || "");
      var single = wanted.length === 1 && d[wanted[0]];
      return {
        appName: appName, known: known, appKind: kind,
        appId: saved.appId || (single && single.appId) || d.appId || meta.appId || (kind === "new" ? R.suggestAppId(project.repo, appName) : ""),
        webDir: saved.webDir != null ? saved.webDir : (meta.webDir || d.webDir || ""),
        buildCommand: saved.buildCommand != null ? saved.buildCommand : (meta.buildCommand || d.buildCommand || ""),
        platforms: wanted.length ? wanted : allowed.slice(0, 1), desktop: saved.desktop === true && planAllows("mac"),
        uploads: saved.intent === "test" ? [] : (saved.uploads || meta.uploads || []).filter(function (p) { return canUpload(p); }),
        marks: saved.marks || {}
      };
    }
    function missingSecrets(p) {
      var names = project.secrets;
      return names ? R.PLATFORM[p].secrets.filter(function (name) { return names.indexOf(name) < 0; }) : null;
    }
    function canUpload(p) { var missing = missingSecrets(p); return plan().storeUpload && !!missing && !missing.length && canPick(p); }

    /** Fields Studio still needs before it can show the review. */
    function problems() {
      var s = settings(), out = {};
      if (!s.appName.trim()) out.appName = "Enter the name people will see under the icon.";
      if (!s.appKind) out.appKind = "Choose one so Nativize doesn’t create a second app by accident.";
      else {
        var id = o.kit.appIdProblem(s.appId, s.platforms);
        if (id) out.appId = id;
      }
      try { o.kit.normalizeBuildCommand(s.buildCommand || "?"); } catch (e) { out.buildCommand = s.buildCommand ? e.message : "Enter the command that builds your web app."; }
      if (!s.webDir.trim()) out.webDir = "Enter the folder your build creates. It must contain index.html.";
      else { try { if (o.kit.normalizeWebDir(s.webDir) !== s.webDir.trim()) throw new Error("Use a folder inside the repo, such as dist."); } catch (e) { out.webDir = e.message; } }
      if (!s.platforms.length) out.platforms = "Choose at least one platform.";
      return out;
    }

    /* ---------- Loading ---------- */
    function guard(run) { var mine = epoch; return function (value) { return mine === epoch ? run(value) : undefined; }; }
    function failText(err) { return (err && err.message) || "Something went wrong. Try again."; }
    function checkToken(err) {
      if (err && err.status === 401) { account.expired = true; stopPolling(); o.preview(null); render(); return true; }
      return false;
    }
    function connect() {
      epoch++; stopPolling();
      project = emptyProject("");
      account = { login: "", expired: false, repos: null, reposError: "" };
      render();
      if (!connected()) { o.preview(null); return; }
      GitHub.viewer(token()).then(function (user) { account.login = user.login; render(); }).catch(checkToken);
      loadRepos();
      var repo = o.lastRepo();
      if (repo) openProject(repo); else o.preview(null);
    }
    function loadRepos() {
      account.reposError = "";
      return GitHub.listRepos(token()).then(function (repos) { account.repos = repos; render(); })
        .catch(function (err) { if (!checkToken(err)) { account.reposError = "Couldn’t load your repositories. " + failText(err); render(); } });
    }
    function openProject(input) {
      var parts;
      try { parts = GitHub.splitRepo(input); } catch (_e) { account.reposError = "Enter a repository as owner/name, or paste its GitHub URL."; render(); return; }
      epoch++; stopPolling();
      account.reposError = "";
      project = emptyProject(parts.owner + "/" + parts.repo);
      if (ui.view === "setup") rememberStep();
      review = null; storeForms = {};
      Object.assign(ui, { picking: false, query: "", editing: false, showBuildSettings: false, selected: "", fieldErrors: {}, missingShown: false, view: ui.view === "review" ? "project" : ui.view });
      o.onProject(project.repo, draft());
      o.preview({repo:project.repo, loading:true});
      render();
      GitHub.getRepo(project.repo, token()).then(guard(function (access) {
        project.access = access; project.repo = access.repo;
        project.branch = draft().branch || access.defaultBranch;
        render();
        GitHub.listBranches(project.repo, token()).then(guard(function (names) {
          project.branches = names;
          if (names.length && names.length < 300 && names.indexOf(project.branch) < 0) { project.branch = access.defaultBranch; saveDraft({ branch: "" }); scan(); }
          render();
        })).catch(guard(function (err) { checkToken(err); }));
        scan(); loadSecrets();
        return refresh();
      })).catch(guard(function (err) { if (!checkToken(err)) { project.accessError = failText(err); o.preview({repo:project.repo}); render(); } }));
    }
    function previewBranch(found, loading) {
      var repo = project.repo, branch = project.branch, access = project.access;
      var key = "preview:" + branch;
      var saved = draft()[key];
      var auth = token();
      var W = window.NativizeWorkbench;
      o.preview({
        repo:repo, branch:branch, loading:loading, manual:typeof saved === "string" ? saved : "",
        save:guard(function (url) { if (branch === project.branch) saveDraft({[key]:url}); }),
        reload:guard(scan),
        resolve:loading ? null : async function (current) {
          var origin = location.origin, files = found ? found.files : {};
          var main = branch === access.defaultBranch;
          var host = main && W.siteUrl(access.homepage, origin);
          var deployments = found ? GitHub.previewDeployments(repo,auth,found.sha).catch(function () { return []; }) : Promise.resolve([]);
          var pages = main && access.hasPages ? GitHub.pagesUrl(repo,auth).catch(function () { return ""; }) : Promise.resolve("");
          var timeout;
          var deadline = new Promise(function (resolve) { timeout = setTimeout(resolve, 6000); });
          var urls = await Promise.race([deployments,deadline]);
          var deployed = (urls || []).map(function (u) { return W.siteUrl(u,origin); }).find(Boolean);
          var page = deployed ? "" : await Promise.race([pages,deadline]);
          clearTimeout(timeout);
          if (deployed) return {url:deployed,label:"Deployment " + found.sha.slice(0,7)};
          var site = W.siteUrl(page,origin) || host || (main && W.repositorySite(files,origin));
          if (site) return {url:site,label:"Published site"};
          if (!found || !current()) return {};
          const result = await window.NativizeSource.build(found, sha => GitHub.previewBlob(repo,auth,sha), current);
          return Object.assign(result,{label:"Source · "+branch+" · "+found.sha.slice(0,7)});
        }
      });
    }
    function scan() {
      var branch = project.branch;
      previewBranch(null,true);
      project.scanning = true; project.scanError = ""; render();
      return GitHub.branchTip(project.repo, token(), branch).then(guard(function (tip) {
        if (!tip) throw new Error(project.access.empty ? "This repository is empty. Push your web app first." : "The branch " + branch + " no longer exists.");
        return GitHub.inspectRepo(project.repo, token(), R.wantsFile, { branch: branch, preview:true }).then(guard(function (found) {
          if (branch !== project.branch) return;
          project.tip = found.sha === tip.sha ? tip : Object.assign({}, tip, { sha: found.sha });
          project.detected = R.detectProject(found); project.scanning = false;
          if (connected()) previewBranch(found,false);
          restoreNative(); render(); o.onChange();
        })).catch(guard(scanFailed));
      })).catch(guard(scanFailed));
      function scanFailed(err) { if (branch !== project.branch) return; project.scanning = false; if (!checkToken(err)) { project.scanError = failText(err); previewBranch(null,false); render(); } }
    }
    function loadSecrets() {
      if (!project.access.canWrite) return;
      GitHub.listSecretNames(project.repo, token()).then(guard(function (names) { project.secrets = names; project.secretsError = ""; render(); }))
        .catch(guard(function (err) { if (!checkToken(err)) { project.secretsError = "GitHub didn’t return this repo’s saved secrets."; render(); } }));
    }
    // A new device starts from the last release's native settings, not blank ones.
    var restored = "";
    function restoreNative() {
      var last = R.lastFor(project.releases);
      if (!last || !project.loaded || restored === project.repo || draft().native) return;
      restored = project.repo; o.restoreNative(last.meta.native);
    }

    function jobKey(run) { return run.id + ":" + run.attempt + ":" + (run.status === "completed" ? "done" : run.updatedAt); }
    function refresh() {
      if (!connected() || !project.access) return Promise.resolve();
      if (project.refreshing) return project.refreshTask;
      project.refreshing = true;
      var repo = project.repo, t = token(), legacy = (project.detected && project.detected.nativizeWorkflows) || [];
      return project.refreshTask = Promise.all([GitHub.listBranchRuns(repo, t, R.BUILD_BRANCH), GitHub.branchTip(repo, t, R.BUILD_BRANCH)].concat(legacy.map(function (file) { return GitHub.listWorkflowRuns(repo, t, file); })))
        .then(guard(function (results) {
          var runs = results[0].concat(results.slice(2).reduce(function (all, list) { return all.concat(list); }, []));
          var ids = {}; runs = runs.filter(function (run) { return !ids[run.id] && (ids[run.id] = true); });
          var releases = R.releasesFromRuns(runs), tip = results[1], meta = tip && R.decodeMessage(tip.message);
          if (meta && !releases.some(function (r) { return r.sha === tip.sha; })) releases.unshift({ sha: tip.sha, meta: meta, branch: R.BUILD_BRANCH, runs: {}, createdAt: tip.date, message: "" });
          var recent = releases.slice(0, 8), wanted = [];
          recent.forEach(function (r) {
            Object.keys(r.runs).forEach(function (file) {
              var run = r.runs[file], saved = project.jobs[run.id];
              if (project.retrying[run.id] && run.attempt > project.retrying[run.id].attempt) delete project.retrying[run.id];
              if (!saved || saved.key !== jobKey(run) || run.status !== "completed") wanted.push(run);
            });
          });
          return Promise.all(wanted.map(function (run) {
            return GitHub.listRunJobs(repo, t, run.id).then(guard(function (jobs) {
              project.jobs[run.id] = { key: jobKey(run), jobs: jobs };
              var failed = jobs.filter(function (job) { return job.status === "completed" && job.conclusion && ["success", "skipped", "cancelled"].indexOf(job.conclusion) < 0 && !project.jobErrors[job.id]; });
              return Promise.all(failed.map(function (job) {
                return GitHub.listJobErrors(repo, t, job.id).then(guard(function (errors) { project.jobErrors[job.id] = errors; })).catch(function () {});
              }));
            }));
          })).then(guard(function () {
            // The branch and Actions can both lag a successful ref update.
            // Keep polling for the accepted SHA, even if the first read only
            // contains the previous build. Never carry this across projects.
            var pending = project.pending;
            if (pending) {
              var seen = releases.find(function (r) { return r.sha === pending.sha; });
              if (seen && Object.keys(seen.runs).length) {
                project.pending = releaseActive(seen) ? seen : null;
                project.confirmedAt = Date.now();
              } else if (Date.now() - project.confirmedAt < SENT_LIMIT) {
                releases = [pending].concat(releases.filter(function (r) { return r.sha !== pending.sha; }));
              } else project.pending = null;
            }
            project.releases = releases; project.loaded = true; project.releasesError = ""; project.refreshing = false;
            restoreNative();
            loadArtifacts(openRelease());
            render(); o.onChange(); schedule();
          }));
        })).catch(guard(function (err) {
          project.refreshing = false;
          if (checkToken(err)) return;
          project.releasesError = "Couldn’t update build status. " + failText(err); render(); schedule();
        }));
    }
    function loadArtifacts(release) {
      if (!release) return;
      Object.keys(release.runs).forEach(function (file) {
        var run = release.runs[file], key = run.id + ":" + (run.status === "completed" ? run.attempt : states(release).map(function (s) { return s.state; }).join());
        if ((project.artifacts[run.id] || {}).key === key) return;
        project.artifacts[run.id] = { key: key, list: (project.artifacts[run.id] || {}).list || [] };
        GitHub.listArtifacts(project.repo, token(), run.id).then(guard(function (list) { project.artifacts[run.id].list = list; render(); }))
          .catch(guard(function () { delete project.artifacts[run.id]; }));
      });
    }
    function stopPolling() { clearTimeout(pollTimer); pollTimer = null; }
    function schedule() {
      stopPolling();
      // GitHub can finish all platform jobs before closing the workflow.
      // Its final status enables retry and triggers the last artifact read.
      var unfinished = project.releases.some(function (r) {
        return releaseActive(r) || Object.values(r.runs).some(function (run) { return run.status !== "completed"; });
      });
      if (!unfinished && !Object.keys(project.retrying).length) return;
      pollTimer = setTimeout(refresh, document.hidden ? 60000 : 8000);
    }

    /* ---------- Derived build status ---------- */
    function states(release) {
      var jobs = {};
      Object.keys(project.jobs).forEach(function (id) { jobs[id] = project.jobs[id].jobs; });
      return (release.meta ? release.meta.platforms : R.MOBILE).map(function (p) {
        var state = R.platformState(release, p, jobs);
        if (!state) return null;
        if (state.state === "sent" && Date.now() - Date.parse(release.createdAt) > SENT_LIMIT) state = Object.assign(state, { active: false, stale: true });
        var job = state.checkAgain ? state.statusJob : state.job;
        state = R.applyStoreVerdict(state, job && project.jobErrors[job.id]);
        // GitHub accepted the retry but still lists the previous attempt.
        var retried = state.run && project.retrying[state.run.id];
        if (retried && (!retried.platform || retried.platform === p) && (state.state === "failed" || state.state === "cancelled")) return Object.assign({}, state, { state: "queued", label: "Queued", active: true, since: "", step: "" });
        return state;
      }).filter(Boolean);
    }
    function releaseActive(release) { return states(release).some(function (s) { return s.active; }); }
    function latest() { return project.releases.filter(function (r) { return r.meta; })[0] || null; }
    function activeRelease() { var r = latest(); return r && releaseActive(r) ? r : null; }
    function building(release) { return states(release).some(function (s) { return s.active && ["sent", "queued", "building", "ready"].indexOf(s.state) !== -1; }); }
    // A retry counts from when it started, not from the original build.
    function startedAt(release) {
      return Object.keys(release.runs).map(function (file) { var run = release.runs[file], again = project.retrying[run.id]; return again ? again.at : run.startedAt; }).concat(release.createdAt).filter(Boolean).sort(function (x, y) { return Date.parse(y) - Date.parse(x); })[0];
    }
    function failures(release) { return release ? states(release).filter(function (s) { return s.state === "failed"; }) : []; }
    function openRelease() { return project.releases.filter(function (r) { return r.sha === ui.selected; })[0] || project.releases[0] || null; }
    function statusText() {
      var r = ui.view === "releases" ? openRelease() : latest();
      return connected() && r ? states(r).map(function (s) { return R.PLATFORM[s.platform].name + ": " + s.label; }).join(". ") : "";
    }
    function errorsFor(state) { return (state.job && project.jobErrors[state.job.id]) || []; }
    function sourceMoved(release) { return !!(release.meta && project.tip && release.meta.source.branch === project.branch && release.meta.source.sha !== project.tip.sha); }

    /* ---------- Actions ---------- */
    function go(name, keepFocus) {
      if (ui.view === "setup" && name !== "setup") {
        o.saveSetup({done:true});
        ui.query = ""; ui.picking = false;
      }
      ui.view = name; document.body.dataset.pane = "project"; scroll.scrollTop = 0;
      render();
      if (!keepFocus) $("workbenchHeading").focus({ preventScroll: true });
    }
    function startReview() {
      var found = problems();
      if (Object.keys(found).length) {
        ui.missingShown = true; ui.fieldErrors = found; if (ui.view !== "project") ui.view = "project";
        document.body.dataset.pane = "project"; render();
        var first = view.querySelector("[aria-invalid=true], .has-error input, .has-error button");
        if (first) { first.focus(); first.scrollIntoView({ block: "center" }); }
        return;
      }
      var next = NativizeSetup.numbers(R, project.detected, project.releases, draft());
      review = { version: next.version, ios: next.ios, android: next.android, notes: "", id: crypto.randomUUID() };
      project.startError = "";
      go("review");
      // The newest commit may have changed since the project was opened.
      GitHub.branchTip(project.repo, token(), project.branch).then(guard(function (tip) {
        if (tip && review && project.tip && tip.sha !== project.tip.sha) scan();
      })).catch(guard(checkToken));
    }
    function safeAreaEnabled() {
      var choice = draft().iosSafeArea;
      return typeof choice === "boolean" ? choice : lastNative().iosSafeArea === true;
    }
    function phoneState() {
      var ready = !!(connected() && project.repo && project.detected && !project.starting);
      var platforms = ready ? settings().platforms : [];
      var phone = ready ? NativizePhone.clean(draft().phone || lastNative().phone) : {};
      if (!platforms.includes("ios")) { delete phone.swipe; delete phone.team; }
      if (!platforms.includes("android")) { delete phone.androidBack; delete phone.androidInsets; delete phone.fingerprint; }
      return { ready: ready, repo: project.repo, platforms: platforms, push: ready && plan().push && o.nativeState().enablePush, phone: phone };
    }
    function request() {
      var s = settings(), native = o.nativeState();
      var builds = {}; s.platforms.forEach(function (p) { builds[p] = Number(review ? review[p] : 1); });
      return {
        appId: s.appId, appName: s.appName.trim(), version: review ? String(review.version).trim() : "1.0.0", builds: builds, platforms: s.platforms,
        uploads: s.uploads.filter(function (p) { return s.platforms.indexOf(p) !== -1; }),
        source: { branch: project.branch, sha: project.tip ? project.tip.sha : "", message: project.tip ? project.tip.message.split("\n")[0].slice(0, 120) : "" },
        webDir: s.webDir.trim(), buildCommand: s.buildCommand.trim(), buildId: review ? review.id : "preview-build", notes: review ? review.notes.trim() : "", desktop: s.desktop,
        native: { phone: phoneState().phone, iosSafeArea: safeAreaEnabled(), enablePush: native.enablePush, iosHeader: native.iosHeader, icon: !native.iconRemoved && (!!native.appIcon || (lastNative().icon === true && planAllowsIcon())), permissions: native.permissions, socialAuth: native.socialAuth }
      };
    }
    function lastNative() { var last = R.lastFor(project.releases); return (last && last.meta.native) || {}; }
    function planAllowsIcon() { return plan().customIcon === true; }
    /** The generator input for a build, or for the Files tab before one exists. */
    function kitConfig(req, reused) {
      var cap = project.detected && project.detected.capacitor, native = o.nativeState(), files = reused || {};
      var keep = !!cap && !cap.generated && cap.appId === req.appId && cap.appName === req.appName && cap.webDir === req.webDir;
      return Object.assign({}, native, {
        phone: req.native.phone,
        iosSafeArea: req.native.iosSafeArea,
        appName: req.appName, appId: req.appId, githubRepo: project.repo, webDir: req.webDir, buildCommand: req.buildCommand, keepCapacitorConfig: keep,
        platforms: req.platforms.concat(req.desktop ? ["mac", "windows"] : []), buildBranch: R.BUILD_BRANCH, buildId: req.buildId, versionName: req.version,
        iosBuild: req.builds.ios || 1, androidBuild: req.builds.android || 1, releaseNotes: req.uploads.length ? req.notes : "",
        iosUpload: req.uploads.indexOf("ios") !== -1, androidUpload: req.uploads.indexOf("android") !== -1, plan: plan().id,
        appIcon: native.appIcon || files["resources/icon.b64.txt"] || null, appSplash: native.appSplash || files["resources/splash.b64.txt"] || null,
        firebaseAndroidJson: native.firebaseAndroidJson || (native.enablePush && files["nativize-firebase/google-services.json"]) || "",
        firebaseIosPlist: native.firebaseIosPlist || (native.enablePush && files["nativize-firebase/GoogleService-Info.plist"]) || ""
      });
    }
    function reviewProblems(req) {
      var versions = R.versionProblems({ version: req.version, ios: review.ios, android: review.android }, req.platforms, project.detected, project.releases);
      var blocked = R.identityProblems(req, project.detected, project.releases), native = o.nativeProblem();
      return { versions: versions, identity: blocked, native: native, any: !!(Object.keys(versions).length || blocked.length || native) };
    }
    function confirmBuild() {
      if (project.starting || !review) return;
      var req = request();
      if (reviewProblems(req).any) return;
      project.starting = true; project.startError = ""; render();
      refresh().then(guard(function () {
        var running = activeRelease();
        if (running) { done(running); return null; }
        var legacy = project.detected.nativizeWorkflows, native = o.nativeState(), reuse = [];
        if (req.native.icon && !native.appIcon) reuse.push("resources/icon.b64.txt", "resources/splash.b64.txt");
        if (native.enablePush) reuse.push("nativize-firebase/google-services.json", "nativize-firebase/GoogleService-Info.plist");
        return (reuse.length && latest() ? GitHub.readFiles(project.repo, token(), R.BUILD_BRANCH, reuse) : Promise.resolve({})).then(guard(function (files) {
          var kit = o.generate(kitConfig(req, files));
          return o.startBuild(project.repo, {
            files: kit, message: R.encodeMessage(req), sourceBranch: req.source.branch, sourceSha: req.source.sha, buildBranch: R.BUILD_BRANCH,
            // An earlier kit in the source could otherwise start a store upload.
            remove: legacy.map(function (file) { return ".github/workflows/" + file; }).filter(function (path) { return !kit[path]; }),
            isSameRequest: function (tip) { return R.sameRequest(R.decodeMessage(tip.message), req); },
            ownsCommit: function (tip) { return !!R.decodeMessage(tip.message) || /^chore\(nativize\): /.test(tip.message); }
          });
        })).then(guard(function (result) {
          var release = { sha: result.sha, meta: R.decodeMessage(R.encodeMessage(req)), branch: R.BUILD_BRANCH, runs: {}, createdAt: new Date().toISOString(), message: "" };
          if (!project.releases.some(function (r) { return r.sha === result.sha; })) {
            project.pending = release;
            project.confirmedAt = Date.now();
            project.releases.unshift(release);
          }
          done(release);
          setTimeout(guard(refresh), 4000);
        }));
      })).catch(guard(function (err) {
        project.starting = false;
        if (checkToken(err)) return;
        project.startError = failText(err); render();
        if (err && err.code === "source_moved") scan().then(guard(function () { project.startError = "There’s a newer commit on " + project.branch + ". The review now shows it. Check it, then confirm again."; render(); }));
      }));
      function done(release) {
        project.starting = false; review = null; ui.selected = release.sha; ui.view = "project"; ui.fieldErrors = {}; ui.missingShown = false; scroll.scrollTop = 0;
        render(); schedule();
      }
    }
    function retry(state, job, everyFailed) {
      var run = state.run;
      if (project.retrying[run.id]) return;
      project.retrying[run.id] = { attempt: run.attempt, platform: everyFailed ? "" : state.platform, at: new Date().toISOString() }; project.retryError = ""; render();
      o.authorizeRetry().then(guard(function () { return GitHub.rerunJob(project.repo, token(), run.id, everyFailed ? null : job.rerunId, run.attempt); }))
        .then(guard(function (result) { if (result && result.alreadyRunning) delete project.retrying[run.id]; return new Promise(function (done) { setTimeout(done, 2500); }).then(guard(refresh)); }))
        .catch(guard(function (err) { delete project.retrying[run.id]; if (!checkToken(err)) { project.retryError = "The retry didn’t start. " + failText(err); render(); } }));
    }
    function download(key, action) {
      if (project.downloading) return;
      project.downloading = key; project.downloadError = ""; render();
      action().then(guard(function () { project.downloading = ""; render(); }))
        .catch(guard(function (err) { project.downloading = ""; project.downloadError = failText(err); render(); }));
    }

    /* ---------- Shared pieces ---------- */
    function field(key, label, value, props, hint, error) {
      var id = "sf-" + key, notes = [hint && id + "-h", error && id + "-e"].filter(Boolean).join(" ");
      return h("div", { class: "studio-field" + (error ? " has-error" : "") },
        h("label", { for: id }, label),
        h(props.multiline ? "textarea" : "input", Object.assign({ id: id, "data-key": key, class: props.mono ? "mono" : "", value: value, spellcheck: "false", autocomplete: "off", "aria-invalid": error ? "true" : null, "aria-describedby": notes || null }, props, { multiline: null, mono: null }, props.multiline ? {} : { type: props.type || "text" })),
        hint && h("p", { class: "studio-hint", id: id + "-h" }, hint), error && h("p", { class: "studio-error", id: id + "-e" }, error));
    }
    function draftField(key, label, props, hint) {
      var s = settings(), error = ui.missingShown ? problems()[key] : "";
      return field(key, label, s[key], Object.assign({ onInput: function (e) { var c = {}; c[key] = e.target.value; saveDraft(c); o.onChange(); if (key === "appName") renderChrome(); renderDock(); }, onChange: function () { render(); } }, props), hint, error);
    }
    function button(label, onClick, opts) {
      opts = opts || {};
      return h("button", { type: "button", class: "workbench-button" + (opts.class ? " " + opts.class : ""), disabled: opts.disabled, "data-key": opts.key, onClick: onClick, "aria-describedby": opts.describedby }, opts.icon && icon(opts.icon, opts.spin ? "is-spinning" : ""), h("span", null, label));
    }
    function row(name, iconName, title, sub, tone) {
      return h("button", { type: "button", class: "studio-row", "data-key": "row-" + name, onClick: function () { go(name); } }, icon(iconName, "ic-md"), h("span", null, h("b", null, title), h("small", { class: tone ? "is-" + tone : "" }, sub)), icon("chevron-right"));
    }
    function note(tone, children) { return h("div", { class: "studio-note is-" + tone, role: tone === "error" ? "alert" : null }, icon(tone === "error" ? "circle-x" : tone === "warn" ? "alert" : "circle-check"), h("div", null, children)); }
    function badge(state) {
      return h("span", { class: "studio-state is-" + state.state }, icon(STATE_ICON[state.state], STATE_ICON[state.state] === "loader" ? "is-spinning" : ""), state.label);
    }
    function commitLine(sha, message) { return [h("a", { class: "mono", href: "https://github.com/" + project.repo + "/commit/" + sha, target: "_blank", rel: "noopener noreferrer", "aria-label": "Commit " + sha.slice(0, 7) + " on GitHub" }, sha.slice(0, 7)), " ", h("span", { class: "studio-commit" }, message)]; }

    /* ---------- Optional first-run setup ---------- */
    var questions = ["Which project do you want to build?", "Where should it run?", "What are you doing?", "Make it yours", "Review your app"];
    var intents = [
      ["new", "New app", "Prepare a first release."],
      ["update", "Update an existing app", "Keep the same store identity."],
      ["test", "Just testing", "Build test files without store uploads."]
    ];
    var setupActions = h("div", { class: "setup-actions" });
    $("studioNative").after(setupActions);
    function rememberStep() {
      o.saveSetup({ step: setupStep, repo: project.repo || o.lastRepo() });
    }
    function showStep(n) {
      setupStep = n; focusStep = true; ui.picking = false; ui.query = "";
      rememberStep();
      go("setup", true);
    }
    function exitSetup() { go("project"); }
    function setupField(key, label, value, hint, error) {
      return field(key, label, value, {
        maxlength: key === "appName" ? 80 : key === "storeVersion" ? 17 : 120,
        mono: key !== "appName",
        onInput: function (e) {
          saveDraft({[key]:e.target.value.trimStart()});
          render(); o.onChange();
        }
      }, hint, error);
    }
    function setupIdentity(s, next, conflicts, versionError) {
      var saved = draft(), d = project.detected;
      return [
        h("div", { class:"setup-intents", role:"radiogroup", "aria-labelledby":"workbenchHeading" }, intents.map(function (item) {
          return h("label", null,
            h("input", { type:"radio", name:"intent", "data-key":"intent-"+item[0], checked:saved.intent === item[0],
              onChange:function () {
                var change = {intent:item[0]};
                if (item[0] !== "test") change.appKind = item[0] === "update" ? "existing" : "new";
                saveDraft(change);
                render(); o.onChange();
              } }),
            h("span", null, h("b", null, item[1]), h("small", null, item[2])));
        })),
        saved.intent === "update" && s.platforms.map(function (p) {
          var last = R.lastFor(project.releases,p), native = d[p];
          var id = (native && native.appId) || (last && last.meta.appId);
          var build = next[p] - 1;
          return (id || build) && h("p", {class:"studio-hint"}, R.PLATFORM[p].name + ": " +
            [id, build && "previous build " + build].filter(Boolean).join(" · "));
        }),
        saved.intent && setupField("appId", s.platforms.length === 2 ? "App ID for both stores" : s.platforms[0] === "android" ? "Package name" : "Bundle ID",
          s.appId, saved.intent === "update" ? "Match your store listing exactly. For different IDs, build one platform at a time." :
            s.known ? "From the native project or a previous build." : "Suggested from your project. You can change it before release.",
          problems().appId),
        saved.intent === "update" && setupField("storeVersion", "Current store version", next.version,
          "Check this against the store. You can set a higher version at build review.", versionError),
        conflicts.map(function (problem) { return note("error", problem.message); })
      ];
    }
    function setupView() {
      var ready = project.detected && project.loaded && !project.scanning && !project.scanError;
      var n = connected() && ready ? setupStep : 1;
      var main = { class:"workbench-primary", key:"setup-next" };
      var content = [], actions = [], blocked = false;
      var hint = function (text) { return h("p", {class:"studio-lead"}, text); };
      var skip = button(n === 5 ? "Skip for now" : "Skip setup", exitSetup, {key:"setup-skip", class:"is-quiet"});
      var progress = h("div", {class:"setup-progress","data-step":n},
        h("span", null, "Step " + n + " of 5"), skip,
        h("div", {"aria-hidden":"true"}, questions.map(function (_,i) { return h("i", {class:i<n?"filled":""}); })));
      if (n > 1) actions.push(button("Back", function () { showStep(n-1); }, {class:"is-quiet",icon:"arrow-left",key:"setup-back"}));
      if (n === 1) {
        if (!connected()) {
          var again = account.expired || o.signedIn();
          content.push(hint(again ? "Reconnect to GitHub to pick up where you left off." : "Connect GitHub and choose a repository to see your app on a phone."),
            button(again ? "Reconnect GitHub" : "Connect GitHub", function () {
              rememberStep();
              o.signIn().catch(function (e) { account.reposError = failText(e); render(); });
            }, {class:"workbench-primary is-wide",icon:"github",key:"connect"}),
            account.reposError && note("error", account.reposError),
            h("p",{class:"studio-safety studio-hint"}, icon("shield"), "Nothing is written to GitHub until you confirm a build."));
        } else if (!project.repo || ui.picking) {
          content.push(repoPicker(), account.reposError && button("Retry",loadRepos,{key:"retry-repos"}));
        } else {
          content.push(h("div", {class:"studio-input is-static"}, icon("github"), mono(project.repo),
            button("Change", function () { ui.picking = true; render(); $("sf-repo").focus(); }, {class:"is-small is-quiet",key:"repo-change"})),
            accessLine(), project.access && branchField());
          var error = project.scanError || project.releasesError;
          if (error) content.push(note("error", error));
          if (error || project.accessError) content.push(button("Retry", function () { openProject(project.repo); }, {key:"setup-retry"}));
          else if (!ready) content.push(hint("Reading your project and checking previous builds…"));
          if (ready) content.push(hint("The preview runs separately. If it can’t load, you can still prepare a build."));
          main.disabled = !ready || !!error;
          actions.push(button("Continue",function () { showStep(2); },main));
        }
      } else if (n === 2) {
        content.push(hint("Choose one or both mobile platforms."), platformPicker(), nativeView());
        blocked = !settings().platforms.length;
      } else {
        var s = settings(), saved = draft(), bad = problems();
        var next = NativizeSetup.numbers(R, project.detected, project.releases, saved);
        var versions = R.versionProblems(next, s.platforms, project.detected, project.releases);
        var conflicts = R.identityProblems(s, project.detected, project.releases);
        if (n === 3) {
          content.push(setupIdentity(s,next,conflicts,versions.version));
          blocked = !saved.intent || bad.appId || versions.version || conflicts.length;
        } else if (n === 4) {
          content.push(setupField("appName","App name",s.appName,"This appears under your app icon.",bad.appName),
            h("h2",null,"Icon and splash screen"),
            hint(planAllowsIcon() ? "Optional. Choose one logo for both. Re-select it if you reload before building." : "Use the default artwork or add your own on a paid plan."));
          blocked = bad.appName;
        } else {
          function edit(label,value,step) {
            return h("button",{type:"button","data-key":"edit-"+step+"-"+label, onClick:function () { showStep(step); }},
              h("span",null,label), h("b",null,value), icon("chevron-right"));
          }
          var intent = intents.find(function (item) { return item[0] === saved.intent; });
          content.push(h("div",{class:"setup-summary"},
            edit("Project",project.repo + " · " + project.branch,1),
            edit("Platforms",R.joinNames(s.platforms) + (s.desktop ? ", Mac and Windows" : ""),2),
            edit("Release",intent ? intent[1] : "Choose release type",3),
            edit("App ID",s.appId || "Missing",3),
            edit("Version",[next.version].concat(s.platforms.map(function (p) {return R.PLATFORM[p].name+" "+next[p];})).join(" · "),3),
            edit("App name",s.appName,4)));
          var issues = Object.values(bad).concat(Object.values(versions), conflicts.map(function (p) { return p.message; }),
            o.nativeProblem(), !project.access.canWrite && "Choose a repository with write access.",
            project.releasesError, !intent && "Choose a release type.").filter(Boolean);
          blocked = issues.length > 0;
          content.push(issues.map(function (message) { return note("error",message); }),
            hint(blocked ? "Edit a row above or open Studio to fix build settings." : "Next, confirm the build details in Studio. Nothing starts yet."));
          actions.push(button("Build my app",startReview,{key:"setup-build",class:"workbench-primary",disabled:blocked}),
            button("Customize in Studio",exitSetup,{key:"setup-customize",class:"is-quiet"}));
        }
      }
      if (n > 1 && n < 5) {
        main.disabled = !!blocked;
        actions.push(button("Continue",function () { showStep(n+1); },main));
      }
      paint(setupActions,actions);
      return [progress,h("h2",{tabindex:"-1",class:"setup-question","data-key":"question"},questions[n-1]),content];
    }

    /* ---------- Project view ---------- */
    function connectView() {
      var again = account.expired || (o.signedIn() && !token());
      return [
        h("p", { class: "studio-lead" }, again ? "GitHub access ended for this tab. Reconnect to see your project and builds." : "Choose a GitHub project to build for iOS and Android."),
        button(again ? "Reconnect GitHub" : "Connect GitHub", function () { o.signIn().catch(function () {}); }, { class: "workbench-primary is-wide is-desktop-only", icon: "github", key: "connect" }),
        h("p", { class: "studio-hint studio-safety" }, icon("shield"), "You’ll review changes before anything is written to GitHub."),
        h("div", { class: "studio-try" },
          h("h2", null, "Just trying it out?"),
          h("p", { class: "studio-hint" }, "Preview a published site without signing in."),
          button("Enter a website URL", function () {
            document.body.dataset.pane = "preview"; renderPane(); $("workbenchUrl").focus(); $("workbenchUrl").select();
          }, { icon:"link", key:"focus-url", class:"is-wide" })),
        migrationRow()
      ];
    }
    // Phones have no room for this link in the header.
    function migrationRow() {
      return h("a", { class: "studio-row is-mobile-only", href: "/migration/" }, icon("transfer", "ic-md"), h("span", null, h("b", null, "App migration"), h("small", null, "Move a Lovable Cloud backend to your Supabase")), icon("arrow-up-right"));
    }
    function repoPicker() {
      var query = ui.query.trim(), pasted = "";
      try { var parts = GitHub.splitRepo(query); pasted = parts.owner + "/" + parts.repo; } catch (_e) {}
      var rows = (account.repos || []).filter(function (r) { return r.repo.toLowerCase().indexOf((pasted || query).toLowerCase()) !== -1; });
      var known = rows.some(function (r) { return r.repo.toLowerCase() === pasted.toLowerCase(); });
      var choose = function (repo) { return function () { openProject(repo); }; };
      var keys = function (e) {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        var items = Array.from(view.querySelectorAll(".studio-repos button")), at = items.indexOf(document.activeElement), next = items[at + (e.key === "ArrowDown" ? 1 : -1)];
        e.preventDefault(); (next || (e.key === "ArrowUp" ? view.querySelector("#sf-repo") : null) || document.activeElement).focus();
      };
      return h("div", { class: "studio-picker", onKeyDown: keys },
        h("form", { class: "studio-field", onSubmit: function (e) { e.preventDefault(); openProject(pasted || (rows[0] && rows.length === 1 ? rows[0].repo : query)); } },
          h("label", { for: "sf-repo" }, "GitHub repository"),
          h("div", { class: "studio-input" }, icon("search"), h("input", { id: "sf-repo", "data-key": "repo-search", type: "text", value: ui.query, placeholder: "Search, or paste a GitHub URL", maxlength: "200", spellcheck: "false", autocomplete: "off", "aria-describedby": account.reposError ? "sf-repo-e" : null, "aria-invalid": account.reposError ? "true" : null, onInput: function (e) { ui.query = e.target.value; account.reposError = ""; render(); } })),
          account.reposError && h("p", { class: "studio-error", id: "sf-repo-e", role: "alert" }, account.reposError)),
        h("ul", { class: "studio-repos", "aria-label": "Repositories" },
          pasted && !known && h("li", null, h("button", { type: "button", "data-key": "use-pasted", onClick: choose(pasted) }, h("b", null, "Use " + pasted))),
          rows.slice(0, 30).map(function (r) {
            return h("li", null, h("button", { type: "button", "data-key": "repo-" + r.repo, onClick: choose(r.repo) }, h("b", null, r.repo), h("small", null, [r.isPrivate && "Private", r.archived ? "Archived" : !r.canWrite && "Read only"].filter(Boolean).join(", "))));
          })),
        !account.repos && !account.reposError && h("p", { class: "studio-hint" }, "Loading your repositories…"),
        account.repos && !rows.length && !pasted && h("p", { class: "studio-hint" }, "No match in your 100 most recently updated repositories. Paste the full GitHub URL to use another one."),
        project.repo && button("Cancel", function () { ui.picking = false; ui.query = ""; render(); }, { class: "is-quiet", key: "repo-cancel" }));
    }
    function accessLine() {
      if (project.accessError) return h("p", { class: "studio-access is-failed", role: "alert" }, icon("circle-x"), h("span", null, project.accessError));
      var a = project.access;
      if (!a) return h("p", { class: "studio-access" }, "Checking access…");
      if (a.canWrite) return h("p", { class: "studio-access is-ok" }, icon("circle-check"), h("span", null, "Can read and write", a.isPrivate ? ", private" : ""));
      return h("p", { class: "studio-access is-warn", role: "alert" }, icon("alert"), h("span", null, a.archived ? "Can read. This repo is archived, so Nativize can’t write to it." : "Can read, can’t write. Ask the owner for write access to build."));
    }
    function branchField() {
      var names = (project.branches || []).slice(), def = project.access.defaultBranch;
      if (names.indexOf(project.branch) < 0) names.unshift(project.branch);
      names.sort(function (a, b) { return a === def ? -1 : b === def ? 1 : a.localeCompare(b); });
      return h("div", { class: "studio-field" }, h("label", { for: "sf-branch" }, "Branch to build"),
        h("div", { class: "studio-input" }, icon("branch"), h("select", { id: "sf-branch", class: "mono", "data-key": "branch", onChange: function (e) { project.branch = e.target.value; project.detected = null; project.tip = null; saveDraft({ branch: e.target.value === def ? "" : e.target.value }); scan(); } },
          names.map(function (name) { return h("option", { value: name, selected: name === project.branch }, name + (name === def ? " (default)" : "")); })), icon("chevron-down")),
        project.tip && h("p", { class: "studio-hint studio-tip" }, commitLine(project.tip.sha, project.tip.message.split("\n")[0]), h("span", null, ago(project.tip.date))));
    }
    function platformPicker() {
      var s = settings(), error = ui.missingShown && problems().platforms;
      return h("fieldset", { class: "studio-field" + (error ? " has-error" : "") }, h("legend", null, "Build for"),
        h("div", { class: "studio-choices" }, R.MOBILE.map(function (p) {
          var reason = project.detected && project.detected.blocked[p], locked = !planAllows(p), on = s.platforms.indexOf(p) !== -1;
          return h("label", { class: "studio-choice" + (on ? " is-on" : "") + (locked || reason ? " is-off" : "") },
            h("input", { type: "checkbox", "data-key": "platform-" + p, checked: on, disabled: locked || !!reason, onChange: function (e) {
              saveDraft({ platforms: R.MOBILE.filter(function (x) { return x === p ? e.target.checked : s.platforms.indexOf(x) !== -1; }) }); render(); o.onChange();
            } }), icon(locked ? "lock" : p === "ios" ? "iphone" : "android"), h("span", null, R.PLATFORM[p].name));
        })),
        !planAllows("android") && h("p", { class: "studio-hint" }, "Android needs a paid plan. ", h("a", { class: "studio-link", href: "/pricing/" }, "See plans")),
        R.MOBILE.map(function (p) { var reason = project.detected && project.detected.blocked[p]; return reason && planAllows(p) && h("p", { class: "studio-hint" }, R.PLATFORM[p].name + ": " + reason); }),
        error && h("p", { class: "studio-error" }, error));
    }
    function identity() {
      var s = settings(), error = ui.missingShown ? problems() : {};
      var label = s.platforms.length === 2 ? "App ID (bundle ID and package name)" : s.platforms[0] === "android" ? "Package name" : "Bundle ID";
      if (s.known) return (ui.editing || problems().appId) && draftField("appId", label, { mono: true, maxlength: "120" }, "Stores use this ID to recognize your app. Only change it if it’s wrong.");
      return [
        h("fieldset", { class: "studio-field" + (error.appKind ? " has-error" : "") }, h("legend", null, "Is this app already on TestFlight, the App Store or Google Play?"),
          h("div", { class: "studio-choices" }, [["new", "New app"], ["existing", "Existing app"]].map(function (pair) {
            return h("label", { class: "studio-choice" + (s.appKind === pair[0] ? " is-on" : "") }, h("input", { type: "radio", name: "sf-kind", "data-key": "kind-" + pair[0], checked: s.appKind === pair[0], onChange: function () { saveDraft({ appKind: pair[0], intent: draft().intent === "test" ? "test" : "", appId: "" }); render(); o.onChange(); } }), h("span", null, pair[1]));
          })), error.appKind && h("p", { class: "studio-error" }, error.appKind)),
        s.appKind && draftField("appId", label, { mono: true, maxlength: "120", placeholder: "com.example.myapp" }, s.appKind === "new" ? "Suggested from your repo. It can’t change after your first store upload." : "Copy it exactly from App Store Connect or Play Console, so this updates the same app.")
      ];
    }
    function detectedCard() {
      var d = project.detected, s = settings(), bad = problems();
      var edit = ui.editing || bad.webDir || bad.buildCommand;
      var expanded = !!(edit || ui.showBuildSettings || d.problems.length);
      var native = R.MOBILE.filter(function (p) { return d[p]; }), items = [
        ["Build", s.buildCommand], ["Framework", d.framework], ["Output", s.webDir],
        ["App ID", s.known ? s.appId : ""],
        ["Native app", native.length ? native.map(function (p) { return R.PLATFORM[p].name + " " + (d[p].version || "") + (d[p].build ? " (" + d[p].build + ")" : ""); }).join(", ") : "None yet"],
        ["Workflow", project.releases.length ? "Nativize, used before" : d.nativizeWorkflows.length ? "Nativize, on this branch" : "None from Nativize"]
      ];
      return h("section", { class: "studio-found", "aria-label": "Build settings" },
        h("div", { class: "studio-found-head" },
          edit || d.problems.length ? h("h2", null, "Build settings") :
            h("button", { type:"button", class:"studio-found-toggle", "data-key":"build-settings", "aria-expanded":String(expanded),
              onClick:function () { ui.showBuildSettings = !expanded; render(); } },
              "Build settings", h("span", null, d.framework || "Detected"), icon("chevron-down")),
          expanded && !(edit && !ui.editing) && button(ui.editing ? "Done" : "Edit", function () { ui.editing = !ui.editing; render(); }, { class:"is-quiet is-small", key:"edit-found" })),
        d.problems.map(function (p) { return note("warn", p); }),
        edit ? [draftField("buildCommand", "Build command", { mono: true, maxlength: "120", placeholder: "npm run build" }), draftField("webDir", "Output folder", { mono: true, maxlength: "120", placeholder: "dist" }, "The folder your build creates, with index.html inside.")] :
          expanded && h("dl", null, items.filter(function (i) { return i[1]; }).map(function (i) { return h("div", null, h("dt", null, i[0]), h("dd", { class: /Build|Output|App ID/.test(i[0]) ? "mono" : "" }, i[1])); })));
    }
    function projectView() {
      if (!connected()) return connectView();
      if (!project.repo || ui.picking) return [repoPicker(), signedInLine()];
      var ready = project.access && project.detected, active = latest();
      return [
        h("div", { class: "studio-field" }, h("span", { class: "studio-label" }, "GitHub repository"),
          h("div", { class: "studio-input is-static" }, icon("github"), h("span", { class: "mono" }, project.repo), button("Change", function () { ui.picking = true; ui.query = ""; render(); view.querySelector("#sf-repo").focus(); }, { class: "is-quiet is-small", key: "repo-change" })),
          accessLine()),
        project.access && branchField(),
        project.scanError && note("error", [project.scanError, h("div", null, button("Check again", scan, { class: "is-small", key: "rescan" }))]),
        project.scanning && !project.detected && h("p", { class: "studio-hint" }, "Reading your project’s settings…"),
        ready && draftField("appName", "App name", { maxlength: "80", placeholder: "The name under the icon" }),
        ready && platformPicker(), ready && identity(), ready && detectedCard(),

        h("nav", { class: "studio-rows", "aria-label": "Project settings" },
          row("releases", "packages", "Releases", active ? "Last: " + active.meta.version + ", " + states(active).map(function (s) { return R.PLATFORM[s.platform].name + " " + s.label.toLowerCase(); }).join(", ") : project.loaded ? "No native builds yet" : project.releasesError ? "Couldn’t load" : "Loading…", failures(active).length ? "failed" : ""),
          row("native", "sliders", "Native settings", "Icon, permissions, push, sign-in"),
          row("store", "shield", "Store setup", "Signing, store records, privacy"),
          row("account", "card", "Account & plan", plan().name + ", " + plan().apps + (plan().apps === 1 ? " app" : " apps") + (plan().platforms.length === 1 ? ", iOS only" : "")),
          migrationRow())
      ];
    }
    function nativeView() {
      if (!project.repo) return [];
      return [h("label", { class: "studio-check studio-desktop" }, h("input", { type: "checkbox", "data-key": "desktop", checked: settings().desktop, disabled: !planAllows("mac"), onChange: function (e) { saveDraft({ desktop: e.target.checked }); render(); o.onChange(); } }), h("span", null, h("b", null, "Also build Mac and Windows apps"), h("small", null, planAllows("mac") ? "Adds a .dmg and an .exe to each build" : "Needs a paid plan")))];
    }
    function signedInLine() {
      return h("div", { class: "studio-signed" }, h("span", { class: "studio-avatar", "aria-hidden": "true" }, (account.login[0] || "·").toUpperCase()), h("span", null, account.login ? ["Signed in to GitHub as ", h("b", null, account.login)] : "Signed in to GitHub"), button("Sign out", o.signOut, { class: "is-quiet is-small", key: "sign-out" }));
    }

    /* ---------- Review ---------- */
    function reviewView() {
      var s = settings(), req = request(), bad = reviewProblems(req), files = {}, fileError = "";
      try { files = o.generate(kitConfig(req)); } catch (e) { fileError = e.message; }
      var count = Object.keys(files).length, showNotes = req.uploads.length > 0;
      var phoneNames = NativizePhonePanel.names(req.native.phone);
      var set = function (key) { return { onInput: function (e) { review[key] = e.target.value; renderDock(); }, onChange: function () { render(); } }; };
      var line = function (term, value) { return h("div", null, h("dt", null, term), h("dd", null, value)); };
      return [
        project.startError && note("error", project.startError),
        bad.identity.map(function (p) {
          return note("error", [h("b", null, "This would be a different app"), h("p", null, p.message),
            p.appId && button("Use " + p.appId, function () { saveDraft({ appId: p.appId }); render(); o.onChange(); }, { class: "is-small", key: "fix-id" }),
            p.split && h("div", { class: "studio-inline" }, R.MOBILE.map(function (x) { return button("Build " + R.PLATFORM[x].name + " only", function () { saveDraft({ platforms: [x], appId: "" }); render(); o.onChange(); }, { class: "is-small", key: "only-" + x }); }))]);
        }),
        bad.native && note("error", [bad.native, h("div", null, button("Open native settings", function () { go("native"); }, { class: "is-small", key: "fix-native" }))]),
        fileError && !bad.any && note("error", fileError),
        h("dl", { class: "studio-facts" },
          line("Repository", h("a", { class: "mono", href: "https://github.com/" + project.repo, target: "_blank", rel: "noopener noreferrer" }, project.repo)),
          line("Builds from", [h("span", { class: "mono" }, project.branch), " at ", commitLine(req.source.sha, req.source.message)]),
          line("Writes to", [h("span", { class: "mono" }, R.BUILD_BRANCH), h("p", { class: "studio-hint" }, "A separate branch. Nothing is written to " + project.branch + ". "), h("button", { type: "button", class: "workbench-text", "data-key": "view-files", onClick: o.showFiles }, "View " + count + " files")]),
          line("App", [h("b", null, req.appName), " ", h("span", { class: "mono" }, req.appId)]),
          req.platforms.includes("ios") && line("iOS layout", req.native.iosSafeArea ? "Fit inside safe area" : "Use app layout"),
          phoneNames.length > 0 && line("Phone behavior", [phoneNames.length + " selected", h("p", { class: "studio-hint" }, phoneNames.join(", ")),
            (req.native.phone.auth || req.native.phone.links) && h("p", { class: "studio-hint" }, "Publish the association files on your domain and test a signed build."),
            req.native.phone.pushTap && h("p", { class: "studio-hint" }, "Requires Firebase registration and a device test.")]),
          project.detected.capacitor && !project.detected.capacitor.generated && files["capacitor.config.ts"] && line("Replaces", [h("span", { class: "mono" }, project.detected.capacitor.path), h("p", { class: "studio-hint" }, "Only on " + R.BUILD_BRANCH + ", because the app name, ID or folder changed. Custom plugin settings in it won’t be used.")])),
        h("div", { class: "studio-grid" }, field("version", "Version", review.version, Object.assign({ mono: true, maxlength: "17", inputmode: "decimal" }, set("version")), "", bad.versions.version),
          req.platforms.map(function (p) { return field("build-" + p, R.PLATFORM[p].name + " build", review[p], Object.assign({ mono: true, maxlength: "10", inputmode: "numeric" }, set(p)), "", bad.versions[p]); })),
        draft().intent === "test" ? note("ok", ["Just testing. Store uploads are off. ", button("Change release type", function () { showStep(3); }, {key:"change-intent", class:"is-small"})]) :
        h("fieldset", { class: "studio-field" }, h("legend", null, "When the build finishes"), req.platforms.map(function (p) {
          var can = canUpload(p), on = req.uploads.indexOf(p) !== -1;
          return h("div", { class: "studio-destination" }, icon(p === "ios" ? "iphone" : "android"), h("div", null, h("b", null, R.PLATFORM[p].name),
            can ? h("label", { class: "studio-check" }, h("input", { type: "checkbox", "data-key": "upload-" + p, checked: on, onChange: function (e) { saveDraft({ uploads: R.MOBILE.filter(function (x) { return x === p ? e.target.checked : s.uploads.indexOf(x) !== -1; }) }); render(); o.onChange(); } }), "Upload to " + R.PLATFORM[p].store)
              : h("small", null, p === "ios" ? "Download a Simulator app" + (plan().watermark ? "" : " and the Xcode project") : "Download a test APK"),
            can && !on && h("small", null, "Off: unsigned test files only."), !can && plan().storeUpload && h("small", null, "To send builds to " + R.PLATFORM[p].store + ", finish Store setup first.")));
        })),
        showNotes && field("notes", "What to test", review.notes, Object.assign({ multiline: true, maxlength: "500", rows: "3", placeholder: "What changed in this build?" }, set("notes")), "Testers see this in " + (req.uploads.length === 2 ? "TestFlight and Google Play" : R.PLATFORM[req.uploads[0]].store) + ". Optional."),
        h("p", { class: "studio-hint" }, "The build runs on GitHub Actions in your repo" + (project.access.isPrivate ? " and uses that account’s private-repo minutes" : "") + ". ", project.detected.otherWorkflows.length ? "Your own workflows that run on every push may also start. " : "", "Nativize never submits for review or publishes.")
      ];
    }

    /* ---------- Releases ---------- */
    var ARTIFACTS = [
      [/^Nativized iOS Signed$/, "ios", "Signed iOS app (.ipa)", "For TestFlight and App Store Connect"], [/^Nativized Android Signed$/, "android", "Signed Android bundle (.aab)", "For Google Play"],
      [/^Nativized iOS Preview$/, "ios", "iOS Simulator app", "Opens in Xcode’s Simulator, not on an iPhone"], [/^Nativized iOS$/, "ios", "Xcode project", "Open and sign in Xcode"],
      [/^Nativized Android$/, "android", "Test APK and Android project", "Install the .apk on an Android phone"], [/^Nativized Desktop$/, "", "Mac app (.dmg)", ""], [/^Nativized Windows$/, "", "Windows app (.exe)", ""]
    ];
    function platformBlock(release, state) {
      var spec = R.PLATFORM[state.platform], run = state.run, meta = release.meta, children = [], running = run && (run.status !== "completed" || !!project.retrying[run.id]);
      var head = h("div", { class: "studio-platform-head" }, icon(state.platform === "ios" ? "iphone" : "android"), h("b", null, spec.name, meta && meta.builds[state.platform] ? h("span", { class: "mono" }, " " + meta.builds[state.platform]) : ""), badge(state));
      if (state.active && state.state !== "failed") {
        var what = state.step || (state.state === "queued" ? "Waiting for a GitHub build machine" : state.state === "sent" ? "Waiting for GitHub to start the build" : state.state === "uploaded" ? "Waiting for " + spec.store + " to list it" : state.state === "processing" ? "Apple is processing the build" : "");
        children.push(h("p", { class: "studio-step" }, h("span", null, what), timer(state.since)));
      }
      if (state.stale) children.push(h("p", { class: "studio-hint" }, "GitHub hasn’t started this build. Check that Actions is turned on for this repo, then build again."), link("Open Actions settings", "https://github.com/" + project.repo + "/settings/actions"));
      if (state.state === "failed") {
        var why = R.diagnose(state, errorsFor(state), meta ? meta.source.branch : "");
        children.push(h("p", { class: "studio-cause" }, why.cause), why.log && h("pre", { class: "studio-log", tabindex: "0", "aria-label": "Error from the build log" }, why.log), why.fix && h("p", { class: "studio-hint" }, why.fix), why.link && link(why.link.label, why.link.url));
        var actions = [], canRetry = project.access.canWrite;
        if (why.next === "settings") actions.push(button("Change settings", function () { ui.editing = true; go("project"); }, { class: "is-small", key: "fix-settings" }));
        if (why.next === "store") actions.push(button("Open Store setup", function () { ui.storeTab = state.platform; go("store"); }, { class: "is-small", key: "fix-store-" + state.platform }));
        if (state.job && why.next !== "settings") actions.push(button("Retry " + spec.name, function () { retry(state, state.job); }, { class: "is-small", icon: "refresh", disabled: running || !canRetry, key: "retry-" + state.platform, describedby: running ? "retry-wait" : null }));
        if (state.job || run) actions.push(link("Full log", (state.job || run).url, "workbench-button is-small is-quiet"));
        children.push(h("div", { class: "studio-inline" }, actions));
        if (running) children.push(h("p", { class: "studio-hint", id: "retry-wait" }, "You can retry when the rest of this run finishes."));
      }
      if (state.checkAgain) children.push(h("p", { class: "studio-hint" }, ((project.jobErrors[state.statusJob.id] || [])[0] || {}).message || "The last store check stopped early."), h("div", { class: "studio-inline" }, button("Check again", function () { retry(state, state.statusJob); }, { class: "is-small", icon: "refresh", disabled: running, key: "check-" + state.platform })));
      if (state.state === "testing") children.push(h("p", { class: "studio-hint" }, state.platform === "ios" ? "Testers in your TestFlight groups can install it. It isn’t published." : "Your internal testers can install it. It isn’t published."));
      if (state.state === "cancelled" && state.job) children.push(h("div", { class: "studio-inline" }, button("Run again", function () { retry(state, state.job); }, { class: "is-small", icon: "refresh", disabled: running || !project.access.canWrite, key: "retry-" + state.platform })));
      return h("section", { class: "studio-platform", "aria-label": spec.name + ": " + state.label }, head, children, buildActivity(release, state), downloads(release, state.platform));
    }
    function buildActivity(release, state) {
      var steps = R.buildActivity(state);
      if (!steps.length) return null;
      var key = release.sha + "-" + state.platform;
      var expanded = activityOpen.has(key) ? activityOpen.get(key) : state.active || state.state === "failed";
      var words = { done: "Completed", running: "Running", failed: "Failed", cancelled: "Cancelled" };
      var icons = { done: "circle-check", running: "loader", failed: "circle-x", cancelled: "minus" };
      var details = h("details", { class: "studio-build-activity", open: expanded },
        h("summary", { "data-key": "activity-" + state.platform }, "Build activity"),
        h("ol", { "aria-label": "Steps reported by GitHub" }, steps.map(function (step) {
          return h("li", { class: "is-" + step.state }, icon(icons[step.state], step.state === "running" ? "is-spinning" : ""),
            h("span", null, step.name), h("span", { class: "mono" }, words[step.state]));
        })));
      // Save user interaction only; newly rendered details also emit toggle.
      details.querySelector("summary").addEventListener("click", function () { activityOpen.set(key, !details.open); });
      return details;
    }
    function downloads(release, platform) {
      var list = Object.keys(release.runs).reduce(function (all, file) { return all.concat((project.artifacts[release.runs[file].id] || {}).list || []); }, []);
      var items = ARTIFACTS.map(function (spec) { var file = list.filter(function (a) { return spec[0].test(a.name); })[0]; return file && spec[1] === platform && { file: file, label: spec[2], sub: spec[3] }; }).filter(Boolean);
      if (!items.length) return null;
      return h("ul", { class: "studio-downloads" }, items.map(function (item) {
        var locked = plan().watermark && item.file.name !== "Nativized iOS Preview", key = item.file.apiUrl;
        return h("li", null, h("span", null, h("b", null, item.label), h("small", null, item.file.expired ? "Expired. Build again to get new files." : locked ? "Needs a paid plan" : item.sub)),
          !item.file.expired && !locked && button(project.downloading === key ? "Downloading…" : "Download", function () { download(key, function () { return o.downloadArtifact(item.file, release.meta ? release.meta.appName : ""); }); }, { class: "is-small", icon: "download", disabled: !!project.downloading, key: "dl-" + item.file.name }));
      }));
    }
    function releaseTitle(release) {
      if (!release.meta) return "Build from " + release.branch;
      var numbers = release.meta.platforms.map(function (p) { return release.meta.builds[p]; });
      return release.meta.version + " (" + numbers.filter(function (n, i) { return numbers.indexOf(n) === i; }).join(", ") + ")";
    }
    function releaseDetail(release) {
      var meta = release.meta, all = states(release), bad = all.filter(function (s) { return s.state === "failed" && s.job; }), run = bad[0] && bad[0].run;
      var sameRun = bad.length === 2 && bad[0].run.id === bad[1].run.id && run.status === "completed";
      return h("article", { class: "studio-release" },
        h("header", null, h("h2", null, releaseTitle(release)), h("span", { class: "studio-hint" }, ago(release.createdAt))),
        meta && h("p", { class: "studio-hint studio-tip" }, h("span", { class: "mono" }, meta.source.branch), commitLine(meta.source.sha, meta.source.message)),
        !meta && h("p", { class: "studio-hint" }, "Started outside Studio, so its version isn’t recorded."),
        meta && meta.notes && h("p", { class: "studio-notes" }, meta.notes),
        all.map(function (s) { return platformBlock(release, s); }),
        sameRun && release !== latest() && button("Retry iOS and Android", function () { retry(bad[0], null, true); }, { icon: "refresh", key: "retry-all", disabled: !project.access.canWrite }),
        project.retryError && note("error", project.retryError), project.downloadError && note("error", project.downloadError),
        meta && meta.desktop && downloads(release, ""),
        meta && h("div", { class: "studio-inline" },
          !plan().watermark && release === latest() && all.some(function (s) { return s.state !== "failed" && !s.active; }) && button(project.downloading === "source" ? "Downloading…" : "Download full project", function () { download("source", function () { return o.downloadProject(project.repo, R.BUILD_BRANCH, meta.appName); }); }, { class: "is-small is-quiet", icon: "download", disabled: !!project.downloading, key: "dl-source" }),
          link("Compare with " + project.access.defaultBranch, "https://github.com/" + project.repo + "/compare/" + encodeURIComponent(project.access.defaultBranch) + "..." + release.sha, "workbench-button is-small is-quiet")));
    }
    function releasesView() {
      var open = openRelease(), refreshing = project.refreshing;
      if (!project.loaded) return [project.releasesError ? note("error", [project.releasesError, h("div", null, button("Try again", refresh, { class: "is-small", key: "reload" }))]) : h("p", { class: "studio-hint" }, "Loading builds from GitHub…")];
      if (!open) return [h("p", { class: "studio-lead" }, "No native builds yet. Build for testing to get installable iOS" + (planAllows("android") ? " and Android" : "") + " files. Each build keeps its version, commit and status here.")];
      return [
        project.releasesError && note("warn", project.releasesError),
        releaseDetail(open),
        project.releases.length > 1 && h("section", { class: "studio-history", "aria-label": "Release history" }, h("h2", null, "History"), project.releases.filter(function (r) { return r !== open; }).slice(0, 30).map(function (r) {
          var list = states(r);
          return h("button", { type: "button", class: "studio-row", "data-key": "release-" + r.sha, onClick: function () { ui.selected = r.sha; scroll.scrollTop = 0; loadArtifacts(r); render(); } },
            h("span", null, h("b", null, releaseTitle(r)), h("small", null, (r.meta ? r.meta.source.branch + " " + r.meta.source.sha.slice(0, 7) + ", " : "") + ago(r.createdAt))),
            h("span", { class: "studio-mini" }, list.length ? list.map(function (s) { return h("span", { class: "studio-state is-" + s.state }, icon(STATE_ICON[s.state]), R.PLATFORM[s.platform].name, h("span", { class: "workbench-visually-hidden" }, " " + s.label)); }) : r.runs && Object.keys(r.runs).length ? "See GitHub" : ""), icon("chevron-right"));
        })),
        h("div", { class: "studio-inline" }, button(refreshing ? "Refreshing…" : "Refresh", function () { refresh(); render(); }, { class: "is-small is-quiet", icon: "refresh", disabled: refreshing, key: "refresh" }), link("All runs on GitHub", "https://github.com/" + project.repo + "/actions", "workbench-button is-small is-quiet")),
        h("p", { class: "studio-hint" }, "Testing builds only. Nativize never submits for review or publishes.")
      ];
    }

    /* ---------- Store setup ---------- */
    var STORE = {
      ios: [
        { id: "record", title: "Create the app record", text: "In App Store Connect, add an app with this bundle ID.", link: ["App Store Connect", "https://appstoreconnect.apple.com/apps"] },
        { id: "listing", title: "Prepare the store listing", text: "Screenshots, description, support URL and age rating.", link: ["Screenshot sizes", "https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/"], review: true },
        { id: "privacy", title: "Fill in App Privacy", text: "A public privacy policy URL, and what data the app and its SDKs collect.", link: ["About App Privacy", "https://developer.apple.com/app-store/app-privacy-details/"], review: true },
        { id: "access", title: "Give reviewers access", text: "A working demo account if your app has sign-in, plus contact details.", link: ["Review information", "https://developer.apple.com/app-store/review/"], review: true }
      ],
      android: [
        { id: "record", title: "Create the app in Play Console", text: "Use this package name when you upload the first bundle.", link: ["Play Console", "https://play.google.com/console"] },
        { id: "first", title: "Upload the first bundle by hand", text: "Google needs one manual upload to internal testing. Build with upload on, then download the signed .aab from Releases. The upload step of that first build will fail until this is done.", link: ["Play Console", "https://play.google.com/console"] },
        { id: "listing", title: "Prepare the store listing", text: "Icon, feature graphic, screenshots, description and content rating.", link: ["Listing assets", "https://support.google.com/googleplay/android-developer/answer/9866151"], review: true },
        { id: "privacy", title: "Fill in Data safety", text: "A public privacy policy URL, and what data the app and its SDKs collect.", link: ["About Data safety", "https://support.google.com/googleplay/android-developer/answer/10787469"], review: true },
        { id: "access", title: "Give reviewers access", text: "Under App content, add sign-in details if parts of the app need an account.", link: ["App access", "https://support.google.com/googleplay/android-developer/answer/9859455"], review: true }
      ]
    };
    function storeConfirmed(p) {
      return project.releases.some(function (r) { return r.meta && r.meta.uploads.indexOf(p) !== -1 && states(r).some(function (s) { return s.platform === p && ["uploaded", "processing", "testing"].indexOf(s.state) !== -1; }); });
    }
    function storeView() {
      var p = ui.storeTab, spec = R.PLATFORM[p], s = settings(), missing = missingSecrets(p), confirmed = storeConfirmed(p), marks = (s.marks[p] || {});
      var signing = { id: "signing", title: "Save signing and upload access", done: missing ? !missing.length : false, confirmedBy: "Saved in GitHub secrets" };
      var steps = [signing].concat(STORE[p].map(function (item) { var sure = confirmed && !item.review; return Object.assign({}, item, { done: sure || !!marks[item.id], sure: sure }); }));
      var next = steps.filter(function (x) { return !x.done; })[0], tabs = h("div", { class: "workbench-seg is-wide", role: "group", "aria-label": "Store" }, R.MOBILE.map(function (x) {
        return h("button", { type: "button", "data-key": "store-" + x, "aria-pressed": String(x === p), onClick: function () { ui.storeTab = x; ui.storeOpen = ""; project.storeMessage = null; render(); } }, icon(x === "ios" ? "iphone" : x), x === "ios" ? "TestFlight" : "Google Play");
      }));
      if (!plan().storeUpload) return [h("p", { class: "studio-lead" }, "You can build for testing without this. Uploading to TestFlight and Google Play needs a paid plan."), h("a", { class: "workbench-button workbench-primary is-wide", href: "/pricing/" }, "See plans")];
      if (project.repo && !project.access) return [h("p", { class: "studio-lead" }, project.accessError || "Checking access…")];
      if (!project.repo) return [h("p", { class: "studio-lead" }, "Choose a repository first. Signing details are saved to that repo’s encrypted GitHub secrets.")];
      return [
        h("p", { class: "studio-lead" }, "Only needed to upload. You can build for testing without it."), tabs,
        next ? h("p", { class: "studio-next" }, h("span", null, "Next"), h("b", null, next.title)) : note("ok", confirmed ? "Everything on this list is done. " + spec.store + " accepts your builds." : "Everything on this list is done. The next build can upload to " + spec.store + "."),
        h("ol", { class: "studio-steps" }, steps.map(function (item) {
          var open = ui.storeOpen ? ui.storeOpen === p + item.id : item === next, first = item.review && !steps[steps.indexOf(item) - 1].review;
          return [first && h("li", { class: "studio-steps-break" }, "Only for public review, not for testing"), h("li", { class: "studio-store-step" + (item.done ? " is-done" : "") + (item === next ? " is-next" : "") },
            h("button", { type: "button", "data-key": "step-" + item.id, "aria-expanded": String(open), onClick: function () { ui.storeOpen = open ? "none" : p + item.id; render(); } }, icon(item.done ? "circle-check" : "circle"), h("span", null, h("b", null, item.title), item.done && h("small", null, item.id === "signing" ? item.confirmedBy : item.sure ? "Confirmed by " + (p === "ios" ? "App Store Connect" : "Google Play") : "Marked done by you")), icon("chevron-down", open ? "is-up" : "")),
            open && h("div", null, item.id === "signing" ? signingForm(p, missing) : [h("p", { class: "studio-hint" }, item.text),
              (item.id === "record" || item.id === "first") && s.appId && h("p", { class: "studio-hint" }, spec.idLabel[0].toUpperCase() + spec.idLabel.slice(1) + ": ", mono(s.appId)),
              h("div", { class: "studio-inline" }, link(item.link[0], item.link[1], "workbench-button is-small"), !item.sure && button(item.done ? "Mark not done" : "Mark done", function () { var m = Object.assign({}, s.marks); m[p] = Object.assign({}, marks); m[p][item.id] = !item.done; ui.storeOpen = ""; saveDraft({ marks: m }); render(); }, { class: "is-small" + (item.done ? " is-quiet" : ""), key: "mark-" + item.id }))]))];
        }))
      ];
    }
    function signingForm(p, missing) {
      var note_ = project.storeMessage;
      if (!project.access.canWrite) return h("p", { class: "studio-hint" }, "You need write access to this repo to save signing details.");
      if (!storeForms[p]) storeForms[p] = buildSigningForm(p);
      var submit = storeForms[p].querySelector("button[type=submit]");
      submit.disabled = !!project.storeSaving; submit.textContent = project.storeSaving ? "Saving…" : "Save to GitHub";
      return [project.secretsError && note("warn", project.secretsError),
        missing && h("p", { class: "studio-hint" }, missing.length ? (missing.length === R.PLATFORM[p].secrets.length ? "Nothing is saved yet." : "Still missing: " + missing.map(secretLabel).join(", ") + ".") : "All saved. Fill in a field only to replace it."),
        note_ && note(note_.tone, note_.text), storeForms[p], h("p", { class: "studio-hint" }, "Encrypted in this browser and saved as GitHub Actions secrets. Nativize doesn’t keep a copy, and the fields clear after saving.")];
    }
    var SECRET_LABELS = { ASC_KEY_ID: "Key ID", ASC_ISSUER_ID: "Issuer ID", ASC_KEY_P8: "API key (.p8)", APPLE_TEAM_ID: "Apple team ID", ANDROID_KEYSTORE_BASE64: "Upload keystore", ANDROID_KEYSTORE_PASSWORD: "Keystore password", ANDROID_KEY_ALIAS: "Key alias", ANDROID_KEY_PASSWORD: "Key password", PLAY_SERVICE_ACCOUNT_JSON: "Play service account" };
    function secretLabel(name) { return SECRET_LABELS[name]; }
    function buildSigningForm(p) {
      var fields = p === "ios" ? [["ASC_KEY_ID", "text", "Example: ABCD123456"], ["ASC_ISSUER_ID", "text", ""], ["APPLE_TEAM_ID", "text", "On developer.apple.com, under Membership"], ["ASC_KEY_P8", "file", "The .p8 file from App Store Connect, Users and Access, Integrations", ".p8"]]
        : [["ANDROID_KEYSTORE_BASE64", "file", "The .jks or .keystore file you sign uploads with", ".jks,.keystore"], ["ANDROID_KEYSTORE_PASSWORD", "password", ""], ["ANDROID_KEY_ALIAS", "text", ""], ["ANDROID_KEY_PASSWORD", "password", ""], ["PLAY_SERVICE_ACCOUNT_JSON", "file", "The JSON key of a service account that can release to testing tracks", ".json"]];
      var form = h("form", { class: "studio-secrets", autocomplete: "off", onSubmit: function (e) { e.preventDefault(); saveSigning(p, form); } }, fields.map(function (f) {
        var id = "ss-" + f[0];
        return h("div", { class: "studio-field" }, h("label", { for: id }, SECRET_LABELS[f[0]]), h("input", { id: id, name: f[0], type: f[1], accept: f[3], maxlength: f[1] === "file" ? null : "256", autocomplete: f[1] === "password" ? "new-password" : "off", spellcheck: "false", "aria-describedby": f[2] ? id + "-h" : null }), f[2] && h("p", { class: "studio-hint", id: id + "-h" }, f[2]));
      }), h("button", { type: "submit", class: "workbench-button" }, "Save to GitHub"));
      return form;
    }
    function saveSigning(p, form) {
      if (project.storeSaving) return;
      var inputs = Array.from(form.elements).filter(function (el) { return el.name; });
      project.storeSaving = p; project.storeMessage = null; render();
      Promise.all(inputs.map(function (el) {
        if (el.type !== "file") return [el.name, el.value.trim()];
        var file = el.files[0];
        if (!file) return [el.name, ""];
        if (file.size > 180000) throw new Error(SECRET_LABELS[el.name] + " is larger than 180 KB. Check that you chose the right file.");
        return el.name === "ANDROID_KEYSTORE_BASE64" ? file.arrayBuffer().then(function (buffer) { return [el.name, btoa(Array.from(new Uint8Array(buffer), function (b) { return String.fromCharCode(b); }).join(""))]; }) : file.text().then(function (text) { return [el.name, text.trim()]; });
      })).then(guard(function (pairs) {
        var secrets = {};
        pairs.forEach(function (pair) { if (pair[1]) secrets[pair[0]] = pair[1]; });
        if (!Object.keys(secrets).length) throw new Error("Fill in at least one field to save.");
        if (secrets.ASC_KEY_P8 && !/BEGIN PRIVATE KEY/.test(secrets.ASC_KEY_P8)) throw new Error("That file isn’t an App Store Connect .p8 key.");
        if (secrets.PLAY_SERVICE_ACCOUNT_JSON) { var account_; try { account_ = JSON.parse(secrets.PLAY_SERVICE_ACCOUNT_JSON); } catch (_e) {} if (!account_ || !account_.client_email || !account_.private_key) throw new Error("That file isn’t a Google service account key."); }
        return o.saveSecrets(project.repo, secrets);
      })).then(guard(function (result) {
        form.reset(); project.storeSaving = "";
        project.secrets = (project.secrets || []).concat(result.set.filter(function (name) { return (project.secrets || []).indexOf(name) < 0; }));
        project.storeMessage = { tone: "ok", text: "Saved " + result.set.map(secretLabel).join(", ") + "." }; ui.storeOpen = p + "signing";
        if (canUpload(p)) saveDraft({ uploads: settings().uploads.concat(p).filter(function (x, i, all) { return all.indexOf(x) === i; }) });
        render(); loadSecrets();
      })).catch(guard(function (err) { project.storeSaving = ""; if (!checkToken(err)) { project.storeMessage = { tone: "error", text: failText(err) }; render(); } }));
    }

    /* ---------- Native build dock, status chip and mobile bar ---------- */
    function primary() {
      if (!connected() || ui.view === "setup") return null;
      if (ui.view === "review" && review) {
        var req = request(), bad = reviewProblems(req).any;
        return { label: project.starting ? "Starting build…" : "Confirm and build", icon: project.starting ? "loader" : "play", spin: project.starting, disabled: bad || project.starting || project.scanning, run: confirmBuild, key: "confirm" };
      }
      if (!project.repo || !project.access || ui.picking) return null;
      var last = latest(), moved = last && sourceMoved(last), bad_ = failures(last);
      if (last && building(last)) return { label: "Building…", icon: "loader", spin: true, disabled: true, key: "build" };
      var can = project.access.canWrite && project.detected && project.tip && project.loaded && !project.scanning && settings().platforms.length > 0;
      var billing = bad_.map(function (s) { return R.diagnose(s, errorsFor(s)); }).find(function (why) { return why.next === "billing"; });
      if (billing) return { label: "Open GitHub billing", href: billing.link.url, key: "billing" };
      if (bad_.length && !moved) {
        var retryable = bad_.filter(function (s) { return s.job && s.run.status === "completed" && R.diagnose(s, errorsFor(s)).next !== "settings" && R.diagnose(s, errorsFor(s)).next !== "rebuild"; });
        if (retryable.length) {
          var both = retryable.length === 2 && retryable[0].run.id === retryable[1].run.id;
          return { label: "Retry " + (both ? "both" : R.PLATFORM[retryable[0].platform].name), icon: "refresh", disabled: !can, run: function () { retry(retryable[0], retryable[0].job, both); }, key: "build", also: can };
        }
      }
      return { label: bad_.length ? "Build again" : last ? "Build update" : "Build for testing", icon: bad_.length ? "refresh" : "play", disabled: !can, run: startReview, key: "build" };
    }
    function primaryButton(action, wide) {
      var cls = "workbench-primary" + (wide ? " is-wide" : "");
      return action.href ? link(action.label, action.href, "workbench-button " + cls) :
        button(action.label, action.run, { class: cls, icon: action.icon, spin: action.spin, disabled: action.disabled, key: wide ? action.key : "bottom" });
    }
    function timeline(release) {
      var rows = [h("li", { class: "is-done" }, icon("circle-check"), h("span", null, h("b", null, "Files sent to " + R.BUILD_BRANCH), h("small", null, "From " + release.meta.source.branch + " at " + release.meta.source.sha.slice(0, 7))))];
      states(release).forEach(function (s) {
        var name = R.PLATFORM[s.platform].name, text = s.state === "failed" ? R.diagnose(s, errorsFor(s), release.meta.source.branch).cause : s.stale ? "GitHub hasn’t started it. Check that Actions is on." : s.step || "";
        rows.push(h("li", { class: "is-" + s.state }, icon(STATE_ICON[s.state], s.active && STATE_ICON[s.state] === "loader" ? "is-spinning" : ""), h("span", null, h("b", null, name + ": " + s.label.toLowerCase()), text && h("small", null, text)), timer(s.state === "sent" || s.state === "queued" ? "" : s.since, s.until)));
      });
      return h("ol", { class: "studio-timeline" + (building(release) ? "" : " is-over") }, rows);
    }
    function failedLine(bad, release, cls) {
      var causes = bad.map(function (s) { return R.diagnose(s, errorsFor(s), release.meta.source.branch).cause; });
      return h("p", { class: "studio-dock-text" + (cls ? " " + cls : "") }, h("b", null, R.joinNames(bad.map(function (s) { return s.platform; })) + ": "), causes.filter(function (c, i) { return causes.indexOf(c) === i; }).join(" "));
    }
    function renderDock() {
      var action = primary(), last = latest(), running = last && building(last), bad = failures(last), s = project.repo ? settings() : null;
      dock.hidden = !action;
      if (!action) dock.replaceChildren();
      else if (ui.view === "review") {
        var req = request();
        paint(dock, [h("div", { class: "studio-dock-head" }, h("h2", null, req.version + " for " + R.joinNames(req.platforms)), h("span", null, plan().name + " plan")), primaryButton(action, true), h("p", { class: "studio-hint", role: "status" }, project.starting ? "Writing files to " + R.BUILD_BRANCH + "…" : project.scanning ? "Reading the newest commit…" : action.disabled ? "Fix the items above to continue." : "Confirming writes to " + project.repo + " and starts the build.")]);
      } else {
        var meta = running ? timer(startedAt(last)) : bad.length ? h("span", { class: "studio-state is-failed" }, icon("circle-x"), "Failed") : s.platforms.length ? h("span", null, R.joinNames(s.platforms) + ", " + plan().name + " plan") : "";
        var runUrl = last && (Object.keys(last.runs).map(function (f) { return last.runs[f]; })[0] || {}).url;
        var head = h("div", { class: "studio-dock-head" }, h("h2", null, "Native build"), meta), foot = "";
        if (!project.access.canWrite) foot = "You need write access to this repo to build.";
        else if (running) foot = "Keep editing. The web preview isn’t affected.";
        // The Releases view already shows this run in full.
        var detailed = ui.view === "releases" && openRelease() === last;
        var body = detailed ? "" : running ? timeline(last) : bad.length && ui.view !== "project" ? failedLine(bad, last) : bad.length ? [timeline(last), failedLine(bad, last, "is-short-only")] : h("p", { class: "studio-dock-text" }, last ? ["Last build ", h("b", null, last.meta.version), ": ", states(last).map(function (x) { return R.PLATFORM[x.platform].name + " " + x.label.toLowerCase(); }).join(", "), ". ", h("button", { type: "button", class: "workbench-text", "data-key": "dock-releases", onClick: function () { go("releases"); } }, "Open release")] : ["Builds ", mono(project.branch), " on GitHub Actions. You’ll review every detail before anything is written."]);
        paint(dock, [head, body, h("div", { class: "studio-dock-actions" }, primaryButton(action, true), running && runUrl && link("View run", runUrl, "workbench-button"), bad.length > 0 && !running && !detailed && button("See why", function () { ui.selected = last.sha; go("releases"); }, { key: "see-why" })),
          action.also && h("button", { type: "button", class: "workbench-text", "data-key": "new-build", onClick: startReview }, "Start a new build instead"), foot && h("p", { class: "studio-hint" }, foot)]);
      }
      if (action) paint(bottom, [primaryButton(action, false)]);
      else if (!connected()) paint(bottom, [button(account.expired || o.signedIn() ? "Reconnect GitHub" : "Connect GitHub", function () { o.signIn().catch(function () {}); }, { class: "workbench-primary", icon: "github", key: "bottom" })]);
      else paint(bottom, []);
      strip.hidden = !running;
      if (running) {
        var now = states(last).filter(function (x) { return x.active; })[0];
        paint(strip, [icon("loader", "is-spinning"), h("span", null, h("b", null, R.PLATFORM[now.platform].name + ": " + now.label.toLowerCase()), h("small", null, now.step || "Native build", " ", timer(startedAt(last)))), button("Details", function () { ui.selected = last.sha; go("releases"); }, { class: "is-small", key: "strip" })]);
      }
    }
    function renderChrome() {
      var last = latest(), running = last && building(last), bad = failures(last), chip = $("studioChip"), me = $("studioAccount");
      $("workbenchContext").hidden = !project.repo || !connected();
      if (project.repo) { $("workbenchProject").textContent = settings().appName || project.repo.split("/")[1]; $("workbenchRepo").querySelector("span").textContent = project.repo; }
      chip.hidden = !connected() || !(running || bad.length);
      chip.classList.toggle("is-failed", !running && !!bad.length);
      if (!chip.hidden) paint(chip, running ? [icon("loader", "is-spinning"), h("span", null, "Native build running"), timer(startedAt(last))] : [icon("circle-x"), h("span", null, "Last native build failed")]);
      me.hidden = !connected();
      paint(me, [h("span", { class: "studio-avatar", "aria-hidden": "true" }, (account.login[0] || "·").toUpperCase()), h("span", { class: "studio-login" }, account.login || "Account"), icon("chevron-down")]);
      me.setAttribute("aria-label", "Account and plan" + (account.login ? ", signed in as " + account.login : ""));
    }
    function renderPane() {
      Array.prototype.forEach.call(document.querySelectorAll(".studio-bottom [data-pane]"), function (b) { b.setAttribute("aria-pressed", String(b.dataset.pane === document.body.dataset.pane)); });
    }
    var drawer = $("studioToolsDrawer"), toolButton = $("studioOpenTools"), releaseChecks = $("studioTools");
    var phonePanel = NativizePhonePanel.mount(phoneState, function (phone) {
      saveDraft({ phone: phone });
      render(); o.onChange();
      $("studioNotice").textContent = "Phone behavior saved for the next build.";
    });
    function placeReleaseChecks() {
      var inStore = ui.view === "store";
      $("studioChecksSlot").hidden = !inStore || !drawer.hidden;
      $("studioReleaseToolsTitle").hidden = drawer.hidden;
      if (drawer.hidden) {
        if (releaseChecks.parentNode !== $("studioChecksSlot")) $("studioChecksSlot").append(releaseChecks);
      } else if (releaseChecks.parentNode !== $("studioDrawerChecks")) $("studioDrawerChecks").append(releaseChecks);
    }
    function toggleTools(open, returnFocus) {
      if (!open) phonePanel.close(false);
      drawer.hidden = !open;
      toolButton.setAttribute("aria-expanded", String(open));
      placeReleaseChecks();
      if (open) $("studioCloseTools").focus();
      else if (returnFocus) toolButton.focus();
    }
    function render() {
      if (o.layoutChanged) o.layoutChanged(connected() && project.repo ? safeAreaEnabled() : null, project.starting);
      if (!connected() && ui.view !== "account" && ui.view !== "native" && ui.view !== "setup") ui.view = "project";
      var busy = !!(project.starting || activeRelease());
      $("studioQuickSetup").disabled = busy;
      if (ui.view === "setup" && busy) ui.view = "project";
      if (ui.view === "review" && !review) ui.view = "project";
      var name = ui.view;
      var setup = name === "setup";
      document.body.classList.toggle("setup-open",setup);
      document.body.classList.toggle("setup-start",setup && (!connected() || !project.repo));
      $("workbenchHeading").textContent = setup ? "Quick Setup" : name === "project" && !connected() ? "Build your app" : TITLES[name];
      $("studioBack").hidden = setup || name === "project";
      var ready = project.repo && project.access;
      if (setup) {
        var previous = view.querySelector(".setup-progress");
        paint(view,setupView());
        if (focusStep || !previous || previous.dataset.step !== view.querySelector(".setup-progress").dataset.step) {
          focusStep = false;
          scroll.scrollTop = 0;
          view.querySelector(".setup-question").focus({preventScroll:true});
        }
      }
      else if ((name === "releases" || name === "review") && !ready) paint(view, [h("p", { class: "studio-lead" }, project.accessError || (project.repo ? "Checking access…" : "Choose a repository first."))]);
      else paint(view, name === "project" ? projectView() : name === "review" ? reviewView() : name === "releases" ? releasesView() : name === "store" ? storeView() : name === "native" ? nativeView() : []);
      var branding = setup && !!view.querySelector('[data-step="4"]') && planAllowsIcon();
      setupActions.hidden = !setup;
      o.brandingOnly(branding);
      $("studioNative").hidden = name !== "native" && !branding; $("planBar").hidden = name !== "account"; placeReleaseChecks();
      if (name === "account" && connected()) { $("studioSigned").hidden = false; $("studioSigned").replaceChildren.apply($("studioSigned"), Array.from(signedInLine().childNodes)); }
      renderDock(); renderChrome(); renderPane(); phonePanel.refresh();
      var announcement = $("studioAnnounce"), status = statusText();
      if (announcement.textContent !== status) announcement.textContent = status;
    }

    /* ---------- Wiring ---------- */
    $("studioBack").addEventListener("click", function () { if (ui.view === "review" && project.starting) return; review = null; go("project"); });
    $("studioChip").addEventListener("click", function () { ui.selected = ""; go("releases"); });
    $("studioAccount").addEventListener("click", function () { go("account"); });
    toolButton.addEventListener("click", function () { toggleTools(drawer.hidden, true); });
    $("studioCloseTools").addEventListener("click", function () { toggleTools(false, true); });
    $("studioQuickSetup").addEventListener("click", function () {
      toggleTools(false, false);
      if (ui.view === "setup") showStep(setupStep);
      else showStep(1);
    });
    $("studioBuildFiles").addEventListener("click", function () {
      toggleTools(false, true);
      o.showFiles();
    });
    document.addEventListener("pointerdown", function (event) {
      if (!drawer.hidden && !drawer.contains(event.target) && !toolButton.contains(event.target)) toggleTools(false, false);
    });
    document.addEventListener("keydown", function (event) {
      if (!drawer.hidden && event.key === "Escape") { event.preventDefault(); toggleTools(false, true); }
    });
    Array.prototype.forEach.call(document.querySelectorAll(".studio-bottom [data-pane]"), function (b) { b.addEventListener("click", function () { document.body.dataset.pane = b.dataset.pane; renderPane(); }); });
    window.addEventListener("studio:pane", renderPane);
    document.addEventListener("visibilitychange", function () { if (!document.hidden && project.access && connected()) refresh(); });
    setInterval(function () {
      Array.prototype.forEach.call(document.querySelectorAll("[data-since]"), function (el) { if (!el.dataset.until) el.textContent = clock(Date.now() - Number(el.dataset.since)); });
    }, 1000);

    connect();
    return {
      connect: connect, render: render, show: go,
      setSafeArea: function (enabled) {
        if (!connected() || !project.repo || project.starting) return;
        saveDraft({ iosSafeArea: enabled });
        render(); o.onChange();
      },
      nativeChanged: function (native) { saveDraft({ native: native }); render(); },
      config: function () { return project.repo && project.detected ? kitConfig(request()) : null; },
      readiness: function () { return Object.assign({}, o.nativeState(), project.repo ? settings() : {}, { githubRepo: project.repo }); }
    };
  }

  return { mount: mount };
});
