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
    var previewTab = $("tabPreview"), filesTab = $("tabFiles"), tabs = [previewTab, filesTab];
    var fileList = $("workbenchFileList"), currentFiles = {}, activeFile = "";
    var form = $("workbenchPreviewForm"), notice = $("workbenchNotice");
    var sample = new URL("./sample/", location.href).href, current = sample;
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
    $("workbenchBuilderReload").addEventListener("click", function () { loadPreview(current); });
    function layoutChanged(enabled, busy) {
      projectSafe = enabled;
      var safe = enabled === null ? demoSafe : enabled;
      bezel.classList.toggle("is-edge-to-edge", !safe);
      fix.disabled = !!busy;
      fix.textContent = safe ? "Undo fix" : "Fix overlap";
      $("workbenchLayoutLabel").textContent = enabled === null
        ? (safe ? "Safe area on · Preview only" : "Full screen · Preview only")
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
    function loadPreview(url) {
      current = url;
      var isSample = url === sample;
      // Samples retain the opaque sandbox. External apps get a scriptless
      // wrapper that permits just their own origin in an inner frame.
      var nextFrame = iframe.cloneNode(false);
      nextFrame.removeAttribute("src");
      nextFrame.removeAttribute("srcdoc");
      nextFrame.setAttribute("sandbox", "allow-scripts allow-forms" + (isSample ? "" : " allow-same-origin"));
      if (isSample) nextFrame.src = sample;
      else nextFrame.srcdoc = previewDocument(url, location.origin);
      iframe.replaceWith(nextFrame);
      iframe = nextFrame;
      $("workbenchExternal").href = $("workbenchMoreExternal").href = url;
      $("workbenchSample").hidden = isSample;
      $("workbenchBuilderSample").hidden = !isSample;
      $("workbenchBuilderLive").hidden = isSample;
      $("workbenchPreviewLabel").textContent = isSample ? "Habitly sample" : new URL(url).host;
      notice.textContent = "";
      notice.hidden = true;
      urlField.removeAttribute("aria-invalid");
      notice.classList.remove("is-error");
      setTab(previewTab);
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
    function setTab(tab) {
      var showingFiles = tab === filesTab;
      tabs.forEach(function (item) { item.setAttribute("aria-selected", String(tab === item)); item.tabIndex = tab === item ? 0 : -1; });
      preview.hidden = showingFiles; filesView.hidden = !showingFiles; $("workbenchDeviceTools").hidden = showingFiles;
      if (showingFiles) renderFiles(); else fit();
    }
    tabs.forEach(function (tab) {
      tab.addEventListener("click", function () { setTab(tab); });
      tab.addEventListener("keydown", function (e) {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
        e.preventDefault(); var next = e.key === "Home" ? previewTab : e.key === "End" ? filesTab : tab === previewTab ? filesTab : previewTab;
        setTab(next); next.focus();
      });
    });
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      try { loadPreview(previewUrl(urlField.value, location.origin)); }
      catch (err) { notice.textContent = err.message; notice.hidden = false; notice.classList.add("is-error"); urlField.setAttribute("aria-invalid", "true"); }
    });
    urlField.addEventListener("input", function () {
      if (urlField.hasAttribute("aria-invalid")) { urlField.removeAttribute("aria-invalid"); notice.hidden = true; }
    });
    $("workbenchReload").addEventListener("click", function () { loadPreview(current); });
    $("workbenchSample").addEventListener("click", function () { urlField.value = ""; loadPreview(sample); });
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
      if (item.dataset.more === "reload") loadPreview(current);
      else if (item.dataset.more === "sample") { urlField.value = ""; loadPreview(sample); }
      else if (item.dataset.more === "files") setTab(filesTab);
    });
    document.addEventListener("click", function (e) { if (more.open && !more.contains(e.target)) more.open = false; });
    more.addEventListener("keydown", function (e) { if (e.key === "Escape" && more.open) { more.open = false; more.querySelector("summary").focus(); } });
    new ResizeObserver(fit).observe(well);
    layoutChanged(null, false);
    fit();
    return {
      layoutChanged: layoutChanged,
      showFiles: function () { document.body.dataset.pane = "preview"; setTab(filesTab); filesTab.focus(); window.dispatchEvent(new Event("studio:pane")); },
      filesChanged: function () { if (!filesView.hidden) renderFiles(); }
    };
  }
  return { previewUrl: previewUrl, previewDocument: previewDocument, fitDevice: fitDevice, clockText: clockText, panOffset: panOffset, authCallback: authCallback, migrationReturn: migrationReturn, mount: mount };
});
