/*
 * Nativize GitHub push — dependency-free, uses fetch + the GitHub REST API.
 *
 * Commits the whole kit as ONE commit via the Git Data API (blobs are passed
 * inline through the tree endpoint, so no separate blob round-trips):
 *   1. resolve default branch + its tip commit
 *   2. create a tree (base = current tree) with all kit files
 *   3. create a commit pointing at that tree
 *   4. fast-forward the branch ref
 *
 * Token (repo scope) is passed in by the caller — it lives only in
 * chrome.storage.local and is never persisted by this module.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.NativizeGitHub = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var API = "https://api.github.com";
  var MAX_TOKEN_LENGTH = 5000;
  var MAX_FILES = 100;
  var MAX_FILE_BYTES = 250000;
  var MAX_TOTAL_BYTES = 2500000;
  var MAX_IMAGE_BYTES = 8 * 1024 * 1024 + 1; // sanitizeBase64 limit + trailing newline
  var MAX_SECRET_VALUE_BYTES = 250000;

  function authHeaders(token) {
    token = String(token || "");
    if (!token || token.length > MAX_TOKEN_LENGTH || /[\s\u0000-\u001f\u007f]/.test(token)) {
      throw new Error("GitHub token is missing or malformed.");
    }
    return {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    };
  }

  async function gh(method, url, token, body) {
    var res = await fetch(API + url, {
      method: method,
      // A cached branch tip or run list can hide an accepted build or retry.
      cache: /\/(actions|branches|git\/ref)\//.test(url) ? "no-store" : "default",
      headers: Object.assign(authHeaders(token), body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) {
      var detail = "";
      try { detail = (await res.json()).message; } catch (e) {}
      var failure = function (message) { var err = new Error(message); err.status = res.status; err.detail = detail || ""; return err; };
      // The #1 real-world failure: a repo-only token can't add/run workflow files.
      if ((res.status === 403 || res.status === 404) && /workflow/i.test(detail || "") && /scope/i.test(detail || "")) {
        throw failure("Your GitHub token is missing the 'workflow' scope, which is required to add and run " +
          "the build. Create a new token with BOTH 'repo' and 'workflow' scopes, then paste it and build again.");
      }
      throw failure("GitHub " + res.status + (detail ? " — " + detail : "") + " (" + method + " " + url + ")");
    }
    if (res.status === 204) return null;
    // Re-run endpoints answer 201 with an empty body.
    if (res.status === 201 && res.text) { var text = await res.text(); return text ? JSON.parse(text) : null; }
    return res.json();
  }

  function splitRepo(repo) {
    var cleaned = String(repo || "").trim()
      .replace(/^https?:\/\/github\.com\//, "")
      .replace(/[?#].*$/, "")
      .replace(/\.git\/?$/, "")
      .replace(/\/+$/, "");
    var parts = cleaned.split("/");
    if (cleaned.length > 140 || parts.length !== 2 || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(parts[0]) || !/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(parts[1])) {
      throw new Error("Repo must be in 'owner/repo' form.");
    }
    return { owner: parts[0], repo: parts[1] };
  }

  function byteLength(text) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(String(text)).length;
    return Buffer.byteLength(String(text));
  }

  function validateFileMap(files) {
    if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("Generated file map is invalid.");
    var paths = Object.keys(files);
    if (!paths.length || paths.length > MAX_FILES) throw new Error("Generated file set is too large.");
    var total = 0;
    paths.forEach(function (path) {
      if (!/^[A-Za-z0-9._\/-]{1,180}$/.test(path) || /(^|\/)\.\.?($|\/)/.test(path) || path.charAt(0) === "/") {
        throw new Error("Generated file path is invalid: " + path);
      }
      var size = byteLength(files[path]);
      var image = /^resources\/(?:icon|splash)\.b64\.txt$/.test(path);
      if (size > (image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) throw new Error("Generated file is too large: " + path);
      // Only these two fixed paths have their own bounded image budgets.
      if (!image) total += size;
    });
    if (total > MAX_TOTAL_BYTES) throw new Error("Generated kit is too large.");
  }

  function validateSecretName(name) {
    if (!/^[A-Z0-9_]{1,80}$/.test(name)) throw new Error("Secret name is invalid.");
  }

  /**
   * Push a { path: contents } map as a single commit.
   * @returns {Promise<{url: string, sha: string, branch: string}>}
   */
  async function pushKit(repoStr, token, files, message, opts) {
    opts = opts || {};
    var sleep = opts.sleep || defaultSleep;
    if (!token) throw new Error("A GitHub token with 'repo' + 'workflow' scopes is required.");
    validateFileMap(files);
    var r = splitRepo(repoStr);
    var base = "/repos/" + r.owner + "/" + r.repo;

    var repoInfo = await gh("GET", base, token);
    var branch = repoInfo.default_branch || "main";

    // GitHub's size estimate can be zero even when the default branch has commits.
    var tree = Object.keys(files).map(function (path) {
      return {
        path: path,
        mode: /\.sh$/.test(path) ? "100755" : "100644", // shell scripts executable
        type: "blob",
        content: String(files[path])
      };
    });

    for (var attempt = 0; attempt < 3; attempt++) {
      var ref;
      try {
        ref = await gh("GET", base + "/git/ref/heads/" + branch, token);
      } catch (e) {
        if (e.status === 404) throw new Error("Can’t read branch '" + branch + "'. Check the default branch and your repository access.");
        if (e.status !== 409 || !/empty/i.test(e.detail)) throw e;
        throw new Error("Branch '" + branch + "' has no commits yet. Sync your Lovable app to " +
          "this repo first (it needs source + a build script), then push the kit.");
      }
      var latestCommitSha = ref.object.sha;
      var latestCommit = await gh("GET", base + "/git/commits/" + latestCommitSha, token);
      var baseTreeSha = latestCommit.tree.sha;

      var newTree = await gh("POST", base + "/git/trees", token, { base_tree: baseTreeSha, tree: tree });
      var commit = await gh("POST", base + "/git/commits", token, {
        message: message || "Add Nativize native kit (Capacitor 8)",
        tree: newTree.sha,
        parents: [latestCommitSha]
      });

      try {
        await gh("PATCH", base + "/git/refs/heads/" + branch, token, { sha: commit.sha });
        return {
          sha: commit.sha,
          branch: branch,
          url: "https://github.com/" + r.owner + "/" + r.repo + "/commit/" + commit.sha
        };
      } catch (e) {
        if (!/not a fast forward|reference update failed/i.test(e.message || "") || attempt === 2) throw e;
        await sleep(700 * (attempt + 1));
      }
    }
  }

  /**
   * Trigger a workflow_dispatch run so the cloud build actually starts.
   *
   * A workflow file we JUST pushed isn't registered by GitHub for a few seconds,
   * so the first dispatch can 404 ("Workflow does not exist"). We retry with a
   * short delay so the build reliably starts instead of silently no-op'ing.
   * @param {object} [opts] { attempts, intervalMs, sleep }
   * @returns {Promise<{actionsUrl: string, ref: string}>}
   */
  async function triggerWorkflow(repoStr, token, workflowFile, ref, opts) {
    opts = opts || {};
    var sleep = opts.sleep || defaultSleep;
    var attempts = opts.attempts || 6;
    var r = splitRepo(repoStr);
    var base = "/repos/" + r.owner + "/" + r.repo;
    if (!ref) {
      var info = await gh("GET", base, token);
      ref = info.default_branch || "main";
    }
    var lastErr;
    for (var i = 0; i < attempts; i++) {
      try {
        await gh("POST", base + "/actions/workflows/" + encodeURIComponent(workflowFile) + "/dispatches",
          token, { ref: ref });
        return { ref: ref, actionsUrl: "https://github.com/" + r.owner + "/" + r.repo + "/actions" };
      } catch (e) {
        lastErr = e;
        // Only the "not registered yet" class of error is worth retrying.
        if (!/does not exist|not found|404|422/i.test(e.message || "")) throw e;
        if (i < attempts - 1) await sleep(opts.intervalMs || 4000);
      }
    }
    throw lastErr;
  }

  // Resolve the sealed-box module in either environment (Node require / browser global).
  function getSealedBox() {
    if (typeof module === "object" && module.exports) return require("./sealedbox.js");
    var g = (typeof self !== "undefined" ? self : window);
    if (!g.NativizeSealedBox) throw new Error("Sealed-box crypto not loaded (sealedbox.js).");
    return g.NativizeSealedBox;
  }

  /**
   * Encrypt and store repo-level GitHub Actions secrets.
   * @param {string} repoStr  "owner/repo"
   * @param {string} token    GitHub token with 'repo' (and Actions) scope
   * @param {Object} secrets  { SECRET_NAME: "value", ... } — empty values skipped
   * @returns {Promise<{set: string[], skipped: string[]}>}
   */
  async function setSecrets(repoStr, token, secrets) {
    if (!token) throw new Error("A GitHub token with 'repo' + 'workflow' scopes is required.");
    if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) throw new Error("Store secrets are invalid.");
    var sb = getSealedBox();
    var r = splitRepo(repoStr);
    var base = "/repos/" + r.owner + "/" + r.repo;

    // The public key used to encrypt every secret for this repo.
    var pub = await gh("GET", base + "/actions/secrets/public-key", token);

    var set = [], skipped = [];
    var names = Object.keys(secrets);
    if (names.length > 20) throw new Error("Too many store secrets.");
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      validateSecretName(name);
      var value = secrets[name];
      if (value == null || String(value) === "") { skipped.push(name); continue; }
      if (byteLength(value) > MAX_SECRET_VALUE_BYTES) throw new Error("Store secret value is too large: " + name);
      var encrypted = sb.sealBase64(String(value), pub.key);
      await gh("PUT", base + "/actions/secrets/" + encodeURIComponent(name), token, {
        encrypted_value: encrypted,
        key_id: pub.key_id
      });
      set.push(name);
    }
    return { set: set, skipped: skipped };
  }

  /**
   * Find the run created by a dispatch we just sent. There's a short lag
   * between dispatching and the run appearing, so callers poll this.
   * @returns {Promise<object|null>} the newest matching run, or null if none yet
   */
  async function findWorkflowRun(repoStr, token, workflowFile, sinceMs) {
    var r = splitRepo(repoStr);
    var base = "/repos/" + r.owner + "/" + r.repo;
    var data = await gh("GET", base + "/actions/workflows/" +
      encodeURIComponent(workflowFile) + "/runs?event=workflow_dispatch&per_page=10", token);
    var runs = (data && data.workflow_runs) || [];
    var skew = 60 * 1000; // tolerate clock skew between the browser and GitHub
    var match = null;
    for (var i = 0; i < runs.length; i++) {
      var t = Date.parse(runs[i].created_at);
      if (sinceMs && t < sinceMs - skew) continue;
      if (!match || t > Date.parse(match.created_at)) match = runs[i];
    }
    return match;
  }

  /** Fetch one run's current status/conclusion. */
  async function getRun(repoStr, token, runId) {
    var r = splitRepo(repoStr);
    return gh("GET", "/repos/" + r.owner + "/" + r.repo + "/actions/runs/" + runId, token);
  }

  /**
   * List a finished run's downloadable artifacts (the .apk / .aab / iOS app).
   * The artifact API URL needs auth; the app uses it to download directly in
   * the browser, with fallbackUrl only for debugging failed builds.
   * @returns {Promise<Array<{name, sizeBytes, downloadUrl, apiUrl, fallbackUrl}>>}
   */
  async function listArtifacts(repoStr, token, runId) {
    var r = splitRepo(repoStr);
    var base = "/repos/" + r.owner + "/" + r.repo;
    var data = await gh("GET", base + "/actions/runs/" + runId + "/artifacts", token);
    var arts = (data && data.artifacts) || [];
    var runUrl = "https://github.com/" + r.owner + "/" + r.repo + "/actions/runs/" + runId;
    return arts.map(function (a) {
      return { name: a.name, sizeBytes: a.size_in_bytes, downloadUrl: a.archive_download_url, apiUrl: a.archive_download_url, fallbackUrl: runUrl, expired: a.expired === true };
    });
  }

  /** Download a GitHub Actions artifact archive as a Blob. */
  async function downloadArtifact(artifact, token) {
    var url = artifact && (artifact.apiUrl || artifact.downloadUrl);
    if (!url) throw new Error("Artifact download URL is missing.");
    var res = await fetch(url, { headers: authHeaders(token) });
    if (!res.ok) {
      var detail = ""; try { detail = (await res.json()).message; } catch (e) {}
      throw new Error("Couldn't download the artifact (GitHub " + res.status + (detail ? " — " + detail : "") + ").");
    }
    return res.blob();
  }

  function defaultSleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

  /**
   * Dispatch a workflow and WAIT for the run to finish, reporting progress.
   * This is what turns "build started, go check Actions" into "here's your app".
   *
   * @param {object} [opts] { ref, onProgress(stage,info), sleep(ms),
   *                          intervalMs, timeoutMs }
   *   stages reported: "dispatched" | "queued" | "in_progress" | "completed"
   * @returns {Promise<{runId, runUrl, conclusion, artifacts}>}
   */
  async function buildAndWait(repoStr, token, workflowFile, opts) {
    opts = opts || {};
    var sleep = opts.sleep || defaultSleep;
    var interval = opts.intervalMs || 6000;
    var deadline = Date.now() + (opts.timeoutMs || 20 * 60 * 1000);
    var startedAt = Date.now();
    var report = function (stage, info) { if (opts.onProgress) opts.onProgress(stage, info || {}); };

    var trig = await triggerWorkflow(repoStr, token, workflowFile, opts.ref,
      { sleep: sleep, intervalMs: interval });
    report("dispatched", { actionsUrl: trig.actionsUrl });

    // 1) wait for the dispatched run to appear
    var run = null;
    while (!run) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for the build to start.");
      await sleep(interval);
      run = await findWorkflowRun(repoStr, token, workflowFile, startedAt);
      if (run) report(run.status || "queued", { runUrl: run.html_url });
    }

    // 2) poll until it completes
    while (run.status !== "completed") {
      if (Date.now() > deadline) throw new Error("Timed out waiting for the build to finish.");
      await sleep(interval);
      run = await getRun(repoStr, token, run.id);
      report(run.status, { runUrl: run.html_url });
    }

    var artifacts = [];
    try { artifacts = await listArtifacts(repoStr, token, run.id); } catch (e) { /* artifacts optional */ }
    var result = { runId: run.id, runUrl: run.html_url, conclusion: run.conclusion, artifacts: artifacts };
    report("completed", result);
    return result;
  }

  /**
   * Download the WHOLE project (src + ios + android + desktop + configs) as a
   * .zip — GitHub's repo archive. This is the full source project; the compiled
   * apps (.dmg/.exe/.apk/.aab) stay as build artifacts (a browser can't bundle
   * hundreds of MB of binaries).
   * @returns {Promise<Blob>}
   */
  // Resolve the zip module in Node (require) or the browser (global).
  function getZip() {
    if (typeof module === "object" && module.exports) return require("./zip.js");
    var g = (typeof self !== "undefined" ? self : window);
    if (!g.NativizeZip) throw new Error("Zip module not loaded (zip.js).");
    return g.NativizeZip;
  }
  function b64ToBytes(b64) {
    b64 = String(b64 || "").replace(/\s+/g, "");
    if (typeof atob === "function") {
      var bin = atob(b64), len = bin.length, bytes = new Uint8Array(len);
      for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    return new Uint8Array(Buffer.from(b64, "base64"));
  }

  /**
   * Download the WHOLE project (src + generated ios/android/desktop + configs)
   * as a .zip — built CLIENT-SIDE from the Git Trees + Blobs API.
   *
   * Why not the /zipball endpoint? It 302-redirects to codeload.github.com,
   * which sends no CORS headers AND the browser drops the Authorization header
   * on the cross-origin redirect — so a browser fetch() throws "Failed to fetch".
   * The Trees/Blobs API lives on api.github.com (CORS-enabled), so we read every
   * blob and zip it ourselves. Works for private repos too.
   * @returns {Promise<Blob>}
   */
  async function downloadRepoZip(repoStr, token, ref, onProgress) {
    var r = splitRepo(repoStr);
    var base = "/repos/" + r.owner + "/" + r.repo;
    var info = await gh("GET", base, token);
    var branch = ref || info.default_branch || "main";
    var refData = await gh("GET", base + "/git/ref/heads/" + encodeURIComponent(branch), token);
    var commit = await gh("GET", base + "/git/commits/" + refData.object.sha, token);
    var tree = await gh("GET", base + "/git/trees/" + commit.tree.sha + "?recursive=1", token);
    var blobs = (tree.tree || []).filter(function (n) { return n.type === "blob"; });
    if (!blobs.length) throw new Error("That repo has no files to download yet — connect your app's source first.");

    var files = {};
    var prefix = r.repo + "/"; // GitHub archives nest everything under a top folder
    var done = 0, queue = blobs.slice();
    async function fetchBlob(node) {
      var blob = await gh("GET", base + "/git/blobs/" + encodeURIComponent(node.sha), token);
      files[prefix + node.path] = blob.encoding === "base64"
        ? b64ToBytes(blob.content)
        : String(blob.content == null ? "" : blob.content);
      done++;
      if (onProgress) onProgress({ done: done, total: blobs.length });
    }
    async function worker() { while (queue.length) { await fetchBlob(queue.shift()); } }
    var pool = [];
    for (var w = 0; w < Math.min(8, blobs.length); w++) pool.push(worker());
    await Promise.all(pool);

    if (tree.truncated) {
      files[prefix + "NATIVIZE_DOWNLOAD_NOTE.txt"] =
        "This repository is very large; GitHub's tree API truncated the listing, so a few files may be missing from this archive.\n";
    }
    return getZip().toBlob(files);
  }

  async function inspectRepo(repoStr, token, pick, opts) {
    var r = splitRepo(repoStr);
    var base = "/repos/" + r.owner + "/" + r.repo;
    var branch = opts && opts.branch;
    if (!branch) branch = (await gh("GET", base, token)).default_branch || "main";
    var ref = await gh("GET", base + "/git/ref/heads/" + refPath(branch), token);
    var sha = ref.object.sha;
    var commit = await gh("GET", base + "/git/commits/" + sha, token);
    var tree = await gh("GET", base + "/git/trees/" + commit.tree.sha + "?recursive=1", token);
    var eligible = (tree.tree || []).filter(function (node) { return node.type === "blob" && ["100644", "100755"].includes(node.mode) && pick(node.path); });
    var queue = eligible.slice(0, 360).filter(function (node) { return typeof node.size === "number" && node.size <= MAX_FILE_BYTES; });
    var complete = !tree.truncated && eligible.length === queue.length;
    var files = Object.create(null), modes = Object.create(null);
    var bytes = 0;
    async function worker() {
      while (queue.length) {
        var node = queue.shift();
        if (bytes + node.size > 5_000_000) { complete = false; continue; }
        bytes += node.size;
        var blob = await gh("GET", base + "/git/blobs/" + node.sha, token);
        if (blob.encoding !== "base64") { complete = false; continue; }
        try { files[node.path] = new TextDecoder("utf-8", { fatal: true }).decode(b64ToBytes(blob.content)); modes[node.path] = node.mode; }
        catch (_e) { complete = false; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker));
    // Keep the immutable tree, not the token, for lazy preview reads. Skip symlinks.
    var blobs = Object.create(null);
    if (opts && opts.preview) (tree.tree || []).forEach(function (n) {
      if (n.type === "blob" && ["100644","100755"].includes(n.mode) && /^[0-9a-f]{40}$/.test(n.sha))
        blobs[n.path] = { sha: n.sha, size: n.size };
    });
    return { repo: r.owner + "/" + r.repo, branch: branch, sha: sha, tree: commit.tree.sha, files: files, modes: modes, complete: complete, blobs: blobs,
      paths: (tree.tree || []).filter(function (node) { return node.type === "blob"; }).map(function (node) { return node.path; }) };
  }

  async function createReviewPullRequest(snapshot, token, changes, description) {
    validateFileMap(changes);
    var r = splitRepo(snapshot.repo);
    var base = "/repos/" + r.owner + "/" + r.repo;
    var ref = await gh("GET", base + "/git/ref/heads/" + encodeURIComponent(snapshot.branch), token);
    if (ref.object.sha !== snapshot.sha) throw new Error("The base branch changed. Scan again before creating the draft.");
    var tree = await gh("POST", base + "/git/trees", token, { base_tree: snapshot.tree, tree: Object.keys(changes).map(function (path) {
      return { path: path, content: changes[path], mode: snapshot.modes[path] === "100755" ? "100755" : "100644", type: "blob" };
    }) });
    var commit = await gh("POST", base + "/git/commits", token, { tree: tree.sha, parents: [snapshot.sha], message: "Prepare Nativize Supabase switch-over" });
    var branch = "nativize/supabase-switch-" + commit.sha.slice(0, 12);
    await gh("POST", base + "/git/refs", token, { ref: "refs/heads/" + branch, sha: commit.sha });
    try {
      var pull = await gh("POST", base + "/pulls", token, { title: "Prepare Supabase switch-over", head: branch, base: snapshot.branch, draft: true,
        body: description || "Review the updated public project references. Set the destination publishable key in your hosting platform and verify sign-in before merging." });
      if (Number.isSafeInteger(pull.number) && pull.number > 0) return { url: "https://github.com/" + r.owner + "/" + r.repo + "/pull/" + pull.number };
    } catch (_e) { throw new Error("GitHub created the review branch " + branch + " but did not open a draft pull request. Open it from your repository."); }
    return { url: "https://github.com/" + r.owner + "/" + r.repo + "/compare/" + encodeURIComponent(snapshot.branch) + "..." + branch + "?expand=1" };
  }

  /**
   * Does this repo already have a Nativize kit? Lets the UI offer "Update &
   * rebuild" / "Just rebuild" instead of the full first-time setup, so users
   * don't have to redo everything to ship a change.
   * @returns {Promise<{hasKit:boolean, hasRelease:boolean, defaultBranch:string}>}
   */
  async function detectKit(repoStr, token) {
    var r = splitRepo(repoStr);
    var base = "/repos/" + r.owner + "/" + r.repo;
    var info = await gh("GET", base, token);
    var branch = info.default_branch || "main";
    async function exists(path) {
      try {
        await gh("GET", base + "/contents/" + path + "?ref=" + encodeURIComponent(branch), token);
        return true;
      } catch (e) { return false; }
    }
    var hasBuild = await exists(".github/workflows/nativize-build.yml");
    var hasRelease = await exists(".github/workflows/nativize-release.yml");
    return { hasKit: hasBuild || hasRelease, hasRelease: hasRelease, defaultBranch: branch };
  }

  /**
   * Re-run the cloud build on an EXISTING kit without re-pushing anything — for
   * "I changed my app, just rebuild it." Picks the release workflow if present.
   */
  async function rebuild(repoStr, token, opts) {
    opts = opts || {};
    var det = await detectKit(repoStr, token);
    if (!det.hasKit) throw new Error("This repo isn't Nativized yet — push the kit first.");
    var workflow = det.hasRelease ? "nativize-release.yml" : "nativize-build.yml";
    return buildAndWait(repoStr, token, workflow, { ref: det.defaultBranch, onProgress: opts.onProgress });
  }

  /* ---------- Studio releases ---------- */
  function refPath(branch) { return String(branch).split("/").map(encodeURIComponent).join("/"); }
  function repoBase(repoStr) { var r = splitRepo(repoStr); return "/repos/" + r.owner + "/" + r.repo; }
  async function orNull(promise) {
    try { return await promise; } catch (e) { if (e.status === 404) return null; throw e; }
  }

  async function viewer(token) { return { login: (await gh("GET", "/user", token)).login }; }

  function repoSummary(info) {
    var rights = info.permissions || {};
    return {
      repo: info.full_name, isPrivate: info.private === true, defaultBranch: info.default_branch || "main",
      homepage: typeof info.homepage === "string" ? info.homepage : "", hasPages: info.has_pages === true,
      canWrite: !!(rights.push || rights.admin || rights.maintain) && !info.archived,
      archived: info.archived === true, empty: info.size === 0
    };
  }
  /** The 100 repositories you can open that changed most recently. */
  async function listRepos(token) {
    return (await gh("GET", "/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member", token)).map(repoSummary);
  }
  async function getRepo(repoStr, token) {
    try { return repoSummary(await gh("GET", repoBase(repoStr), token)); }
    catch (e) {
      if (e.status === 404) e.message = "GitHub can’t find this repository, or your account can’t open it. Check the name, or ask the owner for access.";
      throw e;
    }
  }
  // Never send the GitHub token to a URL supplied by deployment metadata.
  async function previewDeployments(repo, token, sha) {
    if (!/^[0-9a-f]{40}$/.test(sha)) return [];
    var base = repoBase(repo) + "/deployments";
    var rows = await gh("GET", base+"?sha="+sha+"&per_page=5", token);
    var urls = await Promise.all(rows.filter(function (d) {
      return d.sha === sha && Number.isSafeInteger(d.id) && d.id > 0;
    }).slice(0,3).map(async function (d) {
      var statuses = await gh("GET", base+"/"+d.id+"/statuses?per_page=1",token).catch(function () { return []; });
      var latest = statuses[0];
      return latest && latest.state === "success" && latest.environment_url;
    }));
    return urls.filter(function (url) { return typeof url === "string" && url; });
  }
  async function pagesUrl(repo, token) {
    var site = await gh("GET", repoBase(repo)+"/pages", token);
    return site && site.html_url;
  }
  /** Branch names, without Nativize's own build branches. Reads up to 300. */
  async function listBranches(repoStr, token) {
    var names = [];
    for (var page = 1; page <= 3; page++) {
      var rows = await gh("GET", repoBase(repoStr) + "/branches?per_page=100&page=" + page, token);
      rows.forEach(function (row) { if (row.name.indexOf("nativize/") !== 0) names.push(row.name); });
      if (rows.length < 100) break;
    }
    return names;
  }
  function commitSummary(row) {
    return { sha: row.sha, message: row.commit.message, date: row.commit.committer.date, author: (row.author && row.author.login) || row.commit.author.name,
      url: row.html_url, tree: row.commit.tree.sha };
  }
  /** Latest commit of a branch, or null when the branch doesn't exist. */
  async function branchTip(repoStr, token, branch) {
    var row = await orNull(gh("GET", repoBase(repoStr) + "/branches/" + refPath(branch), token));
    return row && commitSummary(row.commit);
  }
  /** Names only. GitHub never returns secret values. */
  async function listSecretNames(repoStr, token) {
    var data = await gh("GET", repoBase(repoStr) + "/actions/secrets?per_page=100", token);
    return (data.secrets || []).map(function (secret) { return secret.name; });
  }

  /**
   * Commit a release to its own branch: the source branch's exact files plus the
   * generated kit. The source branch is only read. Pushing the branch starts the
   * workflow, so no default-branch write is needed.
   *
   * Updates are fast-forward only. If another tab or click got there first, GitHub
   * rejects ours and `isSameRequest(tip)` decides whether to adopt that build.
   */
  async function commitRelease(repoStr, token, release) {
    validateFileMap(release.files);
    var base = repoBase(repoStr), branch = release.buildBranch;
    if (!/^nativize\//.test(branch)) throw new Error("Release commits only go to a nativize/ branch.");
    var source = await branchTip(repoStr, token, release.sourceBranch);
    if (!source) throw new Error("The branch " + release.sourceBranch + " no longer exists.");
    if (source.sha !== release.sourceSha) {
      var moved = new Error(release.sourceBranch + " has a newer commit than the one you reviewed. Review the build again.");
      moved.code = "source_moved";
      throw moved;
    }
    var tip = await branchTip(repoStr, token, branch);
    if (tip && release.isSameRequest(tip)) return { sha: tip.sha, branch: branch, adopted: true };
    if (tip && !release.ownsCommit(tip)) throw new Error("The " + branch + " branch has commits Nativize didn’t make. Rename that branch, then build again.");

    var entries = Object.keys(release.files).map(function (path) {
      return { path: path, mode: /\.sh$/.test(path) ? "100755" : "100644", type: "blob", content: String(release.files[path]) };
    });
    var sourceRoot = (await gh("GET", base + "/git/trees/" + source.tree, token)).tree;
    var has = function (name) { return sourceRoot.some(function (node) { return node.path === name; }); };
    (release.remove || []).forEach(function (path) { entries.push({ path: path, mode: "100644", type: "blob", sha: null }); });
    if (tip) {
      // Native projects the last release generated stay available for download.
      var previous = (await gh("GET", base + "/git/trees/" + tip.tree, token)).tree;
      // Never inherit generated native patches after a phone setting changes.
      // Source-owned projects always come from source.tree, unchanged.
      var regenerate = release.files["nativize-phone.mjs"] || previous.some(function (node) { return node.path === "nativize-phone.mjs"; });
      if (!regenerate) previous.forEach(function (node) {
        if (node.type === "tree" && (node.path === "ios" || node.path === "android") && !has(node.path) &&
            !Object.keys(release.files).some(function (path) { return path.indexOf(node.path + "/") === 0; })) {
          entries.push({ path: node.path, mode: node.mode, type: "tree", sha: node.sha });
        }
      });
    }
    var tree = await gh("POST", base + "/git/trees", token, { base_tree: source.tree, tree: entries });
    var commit = await gh("POST", base + "/git/commits", token, {
      message: release.message, tree: tree.sha, parents: tip ? [tip.sha, source.sha] : [source.sha]
    });
    try {
      if (tip) await gh("PATCH", base + "/git/refs/heads/" + refPath(branch), token, { sha: commit.sha, force: false });
      else await gh("POST", base + "/git/refs", token, { ref: "refs/heads/" + branch, sha: commit.sha });
    } catch (e) {
      var current = await branchTip(repoStr, token, branch);
      if (current && (!tip || current.sha !== tip.sha)) {
        if (current.sha === commit.sha || release.isSameRequest(current)) return { sha: current.sha, branch: branch, adopted: current.sha !== commit.sha };
        throw new Error("Another build was started for this app at the same time. Open Releases to see it.");
      }
      throw e;
    }
    return { sha: commit.sha, branch: branch, adopted: false };
  }

  function runSummary(run) {
    return {
      id: run.id, sha: run.head_sha, branch: run.head_branch, workflow: String(run.path || "").split("/").pop().split("@")[0], status: run.status, conclusion: run.conclusion,
      attempt: run.run_attempt || 1, url: run.html_url, createdAt: run.created_at, startedAt: run.run_started_at || run.created_at, updatedAt: run.updated_at,
      message: (run.head_commit && run.head_commit.message) || ""
    };
  }
  async function listBranchRuns(repoStr, token, branch) {
    var data = await gh("GET", repoBase(repoStr) + "/actions/runs?per_page=50&branch=" + encodeURIComponent(branch), token);
    return (data.workflow_runs || []).map(runSummary);
  }
  /** Runs of one workflow file, or [] when GitHub doesn't know the workflow. */
  async function listWorkflowRuns(repoStr, token, file) {
    var data = await orNull(gh("GET", repoBase(repoStr) + "/actions/workflows/" + encodeURIComponent(file) + "/runs?per_page=10", token));
    return ((data && data.workflow_runs) || []).map(runSummary);
  }
  // Retrying one job makes GitHub list the others again under new ids, without
  // their steps' errors. Such a copy starts after it finished.
  function isCarriedOver(job) { return !!job.completed_at && Date.parse(job.started_at) > Date.parse(job.completed_at); }
  async function listRunJobs(repoStr, token, runId) {
    var path = repoBase(repoStr) + "/actions/runs/" + runId + "/jobs?per_page=100&filter=";
    var jobs = (await gh("GET", path + "latest", token)).jobs || [];
    var earlier = jobs.some(isCarriedOver) ? (await gh("GET", path + "all", token)).jobs || [] : [];
    return jobs.map(function (current) {
      var job = !isCarriedOver(current) ? current : earlier.filter(function (j) { return j.name === current.name && !isCarriedOver(j) && j.run_attempt < current.run_attempt; })
        .sort(function (a, b) { return b.run_attempt - a.run_attempt; })[0] || current;
      return {
        // Retries need the id from the newest attempt; errors and logs belong to the job that ran.
        rerunId: current.id, id: job.id, runId: job.run_id, name: job.name, status: job.status, conclusion: job.conclusion, url: job.html_url,
        createdAt: job.created_at, startedAt: job.started_at, completedAt: job.completed_at,
        steps: (job.steps || []).map(function (step) {
          return { name: step.name, status: step.status, conclusion: step.conclusion, startedAt: step.started_at, completedAt: step.completed_at };
        })
      };
    });
  }
  /** Error annotations of a job (a job id is also its check run id). */
  async function listJobErrors(repoStr, token, jobId) {
    var rows = await gh("GET", repoBase(repoStr) + "/check-runs/" + jobId + "/annotations?per_page=50", token);
    return rows.filter(function (row) { return row.annotation_level === "failure"; }).map(function (row) { return { title: row.title || "", message: row.message || "" }; });
  }
  async function previewBlob(repoStr, token, sha) {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("Invalid preview file.");
    var blob = await gh("GET", repoBase(repoStr) + "/git/blobs/" + sha, token);
    if (blob.encoding !== "base64") throw new Error("Missing preview content.");
    return b64ToBytes(blob.content);
  }
  /** Files from a branch that a release reuses. Missing files are left out. */
  async function readFiles(repoStr, token, branch, paths) {
    var out = {};
    await Promise.all(paths.map(async function (path) {
      var file = await orNull(gh("GET", repoBase(repoStr) + "/contents/" + refPath(path) + "?ref=" + encodeURIComponent(branch), token));
      if (!file) return;
      // Files over 1 MB come back without content.
      var blob = file.encoding === "base64" && file.content ? file : await gh("GET", repoBase(repoStr) + "/git/blobs/" + file.sha, token);
      out[path] = new TextDecoder().decode(b64ToBytes(blob.content));
    }));
    return out;
  }
  /** Re-run one job, or every failed job when jobId is null, on the same commit. Does nothing if the run is already active. */
  async function rerunJob(repoStr, token, runId, jobId, attempt) {
    var base = repoBase(repoStr);
    var run = runSummary(await gh("GET", base + "/actions/runs/" + runId, token));
    if (run.status !== "completed" || run.attempt !== attempt) return { alreadyRunning: true };
    await gh("POST", jobId ? base + "/actions/jobs/" + jobId + "/rerun" : base + "/actions/runs/" + runId + "/rerun-failed-jobs", token);
    return { alreadyRunning: false };
  }

  return {
    previewDeployments: previewDeployments, pagesUrl: pagesUrl,
    viewer: viewer, listRepos: listRepos, getRepo: getRepo, listBranches: listBranches, branchTip: branchTip, listSecretNames: listSecretNames,
    commitRelease: commitRelease, listBranchRuns: listBranchRuns, listWorkflowRuns: listWorkflowRuns, listRunJobs: listRunJobs,
    listJobErrors: listJobErrors, rerunJob: rerunJob, readFiles: readFiles, previewBlob: previewBlob,
    pushKit: pushKit, setSecrets: setSecrets, triggerWorkflow: triggerWorkflow, splitRepo: splitRepo,
    findWorkflowRun: findWorkflowRun, getRun: getRun, listArtifacts: listArtifacts, buildAndWait: buildAndWait,
    downloadRepoZip: downloadRepoZip, downloadArtifact: downloadArtifact, detectKit: detectKit, rebuild: rebuild,
    inspectRepo: inspectRepo, createReviewPullRequest: createReviewPullRequest
  };
});
