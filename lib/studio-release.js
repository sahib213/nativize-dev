/*
 * Studio release rules: what a repository contains, whether an update is the
 * same app, and what GitHub and the stores have confirmed. No DOM, no network.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NativizeRelease = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var BUILD_BRANCH = "nativize/build";
  var TRAILER = "Nativize-Release: ";
  var WORKFLOWS = ["nativize-build.yml", "nativize-release.yml"];
  var PLATFORM = {
    ios: {
      name: "iOS", store: "TestFlight", idLabel: "bundle ID", buildJob: "iOS (compile, unsigned)", uploadJob: "iOS -> TestFlight", statusJob: "TestFlight status",
      receivedStep: "App Store Connect received the build", readyStep: "TestFlight finished processing", signedStep: "Save signed iOS app", uploadStep: "Upload to TestFlight",
      secrets: ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_KEY_P8", "APPLE_TEAM_ID"]
    },
    android: {
      name: "Android", store: "Google Play internal testing", idLabel: "package name", buildJob: "Android (.apk + .aab)", uploadJob: "Android -> Play (internal)", statusJob: "Google Play status",
      receivedStep: "", readyStep: "Available on the internal testing track", signedStep: "Save signed Android bundle", uploadStep: "Upload to Google Play (internal track)",
      secrets: ["ANDROID_KEYSTORE_BASE64", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS", "ANDROID_KEY_PASSWORD", "PLAY_SERVICE_ACCOUNT_JSON"]
    }
  };
  var MOBILE = ["ios", "android"];

  function joinNames(platforms) { return platforms.map(function (p) { return PLATFORM[p].name; }).join(" and "); }

  /* ---------- Repository detection ---------- */
  function wantsFile(path) {
    return /^(?:package\.json|index\.html|angular\.json|capacitor\.config\.(?:ts|js|json)|(?:vite|next|astro|svelte|nuxt|react-router)\.config\.(?:[cm]?[jt]s))$/.test(path) ||
      /^ios\/App\/App\.xcodeproj\/project\.pbxproj$/.test(path) || /^android\/app\/build\.gradle(?:\.kts)?$/.test(path);
  }
  function json(text) { try { return JSON.parse(text) || {}; } catch (_e) { return {}; } }
  function firstMatch(text, pattern) { var m = String(text || "").match(pattern); return m ? m[1].trim() : ""; }
  function unique(list) { return list.filter(function (item, i) { return item && list.indexOf(item) === i; }); }

  var BOILERPLATE = /^(?:vite(?: \+ react)?(?: \+ ts)?|vite app|react app|lovable(?: app| generated project)?|lovable-generated-project|document|untitled|my app|home|app|index|vite[-_]react[-_]shadcn[-_]ts|vite[-_]project|my[-_]app|react[-_]app|temp|frontend|web|client)$/i;
  function cleanName(raw) {
    var name = String(raw || "").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "’").replace(/\s+/g, " ").trim().split(/ [|–—·:-] |: /)[0].trim();
    return name && name.length <= 50 && !BOILERPLATE.test(name) ? name : "";
  }
  function titleCase(slug) {
    return String(slug || "").replace(/[-_.]+/g, " ").trim().replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
  }

  function webBuild(files, pkg) {
    var scripts = pkg.scripts || {}, deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
    var script = String(scripts.build || "");
    var out = { buildCommand: "", webDir: "", framework: "", warning: "" };
    if (script) out.buildCommand = "npm run build";
    else if (deps.vite) out.buildCommand = "npx vite build";
    var config = Object.keys(files).filter(function (p) { return /^(?:vite|next|astro|svelte|nuxt)\.config\./.test(p); }).map(function (p) { return files[p]; }).join("\n");
    var flag = firstMatch(script, /--out(?:-d|D)ir[ =]["']?([A-Za-z0-9._/-]+)/);
    var server = "";
    if (deps["@tanstack/react-start"] || deps["@tanstack/start"]) server = "TanStack Start";
    else if (deps.nuxt) server = "Nuxt";
    else if (deps["@remix-run/react"] || /react-router build/.test(script)) server = "React Router";
    else if (deps["@sveltejs/kit"] && !deps["@sveltejs/adapter-static"]) server = "SvelteKit";
    if (deps.next) {
      out.framework = "Next.js";
      if (/output\s*:\s*["']export["']/.test(config)) out.webDir = "out";
      else out.warning = "Next.js needs a static export before it can run inside a native app. Add output: \"export\" to next.config, push it, then check again.";
    } else if (server) {
      out.framework = server;
      out.warning = server + " renders pages on a server by default. A native app needs a static build that contains index.html. Enter that folder if your build creates one.";
    } else if (deps["react-scripts"]) { out.framework = "Create React App"; out.webDir = "build"; }
    else if (deps.vite || /\bvite build\b/.test(script)) {
      out.framework = "Vite";
      var custom = firstMatch(config, /outDir\s*:\s*["'`]([^"'`]+)["'`]/);
      // A computed outDir or a custom root can't be read reliably, so it is asked for.
      if (custom) out.webDir = /^[A-Za-z0-9._-][A-Za-z0-9._/-]*$/.test(custom) && custom.indexOf("..") < 0 ? custom.replace(/^\.\//, "") : "";
      else out.webDir = /outDir\s*:|\broot\s*:/.test(config) ? "" : "dist";
    } else if (deps.astro) { out.framework = "Astro"; out.webDir = firstMatch(config, /outDir\s*:\s*["']\.?\/?([A-Za-z0-9._/-]+)["']/) || "dist"; }
    else if (deps["@sveltejs/kit"]) { out.framework = "SvelteKit"; out.webDir = "build"; }
    else if (deps["@vue/cli-service"] || deps.parcel) { out.framework = deps.parcel ? "Parcel" : "Vue CLI"; out.webDir = "dist"; }
    else if (deps["@angular/core"]) out.framework = "Angular";
    if (flag) out.webDir = flag.replace(/^\.\//, "");
    return out;
  }

  function capacitorConfig(files) {
    var path = ["capacitor.config.ts", "capacitor.config.js", "capacitor.config.json"].filter(function (p) { return files[p] != null; })[0];
    if (!path) return null;
    var text = files[path], data = /json$/.test(path) ? json(text) : {};
    var read = function (key) { return String(data[key] || firstMatch(text, new RegExp("\\b" + key + "[\"']?\\s*:\\s*[\"'`]([^\"'`]+)[\"'`]"))); };
    return { path: path, appId: read("appId"), appName: read("appName"), webDir: read("webDir"), generated: /Generated by Nativize/.test(text) };
  }

  function iosProject(text) {
    var ids = unique((text.match(/PRODUCT_BUNDLE_IDENTIFIER = [^;]+;/g) || []).map(function (line) { return line.slice(28, -1).trim().replace(/^"|"$/g, ""); }))
      .filter(function (id) { return id.indexOf("$") < 0; });
    // Extensions and tests extend the app's own ID: com.x.app, com.x.app.widget.
    var appIds = ids.filter(function (id) { return ids.every(function (other) { return other === id || other.indexOf(id + ".") === 0; }); });
    var number = Number(firstMatch(text, /CURRENT_PROJECT_VERSION = "?([0-9.]+)"?;/));
    return { appId: appIds[0] || "", ids: ids, version: firstMatch(text, /MARKETING_VERSION = "?([0-9.]+)"?;/), build: Number.isInteger(number) ? number : 0 };
  }
  function androidProject(text) {
    return {
      appId: firstMatch(text, /applicationId\s*=?\s*["']([^"']+)["']/), version: firstMatch(text, /versionName\s*=?\s*["']([^"']+)["']/),
      build: Number(firstMatch(text, /versionCode\s*=?\s*(\d+)/)) || 0
    };
  }

  /** What the selected commit contains. Anything unclear is left empty so Studio asks. */
  function detectProject(scan) {
    var files = scan.files || {}, paths = scan.paths || Object.keys(files);
    var has = function (path) { return paths.indexOf(path) !== -1; };
    var any = function (pattern) { return paths.filter(function (path) { return pattern.test(path); }); };
    var pkg = json(files["package.json"]), deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
    var web = webBuild(files, pkg), capacitor = capacitorConfig(files), problems = [];
    if (!has("package.json")) {
      var nested = any(/^[^/]+(?:\/[^/]+)?\/package\.json$/).filter(function (p) { return !/node_modules/.test(p); })[0];
      problems.push(nested
        ? "package.json is in " + nested.replace(/\/package\.json$/, "") + ", not at the top of the repo. Nativize builds from the top folder, so use a repo where the web app is at the top."
        : "There is no package.json on this branch, so there is no web app to build. Check the branch, or push your app first.");
    } else if (!web.buildCommand) problems.push("package.json has no build script. Add one, or enter the command that builds your web app.");
    if (web.warning && !(capacitor && capacitor.webDir)) problems.push(web.warning);

    var blocked = {};
    var iosPath = "ios/App/App.xcodeproj/project.pbxproj", androidPath = files["android/app/build.gradle"] != null ? "android/app/build.gradle" : "android/app/build.gradle.kts";
    var otherIos = any(/(?:^|\/)project\.pbxproj$/).filter(function (p) { return p !== iosPath && !/node_modules|Pods\//.test(p); });
    var capacitorAndroid = any(/^android\/capacitor\.settings\.gradle$/).length > 0;
    if (deps["react-native"] || has("pubspec.yaml")) {
      var kind = has("pubspec.yaml") ? "Flutter" : "React Native";
      blocked.ios = blocked.android = "This repo is a " + kind + " app, which is already native. Build it with " + kind + "’s own tools.";
    } else {
      if (!has(iosPath) && otherIos.length) blocked.ios = "This repo has an Xcode project that wasn’t made with Capacitor (" + otherIos[0].replace(/\/project\.pbxproj$/, "") + "). Nativize won’t replace it.";
      if (files[androidPath] != null && !capacitorAndroid) blocked.android = "This repo has an Android project that wasn’t made with Capacitor. Nativize won’t replace it.";
    }
    var ios = files[iosPath] != null ? iosProject(files[iosPath]) : null;
    var android = files[androidPath] != null && !blocked.android ? androidProject(files[androidPath]) : null;
    var workflows = any(/^\.github\/workflows\/[^/]+\.ya?ml$/).map(function (p) { return p.slice(18); });

    var name = [[capacitor && capacitor.appName, capacitor && capacitor.path], [cleanName(firstMatch(files["index.html"], /<title[^>]*>([^<]+)<\/title>/i)), "index.html"],
      [pkg.name && cleanName(pkg.name) ? titleCase(pkg.name.replace(/^@[^/]+\//, "")) : "", "package.json"], [titleCase(String(scan.repo || "").split("/")[1]), "repo name"]]
      .filter(function (pair) { return pair[0]; })[0] || ["", ""];
    return {
      appName: name[0], appNameFrom: name[1],
      buildCommand: web.buildCommand, framework: web.framework,
      webDir: (capacitor && capacitor.webDir) || web.webDir, webDirFrom: capacitor && capacitor.webDir ? capacitor.path : web.framework,
      appId: (ios && ios.appId) || (android && android.appId) || (capacitor && capacitor.appId) || "",
      capacitor: capacitor, ios: ios, android: android, blocked: blocked,
      nativizeWorkflows: workflows.filter(function (w) { return WORKFLOWS.indexOf(w) !== -1; }),
      otherWorkflows: workflows.filter(function (w) { return WORKFLOWS.indexOf(w) === -1; }),
      problems: problems
    };
  }

  /** A store-safe suggestion for a new app. Never used when an ID already exists. */
  function suggestAppId(repo, appName) {
    var part = function (text) { var s = String(text || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, ""); return s && !/^[a-z]/.test(s) ? "x" + s : s; };
    return ["com", part(String(repo || "").split("/")[0]) || "example", part(appName) || part(String(repo || "").split("/")[1]) || "app"].join(".").slice(0, 120);
  }

  /* ---------- Release metadata, stored in the build commit ---------- */
  function phoneChoices(native) {
    if (!native || !native.phone) return {};
    var tools = typeof module === "object" && module.exports ? require("./phone") : window.NativizePhone;
    return tools.clean(native.phone);
  }
  function encodeMessage(release) {
    if (release.native && release.native.phone) release = { ...release, native: { ...release.native, phone: phoneChoices(release.native) } };
    var parts = release.platforms.map(function (p) { return PLATFORM[p].name + " " + release.builds[p]; });
    // Escaped so a commit title or note can never read as [skip ci].
    var data = JSON.stringify(Object.assign({ v: 1 }, release)).replace(/\[(?=(?:skip|ci|no|actions)\b)/gi, "\\u005b");
    return "Nativize build " + release.version + " (" + parts.join(", ") + ")\n\n" + TRAILER + data;
  }

  // Anyone who can push to the repo can write this text, so every field is checked.
  function decodeMessage(message) {
    var line = String(message || "").split("\n").filter(function (l) { return l.indexOf(TRAILER) === 0; }).pop();
    if (!line) return null;
    var raw = json(line.slice(TRAILER.length));
    var text = function (value, max) { return typeof value === "string" ? value.slice(0, max) : ""; };
    var platforms = (Array.isArray(raw.platforms) ? raw.platforms : []).filter(function (p, i, all) { return PLATFORM[p] && all.indexOf(p) === i; });
    if (raw.v !== 1 || !platforms.length || !/^[A-Za-z0-9._-]{3,120}$/.test(raw.appId) || !/^\d[\d.]{0,17}$/.test(raw.version)) return null;
    var builds = {};
    platforms.forEach(function (p) { builds[p] = Number.isInteger(raw.builds && raw.builds[p]) ? raw.builds[p] : 0; });
    var source = raw.source || {}, native = raw.native || {};
    return {
      appId: raw.appId, appName: text(raw.appName, 80), version: raw.version, builds: builds, platforms: platforms,
      uploads: platforms.filter(function (p) { return Array.isArray(raw.uploads) && raw.uploads.indexOf(p) !== -1; }),
      source: { branch: text(source.branch, 200), sha: /^[0-9a-f]{40}$/.test(source.sha) ? source.sha : "", message: text(source.message, 120) },
      webDir: text(raw.webDir, 120), buildCommand: text(raw.buildCommand, 120), buildId: text(raw.buildId, 40), notes: text(raw.notes, 500), desktop: raw.desktop === true,
      native: {
        ...(native.phone ? {phone:phoneChoices(native)} : {}),
        iosSafeArea: native.iosSafeArea === true,
        enablePush: native.enablePush === true, iosHeader: native.iosHeader === true, icon: native.icon === true,
        permissions: Array.isArray(native.permissions) ? native.permissions.slice(0, 40) : [], socialAuth: native.socialAuth && typeof native.socialAuth === "object" ? native.socialAuth : {}
      }
    };
  }

  /** Newest first. One release per build commit, with both workflows' runs. */
  function releasesFromRuns(runs) {
    var bySha = {};
    (runs || []).forEach(function (run) {
      if (WORKFLOWS.indexOf(run.workflow) < 0) return;
      var release = bySha[run.sha];
      if (!release) {
        var meta = run.branch === BUILD_BRANCH ? decodeMessage(run.message) : null;
        release = bySha[run.sha] = { sha: run.sha, meta: meta, branch: run.branch, runs: {}, createdAt: run.createdAt, message: String(run.message || "").split("\n")[0] };
      }
      var current = release.runs[run.workflow];
      if (!current || Date.parse(run.createdAt) > Date.parse(current.createdAt)) release.runs[run.workflow] = run;
      if (Date.parse(run.createdAt) < Date.parse(release.createdAt)) release.createdAt = run.createdAt;
    });
    return Object.keys(bySha).map(function (sha) { return bySha[sha]; }).sort(function (a, b) { return Date.parse(b.createdAt) - Date.parse(a.createdAt); });
  }

  /* ---------- Identity and versions ---------- */
  function lastFor(releases, platform) {
    return releases.filter(function (r) { return r.meta && (!platform || r.meta.platforms.indexOf(platform) !== -1); })[0] || null;
  }

  /** Reasons this build would become a different app. Any entry stops the build. */
  function identityProblems(settings, detected, releases) {
    var found = {}, problems = [];
    var sourceOf = { ios: "Your Xcode project", android: "Your Android project" };
    settings.platforms.forEach(function (p) {
      var native = detected && detected[p], last = lastFor(releases, p);
      if (native && native.appId) found[p] = { id: native.appId, from: sourceOf[p] + " uses" };
      else if (p === "ios" && native && native.ids.length > 1) problems.push({ platform: p, message: "Your Xcode project has several bundle IDs (" + native.ids.join(", ") + "), and none is clearly the app’s. Set one app ID in Xcode, push it, then check again." });
      if (last) {
        if (found[p] && found[p].id !== last.meta.appId) {
          problems.push({ platform: p, message: sourceOf[p] + " uses " + found[p].id + ", but release " + last.meta.version + " (" + last.meta.builds[p] + ") used " + last.meta.appId + ". Change the native project back to " + last.meta.appId + " to update the same app." });
          found[p] = null;
        } else found[p] = found[p] || { id: last.meta.appId, from: "Release " + last.meta.version + " (" + last.meta.builds[p] + ") used" };
      }
      if (!found[p] && !problems.length && detected && detected.capacitor && detected.capacitor.appId) found[p] = { id: detected.capacitor.appId, from: detected.capacitor.path + " uses" };
    });
    if (problems.length) return problems;
    var known = settings.platforms.filter(function (p) { return found[p]; });
    if (known.length === 2 && found.ios.id !== found.android.id) {
      return [{ message: "Your iOS app is " + found.ios.id + " and your Android app is " + found.android.id + ". Build one platform at a time so each update goes to the right app.", split: true }];
    }
    var mismatch = known.filter(function (p) { return found[p].id !== settings.appId; })[0];
    if (!mismatch) return [];
    return [{
      platform: mismatch, appId: found[mismatch].id,
      message: found[mismatch].from + " " + found[mismatch].id + ", but this build is set to " + (settings.appId || "no app ID") + ". Stores treat a different ID as a different app, so the build is stopped."
    }];
  }

  function compareVersions(a, b) {
    var x = String(a).split(".").map(Number), y = String(b).split(".").map(Number);
    for (var i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
    return 0;
  }
  function highestBuild(platform, detected, releases) {
    var native = detected && detected[platform];
    return releases.reduce(function (max, r) { return Math.max(max, (r.meta && r.meta.builds[platform]) || 0); }, (native && native.build) || 0);
  }
  function currentVersion(detected, releases) {
    var last = lastFor(releases), versions = [last && last.meta.version, detected && detected.ios && detected.ios.version, detected && detected.android && detected.android.version]
      .filter(function (v) { return /^\d+(?:\.\d+){0,2}$/.test(v || ""); });
    return versions.sort(compareVersions).pop() || "";
  }
  /** Next valid numbers. Build numbers always go up, even after a failed build. */
  function nextVersions(detected, releases) {
    return {
      version: currentVersion(detected, releases) || "1.0.0",
      ios: highestBuild("ios", detected, releases) + 1, android: highestBuild("android", detected, releases) + 1
    };
  }
  function versionProblems(input, platforms, detected, releases) {
    var out = {}, current = currentVersion(detected, releases);
    if (!/^\d{1,5}(?:\.\d{1,5}){0,2}$/.test(input.version)) out.version = "Use up to three numbers, such as 1.2.0.";
    else if (current && compareVersions(input.version, current) < 0) out.version = "Use " + current + " or higher. Stores don’t accept a lower version.";
    platforms.forEach(function (p) {
      var used = highestBuild(p, detected, releases), value = Number(input[p]);
      if (!/^\d+$/.test(String(input[p])) || value < 1 || value > 2100000000) out[p] = "Enter a whole number.";
      else if (value <= used) out[p] = "Use " + (used + 1) + " or higher. " + used + " is already used.";
    });
    return out;
  }

  /* ---------- Confirmed platform status ---------- */
  var LABELS = {
    sent: "Sent to GitHub", queued: "Queued", building: "Building", ready: "Build ready", uploaded: "Uploaded", processing: "Processing",
    testing: "Ready for testing", failed: "Failed", cancelled: "Cancelled"
  };
  var ACTIVE = { sent: true, queued: true, building: true };
  var FAILED = ["failure", "timed_out", "startup_failure", "action_required", "stale"];

  function findJob(jobs, name) { return (jobs || []).filter(function (job) { return job.name === name; })[0] || null; }
  function stepDone(job, name) { return !!(job && name && job.steps.some(function (s) { return s.name === name && s.conclusion === "success"; })); }
  function currentStep(job) {
    var running = job.steps.filter(function (s) { return s.status === "in_progress"; })[0];
    return running ? running.name.replace(/^Run actions\/checkout.*/, "Getting your code").replace(/^Run actions\/setup-.*/, "Setting up tools").replace(/ \([^)]*\)$/, "") : "";
  }
  function failedStep(job) {
    var step = ((job && job.steps) || []).filter(function (s) { return FAILED.indexOf(s.conclusion) !== -1; })[0];
    return step ? step.name : "";
  }

  /**
   * One platform's status, from its own jobs. `jobsByRun[run.id]` is undefined
   * until GitHub has returned that run's jobs.
   */
  function platformState(release, platform, jobsByRun) {
    var spec = PLATFORM[platform], upload = release.meta ? release.meta.uploads.indexOf(platform) !== -1 : !!release.runs["nativize-release.yml"];
    var run = release.runs[upload ? "nativize-release.yml" : "nativize-build.yml"];
    var result = function (state, extra) { return Object.assign({ platform: platform, state: state, label: LABELS[state], active: !!ACTIVE[state], upload: upload, run: run || null, step: "", since: release.createdAt }, extra); };
    if (!run) return result("sent");
    var jobs = jobsByRun[run.id], job = findJob(jobs, upload ? spec.uploadJob : spec.buildJob);
    if (!job || job.conclusion === "skipped") {
      if (run.status !== "completed") return result("queued", { since: run.startedAt });
      if (!jobs) return null;
      if (!release.meta) return null;
      return run.conclusion === "cancelled" ? result("cancelled") : result("failed", { step: "Start the build" });
    }
    var base = { job: job, since: job.startedAt || job.createdAt || run.startedAt, until: job.completedAt };
    if (job.status !== "completed") {
      if (job.status !== "in_progress") return result("queued", Object.assign(base, { since: job.createdAt || run.startedAt }));
      if (stepDone(job, spec.signedStep)) return result("ready", Object.assign(base, { active: true, step: currentStep(job) }));
      return result("building", Object.assign(base, { step: currentStep(job) }));
    }
    if (job.conclusion === "cancelled") return result("cancelled", base);
    if (job.conclusion !== "success") return result("failed", Object.assign(base, { step: failedStep(job), signed: stepDone(job, spec.signedStep) }));
    if (!upload) return result("ready", base);
    var status = findJob(jobs, spec.statusJob);
    var watching = !!status && status.status !== "completed", stopped = !!status && status.status === "completed" && status.conclusion !== "success" && status.conclusion !== "skipped";
    var after = Object.assign(base, { statusJob: status, active: watching || (!status && run.status !== "completed"), checkAgain: stopped });
    if (stepDone(status, spec.readyStep)) return result("testing", after);
    if (stepDone(status, spec.receivedStep)) return result("processing", after);
    return result("uploaded", after);
  }

  /** The store job stopped. Only Apple's own verdict counts as a failure. */
  function applyStoreVerdict(state, errors) {
    if (!state || !state.checkAgain) return state;
    var rejected = (errors || []).filter(function (e) { return /rejected the build/i.test(e.title); })[0];
    return rejected ? Object.assign({}, state, { state: "failed", label: LABELS.failed, step: "TestFlight processing", checkAgain: false, job: state.statusJob }) : state;
  }

  /* ---------- Plain-English failures ---------- */
  function diagnose(state, errors, sourceBranch) {
    var list = (errors || []).filter(function (e) { return !/^Process completed with exit code|^The process .* failed with exit code/i.test(e.message); });
    var all = list.map(function (e) { return e.title + " " + e.message; }).join("\n"), step = state.step || "";
    var named = list.filter(function (e) { return e.title && e.title !== ".github"; })[0];
    var branch = sourceBranch || "your branch";
    var answer = function (cause, fix, next, extra) { return Object.assign({ known: true, cause: cause, fix: fix, next: next || "retry" }, extra); };

    if (/recent account payments have failed|spending limit/i.test(all)) return answer("GitHub won’t start builds for this account because of a billing limit.", "Check payment and spending limits for the repository’s GitHub account or organization before retrying.", "billing", { link: { label: "GitHub billing", url: "https://github.com/settings/billing" } });
    if (/lost communication with the server|runner has received a shutdown signal|internal error occurred/i.test(all)) return answer("GitHub’s build machine stopped partway through.", "Nothing is wrong with your app. Retry this platform.");
    if (/has timed out after \d+ minutes|exceeded the maximum execution time/i.test(all)) return answer("GitHub’s build machine took too long, so the build was stopped.", "This usually comes from a slow machine, not your app. Retry this platform.");
    if (named && named.title === "Web build failed") return answer("Your web app didn’t build.", "Fix this error in your code and push it to " + branch + ". Then build again with the new commit.", "rebuild", { log: named.message });
    if (named && named.title === "Web build folder") return answer("The build finished, but the output folder has no index.html.", "Set the output folder to the one your build command creates, then build again.", "settings");
    if (/identity mismatch/i.test((named && named.title) || "")) return answer(named.message, "Correct the app ID, then build again.", "settings");
    if (/build number already used/i.test((named && named.title) || "")) return answer(named.message, "Build again and use the suggested number.", "rebuild");
    if (/status draft may be created on draft app/i.test(all)) return answer("Google Play still lists this app as a draft, so it can’t accept automatic uploads.", "Download the signed bundle and upload it once by hand in Play Console under Internal testing. Later builds can upload automatically.", "store");
    if (/signed with the wrong key|wrong certificate|fingerprint/i.test(all)) return answer("Google Play expects a different upload key from the one saved here.", "Save the original upload keystore in Store setup, or ask Google Play to reset the upload key, then retry.", "store");
    if (named && /credentials|No matching|Google Play access|Waiting for|Still processing|rejected the build|^Android version$|^i?OS project$|^Android project$/i.test(named.title)) {
      return answer(named.message, "", /credentials|access|No matching/i.test(named.title) ? "store" : "rebuild");
    }
    if (step === "Install dependencies") return answer("npm couldn’t install your project’s packages.", "Run npm install on your computer, commit package.json and package-lock.json together, then build again.", "rebuild");
    if (step === "Decode upload keystore" || step === "Build signed release bundle (.aab)") return answer("The Android bundle couldn’t be built and signed.", "Most often the keystore, alias or a password in Store setup is wrong. Save them again, then retry.", "store", { known: false });
    if (/^Archive|^Export signed|^Install App Store/.test(step)) return answer("Xcode couldn’t sign the app.", "Check that the App Store Connect key has the App Manager role, the team ID is right, and any new Apple Developer agreement is accepted. Then retry.", "store", { known: false });
    if (step === "Smoke test iOS Simulator launch") return answer("The app built, but it didn’t open in the iOS Simulator.", "Retry once. If it stops here again, the app is likely crashing at launch, and the full log has the crash details.");
    if (step === "Start the build") return answer("GitHub couldn’t start this build.", "Check that GitHub Actions is on for this repo, then retry.", "retry", { known: false });
    if (/^Set up job$/.test(step)) return answer("GitHub couldn’t prepare the build machine.", "This is usually temporary. Retry this platform.");
    return { known: false, cause: step ? "The build stopped at “" + step + "”. Nativize doesn’t recognize the cause." : "The build stopped. GitHub didn’t report which step failed.", fix: "The full log on GitHub has the exact error.", next: "retry", log: list[0] ? list[0].message.slice(0, 400) : "" };
  }

  /** Whether an existing build already covers this request (double click, reload, second tab). */
  function sameRequest(meta, request) {
    return !!meta && meta.source.sha === request.source.sha && meta.appId === request.appId && meta.version === request.version &&
      !!(meta.native && meta.native.iosSafeArea) === !!(request.native && request.native.iosSafeArea) &&
      JSON.stringify(phoneChoices(meta.native)) === JSON.stringify(phoneChoices(request.native)) &&
      request.platforms.every(function (p) { return meta.builds[p] === request.builds[p]; }) &&
      meta.platforms.slice().sort().join() === request.platforms.slice().sort().join() && meta.uploads.slice().sort().join() === request.uploads.slice().sort().join();
  }

  function buildActivity(state) {
    var jobs = [state.job, state.statusJob].filter(Boolean);
    if (jobs.length === 2 && (jobs[0] === jobs[1] || (jobs[0].id != null && jobs[0].id === jobs[1].id))) jobs.pop();
    return jobs.flatMap(function (job) {
      return (job.steps || []).flatMap(function (step) {
        var phase = step.status === "in_progress" ? "running" : step.status !== "completed" ? "" :
          step.conclusion === "success" ? "done" : step.conclusion === "cancelled" ? "cancelled" : FAILED.indexOf(step.conclusion) !== -1 ? "failed" : "";
        return phase && step.name ? [{ name: step.name, state: phase, startedAt: step.startedAt, completedAt: step.completedAt }] : [];
      });
    });
  }

  return {
    BUILD_BRANCH: BUILD_BRANCH, WORKFLOWS: WORKFLOWS, PLATFORM: PLATFORM, MOBILE: MOBILE, joinNames: joinNames,
    wantsFile: wantsFile, detectProject: detectProject, suggestAppId: suggestAppId,
    encodeMessage: encodeMessage, decodeMessage: decodeMessage, releasesFromRuns: releasesFromRuns, lastFor: lastFor,
    identityProblems: identityProblems, nextVersions: nextVersions, currentVersion: currentVersion, versionProblems: versionProblems, compareVersions: compareVersions,
    platformState: platformState, applyStoreVerdict: applyStoreVerdict, diagnose: diagnose, sameRequest: sameRequest, buildActivity: buildActivity
  };
});
