// Studio owns navigation. Only the wizard owns a foreground transfer.
(function () {
  "use strict";
  var wizardUrl = "/app/?migration=new", historyUrl = "/app/?migration=history";
  var draftKey = "nz_migration_draft_v2", ownerKey = "nz_migration_owner";
  var assets;

  function loadAsset(url) {
    return new Promise(function (resolve, reject) {
      var css = url.endsWith(".css");
      var node = document.createElement(css ? "link" : "script");
      if (css) { node.rel = "stylesheet"; node.href = url + "?v=studio-1"; }
      else node.src = url + "?v=studio-1";
      node.onload = resolve;
      node.onerror = function () { node.remove(); reject(new Error("Migration could not load.")); };
      document.head.append(node);
    });
  }

  function loadWorkspace() {
    if (!assets) assets = Promise.all([
      loadAsset("/migration.css"),
      loadAsset("/lib/migration-helper-code.js"), loadAsset("/migration.js")
    ]).catch(function (error) { assets = null; throw error; });
    return assets;
  }

  // For tab-local draft isolation only. All authorization remains server-side.
  function subject(token) {
    try {
      return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub || "";
    } catch (_) { return ""; }
  }

  function mount(options) {
    var $ = function (id) { return document.getElementById(id); };
    var workspace = $("studioMigration"), content = $("migrationContent");
    var builder = document.querySelector(".workbench-grid");
    var trigger = document.querySelector(".workbench-migration"), status = $("migrationStatus");
    var wizard, historyRoot, revision = 0, returnFocus = trigger;
    var clean = function (path) { return window.NativizeWorkbench.migrationReturn(path, location.origin); };

    function notify(label) {
      status.hidden = !label;
      status.textContent = label;
      trigger.title = label ? "Migration: " + label + ". Keep this tab open for foreground transfers." : "";
      if (!label) trigger.href = wizardUrl;
    }

    function reset() {
      revision++;
      content.replaceChildren();
      wizard = historyRoot = null;
      sessionStorage.removeItem(draftKey);
      sessionStorage.removeItem(ownerKey);
      notify("");
      if (!workspace.hidden) go("/app/", true);
    }

    function go(path, replace, requestedSource) {
      if (path !== location.pathname + location.search) {
        history[replace ? "replaceState" : "pushState"](null, "", path);
      }
      show(requestedSource);
    }

    function focusView(root) {
      if (workspace.hidden || root.hidden || !root.isConnected) return;
      var heading = root.querySelector("h2") || content;
      heading.tabIndex = -1;
      heading.focus({preventScroll:true});
      workspace.scrollTop = 0;
    }

    function openView(route, requestedSource) {
      var params = new URL(route, location.origin).searchParams;
      var project = params.get("migration") === "history";
      var owner = subject(options.token());
      var previous = sessionStorage.getItem(ownerKey);
      if (previous && previous !== owner) sessionStorage.removeItem(draftKey);
      if (owner) sessionStorage.setItem(ownerKey, owner);
      if (historyRoot) { historyRoot.remove(); historyRoot = null; }
      if (wizard) wizard.hidden = project;
      if (!project && wizard) {
        var source = wizard.querySelector("#migrationSource");
        if (requestedSource && source && wizard.querySelector("#mhGen")) {
          source.value = requestedSource;
          source.dispatchEvent(new Event("change"));
        }
        focusView(wizard);
        return;
      }
      var root = document.createElement("section");
      root.className = "migration-shell";
      root.dataset.view = project ? "project" : "wizard";
      root.dataset.inspection = "on";
      root.innerHTML = '<p class="mig-loading" role="status">Checking migration access…</p>';
      if (project) historyRoot = root;
      else wizard = root;
      content.append(root);
      var active = function () { return root.isConnected && owner === subject(options.token()); };
      var lastStep;
      var observer = new MutationObserver(function () {
        var step = root.querySelector("[aria-current=step]")?.textContent || root.querySelector("h2")?.textContent;
        if (step && step !== lastStep) { lastStep = step; focusView(root); }
      });
      observer.observe(root, {childList:true});
      window.NativizeMigration.mount(root, {
        source: params.get("source"), projectId: params.get("id"),
        token: options.token, request: options.request, active: active,
        signIn: function () { return options.signIn(route); },
        startNew: function () {
          if (!active()) return;
          wizard.remove();
          wizard = null;
          go(wizardUrl, true);
        },
        status: function (label) {
          if (!active()) return;
          trigger.href = wizardUrl;
          notify(label);
        },
        jobStatus: function (id, state) {
          if (!active() || new URL(trigger.href).searchParams.get("id") !== id) return;
          if (!state || state === "cancelled" || state === "expired") notify("");
          else if (state === "done" || state === "review") notify("Review");
          else if (state === "failed") notify("Stopped");
        },
        background: function (id) {
          if (!active()) return;
          wizard.remove();
          wizard = null;
          notify("Background");
          var path = clean(historyUrl + "&id=" + encodeURIComponent(id));
          trigger.href = path;
          if (!workspace.hidden) go(path, true);
        }
      });
    }

    async function show(requestedSource) {
      var ticket = ++revision;
      var route = clean(location.href);
      var open = route.startsWith("/app/?migration=");
      document.body.classList.toggle("migration-open", open);
      document.querySelector(".migration-toolbar").hidden = !open;
      builder.hidden = open;
      workspace.hidden = !open;
      if (!open) {
        returnFocus.focus({preventScroll:true});
        return;
      }
      if (!$("studioToolsDrawer").hidden) $("studioCloseTools").click();
      var project = route.startsWith(historyUrl);
      $("migrationWizard").setAttribute("aria-pressed", String(!project));
      $("migrationHistory").setAttribute("aria-pressed", String(project));
      if (!content.childElementCount) content.textContent = "Opening Migration…";
      try {
        await Promise.all([loadWorkspace(), options.restore()]);
        if (ticket !== revision) return;
        if (!content.childElementCount) content.textContent = "";
        openView(route, requestedSource);
      } catch (_) {
        if (ticket !== revision) return;
        content.textContent = "Migration couldn’t open. Check your connection and try again.";
        var retry = document.createElement("button");
        retry.className = "workbench-button";
        retry.textContent = "Retry";
        retry.onclick = function () { retry.remove(); show(requestedSource); };
        content.append(retry);
        retry.focus();
      }
    }

    function openLink(event) {
      var link = event.target.closest("a");
      if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      var target = clean(link.href);
      var path = link.getAttribute("href");
      if (link === trigger) target = clean(trigger.href);
      else if (target.startsWith("/migration/new/")) target = wizardUrl + (target.includes("source=supabase") ? "&source=supabase" : "");
      else if (target.startsWith("/migration/project/")) target = historyUrl + (target.split("?")[1] ? "&" + target.split("?")[1] : "");
      else if (workspace.contains(link) && (path === "/migration/" || path === "/app/")) target = "/app/";
      else return;
      event.preventDefault();
      if (workspace.hidden) returnFocus = link === trigger ? trigger : $("studioOpenTools");
      var shortcut = link.closest("#studioToolDirectory") && target.startsWith(wizardUrl);
      go(target, false, shortcut ? (target.includes("source=supabase") ? "supabase-src" : "lovable") : "");
    }

    trigger.addEventListener("click", openLink);
    $("studioToolDirectory").addEventListener("click", openLink);
    workspace.addEventListener("click", openLink);
    $("migrationBack").onclick = function () { go("/app/"); };
    $("migrationWizard").onclick = function () { go(wizardUrl); };
    $("migrationHistory").onclick = function () { go(historyUrl); };
    window.addEventListener("popstate", function () {
      if (!workspace.hidden || clean(location.href)) show();
    });
    window.addEventListener("storage", function (event) {
      if (event.key && event.key !== "nz_web_supabase_access") return;
      if (!event.newValue || subject(event.newValue) !== subject(options.token())) {
        reset();
        sessionStorage.removeItem("nz_web_token");
        location.reload();
      }
    });
    if (clean(location.href)) show();
    return reset;
  }
  window.NativizeStudioMigration = {mount:mount};
})();
