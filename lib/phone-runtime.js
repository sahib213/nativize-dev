// Serialized into the packaged app. Keep install self-contained.
(function (install) {
  if (typeof module !== "undefined" && module.exports) module.exports = install;
  else window.NativizePhoneRuntime = install;
})(function install(config) {
  "use strict";
  const cap = window.Capacitor;
  if (!cap?.isNativePlatform?.() || window.__nativizePhoneInstalled) return;
  window.__nativizePhoneInstalled = true;
  const {App, FirebaseMessaging, Browser, AppLauncher} = cap.Plugins || {};
  let notice;

  // A missing native plugin must not prevent independent features from starting.
  function attempt(action, failed = () => {}) {
    try { Promise.resolve(action()).catch(failed); } catch { failed(); }
  }
  function listen(plugin, name, handler) {
    if (plugin) attempt(() => plugin.addListener(name, handler));
  }

  // No route, token, or notification contents are written to storage.
  function once(key) {
    try {
      if (sessionStorage.getItem(key)) return false;
      sessionStorage.setItem(key, "1");
    } catch { /* private storage unavailable */ }
    return true;
  }
  function parsePath(path) {
    if (typeof path !== "string" || path.length > 4096 || !/^\/(?!\/)/.test(path) ||
        /[\s\\\x00-\x1f\x7f]/.test(path)) return;
    try {
      const raw = path.split(/[?#]/, 1)[0];
      const decoded = decodeURIComponent(raw);
      if (/[\\%\x00-\x1f\x7f]/.test(decoded) || decoded.includes("//") ||
          /%2f/i.test(raw) || decoded.split("/").some(s => s === "." || s === "..")) return;
      if (/[\x00-\x1f\x7f]/.test(decodeURIComponent(path))) return;
      return {decoded, url:new URL(path, location.href)};
    } catch { /* malformed URL */ }
  }
  function navigate(url) {
    if (url.href === location.href) return;
    history.pushState(null, "", url.href);
    dispatchEvent(new PopStateEvent("popstate", {state:history.state}));
  }
  let returning = false;
  async function completeAuth(url) {
    if (returning) return;
    returning = true;
    // The same callback can arrive through both native launch and foreground events.
    // A PKCE code is single-use. For errors, state identifies the login attempt.
    // Keep only a bounded set of session fingerprints, never the private URL.
    try {
      const params = url.searchParams;
      const identity = params.has("code") ? ["code", params.get("code")] :
        ["error", params.get("error"), params.get("state")];
      const bytes = new TextEncoder().encode(JSON.stringify(identity));
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      const fingerprint = btoa(String.fromCharCode(...new Uint8Array(hash)));
      const key = "nativize:auth-returns";
      const previous = JSON.parse(sessionStorage.getItem(key) || "[]");
      if (previous.includes(fingerprint)) {
        returning = false;
        return;
      }
      sessionStorage.setItem(key, JSON.stringify([...previous.slice(-63), fingerprint]));
    } catch { /* Some webviews lack secure-context hashing or storage. */ }
    location.replace(url.href);
  }
  function openLink(event) {
    const prefix = "https://" + config.host;
    if (typeof event?.url !== "string" || !event.url.startsWith(prefix + "/")) return;
    const path = event.url.slice(prefix.length);
    const route = parsePath(path);
    if (!route) return;
    const {url} = route;
    if (config.links && url.pathname.startsWith("/app/")) return navigate(url);
    if (!config.auth || url.pathname !== "/auth/callback" || path.includes("#")) return;
    const params = url.searchParams;
    for (const key of params.keys()) {
      if (!["code", "state", "error", "error_code", "error_description"].includes(key) ||
          params.getAll(key).length !== 1) return;
    }
    if (params.has("code") === params.has("error") ||
        !(params.get("code") || params.get("error")) || url.href === location.href) return;
    // Start the app on its callback so its existing PKCE client can redeem the code.
    attempt(() => completeAuth(url));
  }
  if (config.auth || config.links) {
    listen(App, "appUrlOpen", openLink);
    if (App) attempt(async () => {
      const launch = await App.getLaunchUrl();
      if (launch?.url && once("nativize:launch")) openLink(launch);
    });
  }
  if (config.pushTap) {
    const taps = new Set();
    listen(FirebaseMessaging, "notificationActionPerformed", event => {
      const n = event?.notification;
      const route = parsePath(n?.data?.path);
      if (!route || /^\/auth(?:\/|$)/i.test(route.decoded)) return;
      const key = n.id || route.url.href;
      if (taps.has(key)) return;
      taps.add(key);
      if (taps.size > 64) taps.delete(taps.values().next().value);
      navigate(route.url);
    });
  }

  if (config.external) {
    window.addEventListener("click", event => {
      if (event.defaultPrevented || event.button || event.ctrlKey || event.shiftKey ||
          event.metaKey || event.altKey) return;
      const a = event.composedPath().find(el => el.matches?.("a[href]"));
      if (!a || a.hasAttribute("download")) return;
      let url;
      try { url = new URL(a.href, location.href); } catch { return; }
      if (url.protocol === location.protocol && url.host === location.host) return;
      event.preventDefault();
      if (url.username || url.password) return;
      if (url.protocol === "https:" && Browser) {
        attempt(() => Browser.open({url:url.href}), () => attempt(() => AppLauncher.openUrl({url:url.href})));
      } else if (/^(tel|mailto|sms):$/.test(url.protocol) && AppLauncher) {
        attempt(() => AppLauncher.openUrl({url:url.href}));
      }
    });
  }
  if (config.androidBack && cap.getPlatform() === "android") {
    listen(App, "backButton", event => {
      if (!dispatchEvent(new Event("nativize:back", {cancelable:true}))) return;
      const dialog = Array.from(document.querySelectorAll("dialog[open]")).pop();
      if (notice) dismiss();
      else if (dialog) {
        if (dialog.requestClose) dialog.requestClose();
        else if (dialog.dispatchEvent(new Event("cancel", {cancelable:true}))) dialog.close();
      } else if (event.canGoBack) history.back();
      else attempt(() => App.minimizeApp());
    });
  }

  if (config.keyboard) {
    const viewport = window.visualViewport;
    function reveal() {
      const field = document.activeElement;
      if (!field || !(field.matches("input:not([type=hidden]),textarea") || field.isContentEditable)) return;
      const bounds = field.getBoundingClientRect();
      const top = viewport?.offsetTop || 0;
      const bottom = top + (viewport?.height || innerHeight);
      if (bounds.top < top || bounds.bottom > bottom) {
        field.scrollIntoView({block:"nearest", inline:"nearest"});
        const rect = field.getBoundingClientRect();
        if (rect.bottom > bottom) window.scrollBy(0, rect.bottom - bottom);
        else if (rect.top < top) window.scrollBy(0, rect.top - top);
      }
    }
    const schedule = () => requestAnimationFrame(reveal);
    document.addEventListener("focusin", schedule);
    window.addEventListener("resize", schedule);
    viewport?.addEventListener("resize", schedule);
  }

  if (!config.offline && !config.recovery) return;
  function dismiss() {
    notice?.remove();
    notice = null;
  }
  function promptUser(message, label, action) {
    dismiss();
    notice = document.createElement("div");
    const root = notice.attachShadow({mode:"open"});
    root.innerHTML = '<style>' +
      ':host{all:initial;position:fixed;z-index:2147483647;bottom:calc(16px + env(safe-area-inset-bottom));' +
      'left:12px;right:12px;pointer-events:none;color-scheme:light dark}' +
      'div{max-width:380px;display:flex;align-items:center;gap:6px;margin:auto;background:#fff;color:#17181a;' +
      'border:1px solid #0002;box-shadow:0 6px 30px #0002;padding:6px 6px 6px 16px;border-radius:20px;' +
      'font:500 15px/1.3 system-ui;pointer-events:auto}span{flex:1}' +
      'button{border:none;background:none;border-radius:14px;color:inherit;font:inherit;min-width:44px;min-height:44px}' +
      'button:first-of-type{background:#2453cb;color:white;padding:0 14px}button:last-child{font-size:23px}' +
      'button:focus-visible{outline:2px solid currentColor;outline-offset:-4px}' +
      '@media(prefers-color-scheme:dark){div{background:#222326;color:white;border-color:#fff2}' +
      'button:first-of-type{background:#bacfff;color:#13204b}}' +
      '</style><div><span role="status"></span><button></button><button aria-label="Dismiss">×</button></div>';
    const [primary, close] = root.querySelectorAll("button");
    root.querySelector("span").textContent = message;
    primary.textContent = label;
    primary.onclick = action;
    close.onclick = dismiss;
    document.body.appendChild(notice);
  }
  function empty() {
    return !document.body.innerText.trim() &&
      !Array.from(document.body.querySelectorAll("input,textarea,button,select,canvas,img,svg,iframe,video,[contenteditable]"))
        .some(el => el.getClientRects().length);
  }
  function start() {
    if (config.offline) {
      function offline() {
        promptUser("You’re offline", "Retry", () => {
          const unhandled = dispatchEvent(new Event("nativize:retry", {cancelable:true}));
          if (navigator.onLine) {
            dismiss();
            // Only a GET to the app root, never re-submit a request or replace live UI.
            if (unhandled && empty()) location.replace(new URL("/", location.href).href);
          } else if (notice) {
            notice.shadowRoot.querySelector("span").textContent = "Still offline";
          }
        });
      }
      addEventListener("offline", offline);
      addEventListener("online", dismiss);
      if (!navigator.onLine) offline();
    }
    if (config.recovery) {
      let timer;
      function schedule() {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (document.hidden || notice || !navigator.onLine || !empty()) return;
          try { if (sessionStorage.getItem("nativize:restart")) return; } catch { return; }
          promptUser("App not loading?", "Restart", () => {
            dismiss();
            if (empty() && once("nativize:restart")) location.replace(new URL("/", location.href).href);
          });
        }, 5000);
      }
      addEventListener("pageshow", schedule);
      addEventListener("online", schedule);
      document.addEventListener("visibilitychange", schedule);
      listen(App, "resume", schedule);
      schedule();
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, {once:true});
  else start();
});
