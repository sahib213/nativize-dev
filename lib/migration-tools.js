(function () {
  "use strict";
  var root = document.getElementById("migrationTools");
  if (!root) return;
  var github = window.NativizeGitHub, checks = window.NativizeProjectChecks, ops = window.NativizeProjectOperations;
  var $ = function (id) { return document.getElementById(id); };
  var snapshot = null, plan = null, functions = [], scanInputs = null;
  function token() { try { return sessionStorage.getItem("nz_web_token") || ""; } catch (_e) { return ""; } }
  function status(text) { $("mtStatus").textContent = text; }
  function safeDownload(name, files) {
    var url = URL.createObjectURL(window.NativizeZip.toBlob(files));
    var link = document.createElement("a"); link.href = url; link.download = name; link.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function inputs() { return [$("mtRepo").value.trim(), $("mtSource").value.trim().toLowerCase(), $("mtTarget").value.trim().toLowerCase()]; }
  function refsFromUrl() {
    var params = new URLSearchParams(location.search);
    [["mtSource", "source"], ["mtTarget", "target"]].forEach(function (pair) { var ref = params.get(pair[1]); if (/^[a-z0-9]{18,24}$/.test(ref || "")) $(pair[0]).value = ref; });
    try {
      var access = localStorage.getItem("nz_web_supabase_access") || sessionStorage.getItem("nz_web_supabase_access");
      var suffix = NativizeSetup.draftSuffix(access, JSON.parse(localStorage.getItem("nz_web_draft_owner") || '""'));
      if (token()) $("mtRepo").value = JSON.parse(localStorage.getItem("nz_web_config"+suffix) || "{}").githubRepo || "";
    } catch (_e) {}
  }
  refsFromUrl();
  $("mtSignIn").hidden = !!token();
  function reset() {
    snapshot = plan = scanInputs = null; functions = [];
    $("mtDraft").disabled = true;
    $("mtResult").replaceChildren();
  }
  ["mtRepo", "mtSource", "mtTarget"].forEach(function (id) { $(id).addEventListener("input", reset); });
  $("mtScan").onclick = async function () {
    if (!token()) return status("Sign in to GitHub in Studio, then return to this page in the same tab.");
    reset();
    var button = this, fields = inputs(); button.disabled = true;
    status("Scanning the default branch…");
    try {
      var next = await github.inspectRepo(fields[0], token(), checks.safeCandidate);
      if (fields.join("|") !== inputs().join("|")) return;
      scanInputs = fields; snapshot = next;
      functions = checks.functionInventory(snapshot.files).filter(function (entry) { return entry.name !== "migrate-helper"; });
      plan = fields[1] && fields[2] ? checks.switchPlan(snapshot.files, fields[1], fields[2]) : null;
      var list = $("mtResult");
      (plan ? plan.locations.slice(0, 100) : []).forEach(function (item) {
        var row = document.createElement("li"); row.textContent = item.path + " · lines " + item.lines.join(", ") + (item.manual ? " · edit manually" : " · draft change"); list.appendChild(row);
      });
      functions.forEach(function (entry) {
        var row = document.createElement("li"); row.textContent = "Function: " + entry.name + (entry.secrets.length ? " · secrets: " + entry.secrets.join(", ") : ""); list.appendChild(row);
      });
      $("mtDraft").disabled = !plan || !Object.keys(plan.changes).length;
      status((plan ? plan.counted + " lines reference the old project. " : "Add both project references to check switch-over locations. ") + functions.length + " functions found." + (next.complete ? "" : " Large, unsupported, or excess files were skipped. Scan results are partial."));
    } catch (e) { status(e.message); }
    finally { button.disabled = false; }
  };
  $("mtDraft").onclick = async function () {
    if (!plan || !snapshot || scanInputs.join("|") !== inputs().join("|")) return;
    var button = this; button.disabled = true;
    status("Creating a draft on a separate branch…");
    try {
      var pr = await github.createReviewPullRequest(snapshot, token(), plan.changes);
      status("Draft created. Review it in GitHub before changing your live app.");
      var a = document.createElement("a"); a.href = pr.url; a.textContent = "Open GitHub draft"; a.className = "btn btn-glass"; $("mtStatus").appendChild(a);
    } catch (e) { status(e.message); button.disabled = false; }
  };
  $("mtFunctions").onclick = function () {
    var output = $("mtFunctionStatus");
    try {
      var settings = ops.authSettings($("mtSiteUrl").value, $("mtRedirects").value);
      safeDownload("nativize-supabase-functions.zip", ops.deploymentKit(inputs()[2], functions, settings));
      output.textContent = "Deployment kit downloaded. Review its instructions before making changes to the destination.";
    } catch (e) { output.textContent = e.message; }
  };
  $("mtBackup").onclick = function () {
    try { safeDownload("nativize-supabase-backup.zip", ops.backupKit($("mtBackupRef").value.trim(), $("mtFrequency").value)); $("mtBackupStatus").textContent = "Backup kit downloaded. Review the setup guide before merging the workflow."; }
    catch (e) { $("mtBackupStatus").textContent = e.message; }
  };
  window.addEventListener("pagehide", reset);
})();
