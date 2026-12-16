(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NativizeWorkbench = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  var DEVICES = { iphone: [402, 874], android: [412, 820], desktop: [1280, 800] };

  function previewUrl(input, origin) {
    var url;
    try { url = new URL(String(input).trim()); }
    catch (_error) { throw new Error("Enter a full URL, such as https://your-app.example."); }
    var loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.username || url.password || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
      throw new Error("Use HTTPS or a local development URL. URLs with credentials aren’t supported.");
    }
    if (url.origin === origin) throw new Error("Enter your app’s URL to avoid opening Studio inside itself.");
    return url.href;
  }

  // Autoload only public-looking site URLs, never private/dev URLs or credentials
  // found in a repository. Explicit input still supports local development.
  function siteUrl(value, origin) {
    if (typeof value !== "string" || value.length > 2048) return "";
    try {
      var url = new URL(previewUrl(value, origin)), host = url.hostname.replace(/\.$/, "");
      if (url.protocol !== "https:" || url.port || url.search || url.hash ||
          !/\.[a-z]{2,63}$/.test(host) ||
          /(^|\.)(localhost|local|internal|lan|home|github\.com|githubusercontent\.com|nativize\.dev)$/.test(host)) return "";
      return url.href;
    } catch (_error) { return ""; }
  }

  function repositorySite(files, origin) {
    var candidates = [];
    var tags = String(files["index.html"] || "").replace(/<!--[\s\S]*?-->/g,"").match(/<(?:link|meta)\b[^>]+>/gi) || [];
    tags.forEach(function (tag) {
      if (!/\s(?:rel=["']canonical["']|property=["']og:url["'])/i.test(tag)) return;
      var m = tag.match(/\s(?:href|content)=["']([^"']+)["']/i);
      if (m) candidates.push(m[1]);
    });
    try { candidates.push(JSON.parse(files["package.json"] || "{}").homepage); } catch (_e) {}
    return candidates.map(function (url) { return siteUrl(url, origin); }).find(Boolean) || "";
  }

  function fitDevice(device, width, height, maxScale) {
    var size = DEVICES[device] || DEVICES.iphone;
    var scale = Math.max(0, Math.min(maxScale || 1, width / size[0], height / size[1]));
    return { width: size[0], height: size[1], scale: scale };
  }

  function previewDocument(input, origin) {
    var target = new URL(previewUrl(input, origin));
    function attr(value) { return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;"); }
    // The wrapper is our own srcdoc and cannot run script. Its frame-src
    // pins the child (including redirects) to the selected external origin.
    return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; frame-src ' + attr(target.origin) + '; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style></head>' +
      '<body><iframe title="App preview" sandbox="allow-scripts allow-forms allow-same-origin" referrerpolicy="no-referrer" src="' + attr(target.href) + '"></iframe></body></html>';
  }

  function clockText(date, locale) {
    return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).formatToParts(date)
      .filter(function (part) { return ["hour", "minute"].indexOf(part.type) !== -1; })
      .map(function (part) { return part.value; }).join(":");
  }

  function panOffset(origin, delta, available, height) {
    var limit = Math.max(0, (available - height) / 2);
    return Math.max(-limit, Math.min(limit, origin + delta));
  }

  function authCallback(page) {
    var url = new URL(page);
    // The existing production Supabase allowlist accepts app.html. The shim
    // forwards the callback within the same origin, retaining the PKCE verifier.
    return url.origin + (url.origin === "https://nativize.dev" ? "/app.html" : "/app/");
  }

  function migrationReturn(page, origin) {
    if (!page) return "";
    var url;
    try { url = new URL(page, origin); } catch (_error) { return ""; }
    if (url.origin !== origin || url.username || url.password) return "";
    if (url.pathname === "/migration/new/") return url.pathname + (url.searchParams.get("source") === "supabase" ? "?source=supabase" : "");
    var id = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
    if (url.pathname === "/app/") {
      var view = url.searchParams.get("migration");
      if (view === "new") return "/app/?migration=new" + (url.searchParams.get("source") === "supabase" ? "&source=supabase" : "");
      var project = url.searchParams.get("id");
      if (view === "history") return "/app/?migration=history" + (new RegExp("^" + id + "$", "i").test(project || "") ? "&id=" + project : "");
      return "";
    }
    var projectRoute = url.pathname.match(new RegExp("^/migration/(" + id + ")(?:/(?:secrets|commands|testing))?/?$", "i"));
    if (url.pathname !== "/migration/project/" && !projectRoute) return "";
    var value = projectRoute ? projectRoute[1] : url.searchParams.get("id");
    return "/migration/project/" + (new RegExp("^" + id + "$", "i").test(value || "") ? "?id=" + value : "");
  }

  function mount(options) {
    var $ = function (id) { return document.getElementById(id); };
    var frame = $("workbenchFrame"), iframe = $("workbenchIframe"), preview = $("canvasPreview"), filesView = $("canvasFiles");
    var well = $("workbenchDeviceWell");
    var fileNotice = $("workbenchFilesNotice"), device = $("workbenchDevice"), urlField = $("workbenchUrl");

    var fileList = $("workbenchFileList"), currentFiles = {}, activeFile = "";
    var form = $("workbenchPreviewForm"), notice = $("workbenchNotice");
    var sample = new URL("./sample/", location.href).href, current = sample;
    var selected = null, requestId = 0, editingUrl = false;
    var actual = false, bezel = $("workbenchBezel");
    var projectSafe = null, demoSafe = true, fix = $("workbenchFix");
    var promptDialog = $("workbenchPrompt"), promptText = $("workbenchPromptText"), promptStatus = $("workbenchPromptStatus");
    $("workbenchPromptOpen").addEventListener("click", function () {
      promptStatus.textContent = "";
      promptText.scrollTop = 0;
      promptDialog.showModal();
    });
    $("workbenchPromptClose").addEventListener("click", function () { promptDialog.close(); });
    $("workbenchPromptCopy").addEventListener("click", async function () {
      try {
        await navigator.clipboard.writeText(promptText.value);
        promptStatus.textContent = "Prompt copied.";
      } catch (_error) {
        if (!promptDialog.open) return;
        promptText.focus();
        promptText.select();
        promptStatus.textContent = "Copy the selected text manually.";
      }
    });
    $("workbenchBuilderReload").addEventListener("click", reloadPreview);
    function layoutChanged(enabled, busy) {
      projectSafe = enabled;
      var safe = enabled === null ? demoSafe : enabled;
      bezel.classList.toggle("is-edge-to-edge", !safe);
      fix.disabled = !!busy;
      fix.textContent = safe ? (enabled === null ? "Full screen" : "Undo fix") : "Fix overlap";
      fix.title = enabled === null ? "Change the preview only" : "Apply to the preview and next iOS build";
      $("workbenchLayoutLabel").textContent = enabled === null
        ? (safe ? "Safe area on" : "Full screen")
        : (safe ? "Safe area on for the next iOS build" : "Content behind the clock or home bar?");
    }
    fix.addEventListener("click", function () {
      if (projectSafe === null) { demoSafe = !demoSafe; layoutChanged(null, false); }
      else options.setSafeArea(!projectSafe);
    });
    var grab = $("workbenchGrab"), phoneClock = $("workbenchClock"), offset = 0, drag = null;
    var pointer = matchMedia("(pointer: fine)");
    function refreshClock() {
      var now = new Date();
      phoneClock.textContent = clockText(now);
      phoneClock.dateTime = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
    }
    function move(delta, origin) {
      if (actual) { well.scrollTop = origin - delta; return; }
      offset = panOffset(origin, delta, well.clientHeight, bezel.offsetHeight);
      bezel.style.transform = offset ? "translateY(" + offset + "px)" : "";
    }
    function resetPosition() { move(0, 0); }
    function fit() {
      if (preview.hidden) return;
      bezel.dataset.device = device.value;
      $("workbenchLayout").hidden = device.value !== "iphone";
      grab.disabled = !pointer.matches;
      var edge = bezel.offsetWidth - frame.offsetWidth, top = bezel.offsetHeight - frame.offsetHeight, space = getComputedStyle(well);
      var travel = pointer.matches && device.value !== "desktop" ? Math.min(56, well.clientHeight * .09) : 0;
      var fit = actual ? fitDevice(device.value, Infinity, Infinity, 1) : fitDevice(device.value, Math.max(0, well.clientWidth - edge - parseFloat(space.paddingLeft) * 2), Math.max(0, well.clientHeight - top - Math.max(travel, parseFloat(space.paddingTop) * 2)), 1);
      frame.style.setProperty("--frame-width", fit.width * fit.scale + "px");
      frame.style.setProperty("--frame-height", fit.height * fit.scale + "px");
      frame.style.setProperty("--viewport-width", fit.width + "px");
      frame.style.setProperty("--viewport-height", fit.height + "px");
      frame.style.setProperty("--viewport-scale", String(fit.scale));
      bezel.style.setProperty("--radius", (device.value === "desktop" ? 8 : device.value === "android" ? 34 : 62) * fit.scale + "px");
      if (!actual) move(0, offset);
      $("workbenchDimensions").textContent = fit.width + " × " + fit.height;
      $("workbenchFit").textContent = actual ? "Fit" : "Fit " + Math.round(fit.scale * 100) + "%";
    }
    function setDevice(name) {
      device.value = name;
      resetPosition();
      Array.from($("workbenchDeviceSeg").children).forEach(function (button) { button.setAttribute("aria-pressed", String(button.dataset.device === name)); });
      fit();
    }
    function setSize(full) {
      resetPosition();
      actual = full;
      $("workbenchFit").setAttribute("aria-pressed", String(!full)); $("workbenchActual").setAttribute("aria-pressed", String(full));
      well.classList.toggle("is-actual", full);
      // A scrolling area needs to be reachable without a pointer.
      if (full) { well.tabIndex = 0; well.setAttribute("role", "region"); well.setAttribute("aria-label", "Preview at actual size, scrollable"); }
      else { well.removeAttribute("tabindex"); well.removeAttribute("role"); well.removeAttribute("aria-label"); }
      fit();
      if (full) { well.scrollTop = 0; well.scrollLeft = Math.max(0, (well.scrollWidth - well.clientWidth) / 2); }
    }
    var dragged = false;
    grab.addEventListener("pointerdown", function (event) {
      if (!event.isPrimary || event.button !== 0) return;
      dragged = false;
      drag = { id: event.pointerId, y: event.clientY, origin: actual ? well.scrollTop : offset };
      grab.setPointerCapture(event.pointerId);
    });
    grab.addEventListener("pointermove", function (event) {
      if (!drag || drag.id !== event.pointerId) return;
      var delta = event.clientY - drag.y;
      if (!dragged && Math.abs(delta) < 3) return;
      dragged = true; grab.classList.add("is-grabbing"); move(delta, drag.origin);
    });
    ["lostpointercapture", "pointercancel", "pointerup"].forEach(function (name) {
      grab.addEventListener(name, function () { drag = null; grab.classList.remove("is-grabbing"); });
    });
    grab.addEventListener("click", function () { if (!dragged) resetPosition(); dragged = false; });
    grab.addEventListener("keydown", function (event) {
      if (["ArrowUp", "ArrowDown", "Home"].indexOf(event.key) === -1) return;
      event.preventDefault();
      if (event.key === "Home") resetPosition();
      else move(event.key === "ArrowUp" ? -16 : 16, actual ? well.scrollTop : offset);
    });
    refreshClock();
    setInterval(function () { if (!document.hidden && !preview.hidden) refreshClock(); }, 1000);
    document.addEventListener("visibilitychange", refreshClock);
    pointer.addEventListener("change", fit);
    function loadPreview(url, label, html, source) {
      current = url;
      var isSample = url === sample;
      // Samples retain the opaque sandbox. External apps get a scriptless
      // wrapper that permits just their own origin in an inner frame.
      var nextFrame = iframe.cloneNode(false);
      nextFrame.removeAttribute("src");
      nextFrame.removeAttribute("srcdoc");
      nextFrame.setAttribute("sandbox", source ? "allow-scripts" : !url ? "" : "allow-scripts allow-forms" + (isSample ? "" : " allow-same-origin"));
      if (!url) nextFrame.srcdoc = html;
      else if (isSample) nextFrame.src = sample;
      else nextFrame.srcdoc = previewDocument(url, location.origin);
      iframe.replaceWith(nextFrame);
      iframe = nextFrame;
      [$("workbenchExternal"), $("workbenchMoreExternal")].forEach(function (link) {
        link.hidden = !url;
        if (url) link.href = url; else link.removeAttribute("href");
      });
      $("workbenchSample").hidden = isSample || (!!selected && !selected.manual);
      $("workbenchSample").textContent = selected ? "Use project preview" : "Use sample";
      var mobileReset = $("workbenchMore").querySelector('[data-more="sample"]');
      mobileReset.hidden = !!selected && !selected.manual;
      mobileReset.textContent = $("workbenchSample").textContent;
      $("workbenchBuilderSample").hidden = !isSample;
      $("workbenchBuilderLive").hidden = isSample || !url;
      $("workbenchBuilderHint").hidden = !url;
      $("workbenchPreviewLabel").textContent = label || (isSample ? "Habitly sample" : new URL(url).host);
      notice.textContent = "";
      notice.hidden = true;
      urlField.removeAttribute("aria-invalid");
      notice.classList.remove("is-error");

    }
    function placeholder(repo, loading, unsupported) {
      var title = loading ? "Finding your preview…" : unsupported ? "This app needs a web build" : "Add a preview URL";
      var name = document.createElement("strong");
      name.textContent = repo;
      loadPreview("", repo, '<!doctype html><style>body{margin:0;display:grid;place-content:center;min-height:100vh;background:#141417;color:#ededef;text-align:center;font:16px/1.5 system-ui}main{padding:28px;max-width:320px}strong{color:#c8bcff;font-size:14px;overflow-wrap:anywhere}h1{font-size:24px;letter-spacing:-.6px;margin:12px 0 6px}p{margin:0;color:#b6b6c2}</style><main>'+name.outerHTML+'<h1>'+title+'</h1>'+
        (loading ? "" : unsupported ? "<p>Studio couldn’t run this source in the browser. Try a preview URL above for apps that need a server or extra packages.</p>" : "<p>Paste the published app URL above to preview this branch. Studio will remember it here.</p>")+"</main>");
    }
    function displayProject(result) {
      if (result.url) {
        if (!editingUrl) urlField.value = result.url;
        loadPreview(result.url, result.label + " · " + new URL(result.url).host);
      } else if (result.preview) {
        loadPreview("",result.label,result.preview,true);
      } else if (result.html && /<(?:main|article|section|header|p|h[1-6]|button|table|ul|form|div)\b[^>]*>\s*[^<\s]/i.test(result.html) && !/<(?:script|meta\b[^>]*http-equiv|iframe|object|embed|base)\b/i.test(result.html)) {
        // A static snapshot never inherits Studio permissions, runs repo scripts,
        // or fetches relative resources from Studio.
        loadPreview("", "Static HTML · " + selected.branch,
          '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">'+result.html);
      } else placeholder(selected.repo, false);
    }
    function projectChanged(info) {
      var id = ++requestId;
      var continuing = selected && info && selected.repo === info.repo &&
        (!selected.branch || selected.branch === info.branch);
      if (!continuing) editingUrl = false;
      if (continuing && selected.manual) {
        info.manual = selected.manual;
        if (!selected.branch && info.save) info.save(storableUrl(info.manual));
      }
      selected = info;
      if (!editingUrl) urlField.value = "";
      if (!info) { loadPreview(sample); return; }
      if (info.manual) {
        try {
          var saved = previewUrl(info.manual, location.origin);
          if (continuing && current === saved) {
            if (!editingUrl) urlField.value = saved;
            return;
          }
          displayProject({url:saved, label:"Saved preview"});
          return;
        } catch (_e) { info.manual = ""; }
      }
      placeholder(info.repo, !!info.loading || !!info.resolve);
      if (!info.resolve) return;
      var currentRequest = function () { return requestId === id && selected === info && !info.manual; };
      info.resolve(currentRequest).then(function (result) {
        if (currentRequest()) displayProject(result);
      }).catch(function () { if (currentRequest()) placeholder(info.repo,false,true); });
    }
    function resetPreview() {
      editingUrl = false;
      if (!selected) { urlField.value = ""; loadPreview(sample); return; }
      selected.manual = "";
      if (selected.save) selected.save("");
      projectChanged(selected);
    }
    function reloadPreview() {
      if (!current && selected) { if (selected.reload) selected.reload(); return; }
      loadPreview(current, $("workbenchPreviewLabel").textContent);
    }
    function chooseFile(path) {
      if (!Object.hasOwn(currentFiles, path)) return;
      activeFile = path;
      $("workbenchFilename").textContent = path;
      $("workbenchFileCode").textContent = currentFiles[path];
      Array.from(fileList.children).forEach(function (button) { button.setAttribute("aria-pressed", String(button.dataset.path === path)); });
    }
    function renderFiles() {
      try {
        var generated = options.generateFiles();
        currentFiles = generated.files;
        var names = Object.keys(currentFiles).sort();
        fileList.replaceChildren();
        names.forEach(function (path) {
          var button = document.createElement("button");
          button.type = "button"; button.dataset.path = path; button.textContent = path;
          button.addEventListener("click", function () { chooseFile(path); });
          fileList.appendChild(button);
        });
        chooseFile(Object.hasOwn(currentFiles, activeFile) ? activeFile : "capacitor.config.ts");
        fileNotice.textContent = names.length + " files on the " + options.planName() + " plan" + (generated.usingSample ? ". Using sample details until you choose a repository." : ".");
        $("workbenchCopyFile").disabled = !names.length;
      } catch (err) {
        currentFiles = {}; activeFile = ""; fileList.replaceChildren();
        $("workbenchFileCode").textContent = $("workbenchFilename").textContent = "";
        $("workbenchCopyFile").disabled = true;
        fileNotice.textContent = err.message || "Could not generate files.";
      }
    }
    function showFiles() {
      renderFiles();
      filesView.showModal();
    }
    $("workbenchCloseFiles").addEventListener("click", function () { filesView.close(); });
    filesView.addEventListener("close", function () {
      currentFiles = {};
      fileList.replaceChildren();
      $("workbenchFileCode").textContent = "";
    });
    function storableUrl(url) {
      var parsed = new URL(url);
      return parsed.search || parsed.hash ? "" : url;
    }
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      try {
        var url = previewUrl(urlField.value, location.origin);
        editingUrl = false;
        if (selected) {
          selected.manual = url;
          if (selected.save) selected.save(storableUrl(url));
        }
        loadPreview(url);
      }
      catch (err) { notice.textContent = err.message; notice.hidden = false; notice.classList.add("is-error"); urlField.setAttribute("aria-invalid", "true"); }
    });
    urlField.addEventListener("input", function () {
      editingUrl = !!urlField.value;
      if (urlField.hasAttribute("aria-invalid")) { urlField.removeAttribute("aria-invalid"); notice.hidden = true; }
    });
    $("workbenchReload").addEventListener("click", reloadPreview);
    $("workbenchSample").addEventListener("click", resetPreview);
    $("workbenchRefreshFiles").addEventListener("click", renderFiles);
    $("workbenchCopyFile").addEventListener("click", async function () {
      if (!activeFile) return;
      try { await navigator.clipboard.writeText(currentFiles[activeFile]); fileNotice.textContent = "Copied " + activeFile + "."; }
      catch (_error) { fileNotice.textContent = "Clipboard access is unavailable. Select and copy the file contents."; }
    });
    device.addEventListener("change", function () { setDevice(device.value); });
    $("workbenchDeviceSeg").addEventListener("click", function (e) { var button = e.target.closest("button"); if (button) setDevice(button.dataset.device); });
    $("workbenchFit").addEventListener("click", function () { setSize(false); });
    $("workbenchActual").addEventListener("click", function () { setSize(true); });
    var more = $("workbenchMore");
    more.addEventListener("click", function (e) {
      var item = e.target.closest("[data-more], a"); if (!item) return;
      more.open = false;
      if (item.dataset.more === "reload") reloadPreview();
      else if (item.dataset.more === "sample") resetPreview();

    });
    document.addEventListener("click", function (e) { if (more.open && !more.contains(e.target)) more.open = false; });
    more.addEventListener("keydown", function (e) { if (e.key === "Escape" && more.open) { more.open = false; more.querySelector("summary").focus(); } });
    new ResizeObserver(fit).observe(well);
    layoutChanged(null, false);
    fit();
    return {
      projectChanged: projectChanged,
      layoutChanged: layoutChanged,
      showFiles: showFiles,
      filesChanged: function () { if (filesView.open) renderFiles(); }
    };
  }
  return { previewUrl: previewUrl, previewDocument: previewDocument, siteUrl: siteUrl, repositorySite: repositorySite, fitDevice: fitDevice, clockText: clockText, panOffset: panOffset, authCallback: authCallback, migrationReturn: migrationReturn, mount: mount };
});
