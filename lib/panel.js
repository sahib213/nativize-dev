/*
 * Nativize panel UI — shadow-DOM, dependency-free.
 *
 * Renders a floating launcher button + a glassmorphism panel inside a
 * shadow root so Lovable's (or any host page's) CSS can never bleed in.
 *
 * Reused verbatim by:
 *   - src/content.js   (real extension, real callbacks)
 *   - tools/harness.html (browser preview + screenshots, stub callbacks)
 *
 * API:
 *   NativizePanel.mount({
 *     mountInto,   // element to attach the host to (default document.body)
 *     initial,     // { appName, appId, githubRepo, webDir, enablePush, token, signedIn, planId }
 *     authRequired,// bool: require Supabase/GitHub sign-in before builder actions
 *     onDownload,  // async (config) => void
 *     onPush,      // async (config, token) => ({ url } | void)
 *     onChange,    // (state) => void   (persist hook; optional)
 *     openNow      // bool: render with panel already open (handy for screenshots)
 *     embedded     // bool: render inline in Studio without floating chrome
 *   }) => { open, close, destroy, getState, setStatus, setPlan, root }
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.NativizePanel = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var STYLE = `
  :host { all: initial; }
  *, *::before, *::after { box-sizing: border-box; }

  .nz-fab {
    position: fixed; right: 22px; bottom: 22px; z-index: 2147483646;
    width: 56px; height: 56px; border-radius: 16px; border: none; cursor: pointer;
    background: linear-gradient(135deg, #7c3aed 0%, #4f46e5 50%, #2563eb 100%);
    box-shadow: 0 10px 30px rgba(79,70,229,.45), inset 0 1px 0 rgba(255,255,255,.25);
    display: grid; place-items: center; transition: transform .15s ease, box-shadow .15s ease;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
  }
  .nz-fab:hover { transform: translateY(-2px) scale(1.04); box-shadow: 0 14px 38px rgba(79,70,229,.6); }
  .nz-fab svg { width: 26px; height: 26px; }

  .nz-panel {
    position: fixed; right: 22px; bottom: 90px; z-index: 2147483647;
    width: min(410px, calc(100vw - 28px)); max-height: 82vh; overflow: hidden; display: none;
    border-radius: 22px; color: #e8e8f0;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: rgba(17, 17, 28, 0.78);
    backdrop-filter: blur(22px) saturate(160%);
    -webkit-backdrop-filter: blur(22px) saturate(160%);
    border: 1px solid rgba(255,255,255,.10);
    box-shadow: 0 24px 70px rgba(0,0,0,.55);
    animation: nz-in .18s ease;
  }
  .nz-panel.nz-show { display: block; }
  @keyframes nz-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }

  .nz-header {
    padding: 20px 22px 18px;
    background: linear-gradient(135deg, rgba(124,58,237,.95), rgba(37,99,235,.92));
    position: relative;
  }
  .nz-header h1 { margin: 0; font-size: 17px; font-weight: 700; letter-spacing: .2px; display: flex; align-items: center; gap: 8px; }
  .nz-header p { margin: 4px 0 0; font-size: 12px; opacity: .85; }
  .nz-close {
    position: absolute; top: 14px; right: 14px; width: 26px; height: 26px; border-radius: 8px;
    border: none; cursor: pointer; color: #fff; background: rgba(255,255,255,.16); font-size: 15px; line-height: 1;
  }
  .nz-close:hover { background: rgba(255,255,255,.28); }

  .nz-body { padding: 18px 22px 22px; overflow-y: auto; max-height: calc(82vh - 82px); }

  .nz-field { margin-bottom: 15px; }
  .nz-field label { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: .6px; color: #9aa0b4; margin-bottom: 6px; }
  .nz-field input[type="text"], .nz-field input[type="password"] {
    width: 100%; padding: 11px 12px; border-radius: 11px; font-size: 13px;
    background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.12); color: #f2f2f7; outline: none;
    transition: border-color .15s ease, background .15s ease;
  }
  .nz-field input[type="text"]:focus, .nz-field input[type="password"]:focus { border-color: #7c3aed; background: rgba(124,58,237,.08); }
  .nz-field textarea {
    width: 100%; padding: 11px 12px; border-radius: 11px; font-size: 12px; resize: vertical; min-height: 64px;
    background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.12); color: #f2f2f7; outline: none;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .nz-field textarea:focus { border-color: #7c3aed; background: rgba(124,58,237,.08); }
  .nz-field input[type="file"] { width: 100%; font-size: 11.5px; color: #9aa0b4; }
  .nz-hint { font-size: 11px; line-height: 1.45; color: #72798f; margin-top: 5px; }
  .nz-sub { margin: 12px 0 0 0; padding: 14px; border-radius: 14px; background: rgba(255,255,255,.035); border: 1px solid rgba(255,255,255,.08); display: none; }
  .nz-sub.nz-show { display: block; }
  .nz-subhead { font-size: 11.5px; font-weight: 700; color: #c4b5fd; margin: 0 0 8px; letter-spacing: .3px; }
  .nz-divider { height: 1px; background: rgba(255,255,255,.08); margin: 14px 0 12px; }

  .nz-toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0 6px; }
  .nz-toggle-row .nz-tlabel { font-size: 13.5px; line-height: 1.25; font-weight: 650; color: #f1eff8; }
  .nz-toggle-row .nz-tsub { font-size: 11.5px; line-height: 1.35; color: #8d94a8; margin-top: 4px; }
  .nz-switch { position: relative; width: 44px; height: 25px; flex: 0 0 auto; cursor: pointer; }
  .nz-switch input { opacity: 0; width: 0; height: 0; }
  .nz-slider {
    position: absolute; inset: 0; border-radius: 999px; background: rgba(255,255,255,.16);
    transition: background .2s ease;
  }
  .nz-slider::before {
    content: ""; position: absolute; left: 3px; top: 3px; width: 19px; height: 19px; border-radius: 50%;
    background: #fff; transition: transform .2s ease; box-shadow: 0 2px 6px rgba(0,0,0,.4);
  }
  .nz-switch input:checked + .nz-slider { background: linear-gradient(135deg, #7c3aed, #2563eb); }
  .nz-switch input:checked + .nz-slider::before { transform: translateX(19px); }

  .nz-actions { display: flex; gap: 10px; margin-top: 18px; }
  .nz-btn {
    flex: 1; padding: 11px 12px; border-radius: 11px; border: none; cursor: pointer; font-size: 13px; font-weight: 600;
    transition: transform .12s ease, filter .12s ease; color: #fff;
  }
  .nz-btn:active { transform: scale(.97); }
  .nz-btn-primary { background: linear-gradient(135deg, #7c3aed, #2563eb); box-shadow: 0 8px 22px rgba(79,70,229,.4); }
  .nz-btn-primary:hover { filter: brightness(1.08); }
  .nz-btn-ghost { background: rgba(255,255,255,.07); border: 1px solid rgba(255,255,255,.14); }
  .nz-btn-ghost:hover { background: rgba(255,255,255,.12); }
  .nz-btn[disabled] { opacity: .5; cursor: not-allowed; }

  .nz-status { margin: 12px 0 6px; font-size: 12px; min-height: 16px; }
  .nz-status.err { color: #ff8a8a; }
  .nz-status.ok { color: #7ee2a8; }

  .nz-success {
    display: none; padding: 28px 22px 26px; text-align: center; color: #f5f3ff;
    max-height: calc(80vh - 126px); overflow-y: auto; overscroll-behavior: contain;
  }
  .nz-success.nz-show { display: block; animation: nz-in .2s ease; }
  .nz-success .nz-check {
    width: 58px; height: 58px; margin: 0 auto 14px; border-radius: 50%;
    background: linear-gradient(135deg, #22c55e, #16a34a); display: grid; place-items: center;
    box-shadow: 0 10px 28px rgba(34,197,94,.4);
  }
  .nz-success h2 { margin: 0 0 6px; font-size: 17px; }
  .nz-success-msg { margin: 0 0 16px; font-size: 12.5px; color: #d8d3ee; line-height: 1.55; overflow-wrap: anywhere; }
  .nz-success-msg b, .nz-success-msg code { color: #fff; }
  .nz-success a { color: #a78bfa; word-break: break-all; }

  .nz-foot { padding: 10px 20px 14px; font-size: 10.5px; color: #646a7e; text-align: center; border-top: 1px solid rgba(255,255,255,.06); }
  `;

  function el(doc, tag, attrs, html) {
    var n = doc.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    if (html != null) n.innerHTML = html;
    return n;
  }

  function iconUp(px) {
    return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="#fff" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M12 6v8"/><path d="M9 9l3-3 3 3"/></svg>';
  }
  var ICON_FAB = iconUp(26);

  var ICON_CHECK =
    '<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>';

  var ICON_GH =
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" style="margin-right:7px;vertical-align:-2px"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>';

  function mount(opts) {
    opts = opts || {};
    var doc = (opts.mountInto && opts.mountInto.ownerDocument) || document;
    var parent = opts.mountInto || doc.body;
    var initial = opts.initial || {};
    var authRequired = opts.authRequired === true;
    var embedded = opts.embedded === true;
    var signedIn = initial.signedIn === true || (!authRequired && !!(initial.token && initial.token.length));
    var planId = String(initial.planId || "free").toLowerCase();
    var authLocked = false;
    var githubToken = String(initial.token || "");

    // Host element + shadow root: host-page CSS cannot bleed into the panel.
    var host = el(doc, "div", { "data-nativize": "host" });
    parent.appendChild(host);
    var shadow = host.attachShadow({ mode: "open" });

    var style = doc.createElement("style");
    style.textContent = STYLE +
      ".nz-actions-stack{flex-direction:column;gap:7px}" +
      ".nz-btn-hero{width:100%;font-size:15px;padding:13px 16px;font-weight:700}" +
      ".nz-build-sub{text-align:left;margin-top:3px}" +
      ".nz-advanced{margin-top:12px;border:1px solid rgba(255,255,255,.09);border-radius:16px;" +
        "background:linear-gradient(180deg,rgba(255,255,255,.045),rgba(255,255,255,.022));overflow:hidden;" +
        "box-shadow:inset 0 1px 0 rgba(255,255,255,.04)}" +
      ".nz-link{background:none;border:none;color:#a9a3c9;font-size:12px;cursor:pointer;padding:2px 0}" +
      ".nz-link:hover{color:#d8d3ee}" +
      ".nz-section-toggle{width:100%;display:flex;align-items:center;justify-content:space-between;gap:14px;" +
        "padding:14px 15px;text-align:left;color:#ece9f6;background:transparent}" +
      ".nz-section-copy{display:flex;flex-direction:column;gap:3px;min-width:0}" +
      ".nz-section-copy b{font-size:13.5px;line-height:1.2;font-weight:760;color:#f4f1ff}" +
      ".nz-section-copy small{font-size:11.2px;line-height:1.35;font-weight:500;color:#8d94a8;white-space:normal;text-transform:none;letter-spacing:0}" +
      ".nz-chevron{flex:0 0 auto;width:24px;height:24px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;" +
        "position:relative;background:rgba(255,255,255,.06);color:#a9a3c9}" +
      ".nz-chevron::before{content:\"\";width:7px;height:7px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;" +
        "transform:translateY(-1px) rotate(45deg)}" +
      ".nz-section-toggle:hover{background:rgba(255,255,255,.045);color:#fff}" +
      ".nz-section-toggle:hover .nz-chevron{background:rgba(255,255,255,.1);color:#fff}" +
      ".nz-advBody{display:none;padding:0 15px 15px;margin-top:0}" +
      ".nz-advBody.nz-show{display:block}" +
      ".nz-arts{display:flex;flex-direction:column;gap:8px;margin:14px 0}" +
      ".nz-art{display:flex;flex-direction:column;gap:3px;width:100%;padding:12px 14px;border-radius:12px;" +
        "border:1px solid rgba(167,139,250,.42);background:linear-gradient(135deg,rgba(124,58,237,.92),rgba(37,99,235,.88));" +
        "color:#fff;text-decoration:none;text-align:left;cursor:pointer;box-shadow:0 10px 24px rgba(37,99,235,.22)}" +
      ".nz-art-main{font-weight:750;font-size:13.5px;color:#fff}" +
      ".nz-art-note{font-size:11.5px;color:#eef2ff;opacity:.94}" +
      ".nz-art:hover{filter:brightness(1.08);transform:translateY(-1px)}" +
      ".nz-art[disabled]{opacity:.72;cursor:wait;transform:none}" +
      ".nz-art-locked{border-color:rgba(148,163,184,.28);background:rgba(148,163,184,.11);box-shadow:none;color:#dbe4f0;cursor:not-allowed}" +
      ".nz-art-locked[disabled]{opacity:1;cursor:not-allowed}" +
      ".nz-auth{margin-bottom:16px;text-align:center}" +
      ".nz-btn-gh{width:100%;display:inline-flex;align-items:center;justify-content:center;padding:11px 16px;" +
        "border:1px solid rgba(255,255,255,.18);border-radius:11px;background:#1b1726;color:#fff;font-weight:650;font-size:13.5px;cursor:pointer}" +
      ".nz-btn-gh:hover{background:#241f33}" +
      ".nz-signed{font-size:13px;color:#6ee7b7;font-weight:600;padding:11px 12px;background:rgba(110,231,183,.08);border-radius:12px}" +
      ".nz-signed .nz-link{color:#9b94b8;margin-left:4px}" +
      ".nz-auth-lock{display:none;margin:-4px 0 13px;padding:10px 12px;border-radius:11px;text-align:left;" +
        "background:rgba(252,211,77,.1);border:1px solid rgba(252,211,77,.24);color:#fcd34d;font-size:12px;line-height:1.45}" +
      ".nz-auth-lock.nz-show{display:block}" +
      ".nz-paid-lock{display:none;margin:10px 0 4px;padding:10px 12px;border-radius:11px;text-align:left;" +
        "background:rgba(96,165,250,.11);border:1px solid rgba(96,165,250,.26);color:#bfdbfe;font-size:11.5px;line-height:1.45}" +
      ".nz-paid-lock.nz-show{display:block}" +
      ".nz-lock-badge{display:inline-flex;align-items:center;gap:4px;margin-left:6px;padding:2px 6px;border-radius:999px;" +
        "background:rgba(96,165,250,.16);color:#bfdbfe;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.04em}" +
      // ---- build progress ----
      ".nz-prog{margin-top:13px;padding:13px;border:1px solid rgba(255,255,255,.09);border-radius:13px;background:rgba(255,255,255,.025)}" +
      ".nz-prog-top{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:10px}" +
      ".nz-prog-stage-wrap{min-width:0;display:flex;flex-direction:column;gap:3px}" +
      ".nz-prog-stage{font-size:13px;font-weight:700;color:#ece9f6;line-height:1.25}" +
      ".nz-prog-detail{font-size:11.5px;color:#aaa3c4;line-height:1.35}" +
      ".nz-prog-time{font-size:12px;color:#9b94b8;font-variant-numeric:tabular-nums;white-space:nowrap}" +
      ".nz-prog-bar{height:7px;border-radius:999px;background:rgba(255,255,255,.1);overflow:hidden;position:relative}" +
      ".nz-prog-fill{display:block;height:100%;width:0%;border-radius:999px;background:linear-gradient(90deg,#8b5cf6,#ec4899,#22c55e);" +
        "box-shadow:0 0 18px rgba(139,92,246,.38);transition:width .55s cubic-bezier(.22,1,.36,1)}" +
      ".nz-step-list{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:5px;margin-top:10px}" +
      ".nz-step-item{display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:4px;min-width:0;padding:6px 3px;border-radius:10px;" +
        "border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.025);transition:border-color .3s,background .3s}" +
      ".nz-step-num{width:22px;height:22px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;" +
        "font-size:11px;font-weight:800;color:#8d86aa;background:rgba(255,255,255,.08)}" +
      ".nz-step-copy{font-size:9.5px;color:#a9a3c9;line-height:1.1;text-align:center;min-height:20px;overflow-wrap:anywhere}" +
      ".nz-step-item.on{border-color:rgba(139,92,246,.38);background:rgba(139,92,246,.1)}" +
      ".nz-step-item.on .nz-step-num{color:#fff;background:linear-gradient(135deg,#8b5cf6,#ec4899)}" +
      ".nz-step-item.on .nz-step-copy{color:#ece9f6}" +
      ".nz-step-item.cur{box-shadow:0 0 0 1px rgba(236,72,153,.14);animation:nzpulse 1.1s ease-in-out infinite}" +
      "@keyframes nzpulse{50%{opacity:.45}}" +
      ".nz-prog-note{font-size:11px;color:#8c85ab;margin-top:9px}" +
      // ---- permissions ----
      ".nz-perm{margin-top:10px;padding:10px 11px;border:1px solid rgba(255,255,255,.08);border-radius:11px;background:rgba(255,255,255,.02)}" +
      ".nz-perm-top{display:flex;align-items:center;justify-content:space-between;gap:10px}" +
      ".nz-perm-name{font-size:13px;font-weight:600;color:#ece9f6}" +
      ".nz-perm-desc{margin-top:8px;display:none}" +
      ".nz-perm-desc.nz-show{display:block}" +
      ".nz-perm-desc input{width:100%;padding:8px 10px;border-radius:9px;border:1px solid rgba(255,255,255,.1);background:rgba(8,7,12,.7);color:#fff;font-size:12.5px}" +
      ".nz-perm-desc input:focus{outline:none;border-color:#a855f7}" +
      ".nz-perm-desc input.nz-bad{border-color:#fca5a5}" +
      ".nz-perm-miss{font-size:11px;color:#fca5a5;margin-top:5px}" +
      ".nz-permwarn{margin-top:12px;padding:10px 12px;border-radius:10px;background:rgba(252,165,165,.1);" +
        "border:1px solid rgba(252,165,165,.3);color:#fca5a5;font-size:12px;line-height:1.5}";
    shadow.appendChild(style);
    if (embedded) {
      var inline = doc.createElement("style");
      inline.textContent = `
        :host{display:block;color-scheme:dark} .nz-fab,.nz-header,.nz-foot,.nz-auth,.nz-auth-lock,[data-studio-owned]{display:none!important}
        .nz-panel,.nz-panel.nz-show{display:block;position:static;width:100%;height:auto;max-height:none;overflow:visible;border:0;border-radius:0;background:transparent;backdrop-filter:none;box-shadow:none;animation:none;font:inherit;color:var(--wb-text)}
        .nz-body,.nz-success{padding:0;max-height:none;overflow:visible}.nz-success{text-align:left}.nz-success .nz-check{display:none}.nz-success h2{font-size:14px;font-weight:600}
        .nz-panel,.nz-panel *{font-family:Geist,system-ui,sans-serif!important}
        .nz-native-list{border-bottom:1px solid var(--wb-line)}
        :host([data-brand-only]) .nz-native-list>.nz-advanced:not(:first-child),
        :host([data-brand-only]) :is(#nz-brandToggle,#nz-brandBody>.nz-toggle-row,#nz-brandBody>.nz-divider,#nz-brandBody>.nz-hint){display:none}
        :host([data-brand-only]) #nz-brandBody{display:block;padding:0}
        :host([data-brand-only]) :is(.nz-advanced,.nz-native-list){border:0}
        :host([data-brand-only]) #nz-logo{max-width:100%}
        :host([data-brand-only]) #nz-logo::file-selector-button{color:var(--wb-text);background:var(--wb-raised);border:1px solid var(--wb-edge);border-radius:8px;min-height:38px;padding:0 12px;margin-right:10px;cursor:pointer}
        :host([data-brand-only]) #nz-brandBody .nz-field:last-of-type{margin-bottom:0}
        :host([data-brand-only]) #nz-logoInfo{overflow-wrap:anywhere;min-width:0}
        .nz-advanced{border:0;border-top:1px solid var(--wb-line);border-radius:0;background:transparent;box-shadow:none;margin:0;overflow:visible}
        .nz-section-toggle{min-height:56px;padding:11px 2px}.nz-section-toggle:hover{background:transparent}.nz-section-toggle:hover b{color:var(--wb-accent)}
        .nz-section-copy b{font-size:13px;font-weight:500;color:var(--wb-text)}.nz-section-copy small{font-size:12px}
        .nz-section-copy small,.nz-hint,.nz-tsub,.nz-toggle-row .nz-tsub,.nz-prog-detail{color:var(--wb-faint)!important}
        .nz-chevron,.nz-section-toggle:hover .nz-chevron{width:16px;height:16px;background:transparent;color:var(--wb-faint)}.nz-chevron::before{width:6px;height:6px;border-width:1.5px}
        .nz-section-toggle[aria-expanded=true] .nz-chevron::before{transform:translateY(2px) rotate(225deg)}
        .nz-advBody{padding:0 2px 16px}.nz-sub,.nz-perm{border-color:var(--wb-line);background:transparent;border-radius:8px}.nz-perm-name,.nz-toggle-row .nz-tlabel{font-size:13px;font-weight:500;color:var(--wb-text)}
        .nz-hint{font-size:12px}.nz-field{margin-bottom:14px}.nz-field label,.nz-subhead{font-size:12px;font-weight:500;text-transform:none;letter-spacing:0;color:var(--wb-muted);margin-bottom:6px}
        .nz-field input[type=text],.nz-field input[type=password],.nz-field textarea,.nz-perm-desc input{border-radius:8px;background:var(--wb-field);border-color:var(--wb-field-line);color:var(--wb-text);font-size:13px;min-height:36px}
        .nz-field input:focus,.nz-field textarea:focus,.nz-perm-desc input:focus{background:var(--wb-field);border-color:var(--wb-field-line)}.nz-field input::placeholder,.nz-perm-desc input::placeholder{color:var(--wb-faint);opacity:1}
        .nz-slider{background:#3A3A42}.nz-switch input:checked+.nz-slider{background:var(--wb-accent)}.nz-switch input:checked+.nz-slider::before{background:var(--wb-ink)}.nz-switch input:focus-visible+.nz-slider{outline:2px solid var(--wb-focus);outline-offset:2px}
        .nz-btn{min-height:36px;padding:8px 12px;border-radius:8px;border:1px solid #3A3A42;background:#1C1C20;box-shadow:none;font-size:13px;font-weight:500;color:var(--wb-text)}.nz-btn:hover{background:#26262B}
        .nz-paid-lock{margin:0 0 12px;border:0;padding:0;background:transparent;color:var(--wb-muted);font-size:12px}.nz-lock-badge{background:#232327;color:var(--wb-muted);text-transform:none;letter-spacing:0;font-weight:500}
        .nz-permwarn{border:0;padding:0;background:transparent}.nz-permwarn,.nz-perm-miss,.nz-status.err{color:var(--wb-bad)}.nz-status.ok{color:var(--wb-good)}
        .nz-status:empty{display:none}.nz-status{line-height:1.45;overflow-wrap:anywhere;font-size:12px}
        button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--wb-focus);outline-offset:2px}
        @media (prefers-reduced-motion:reduce){*,*::before{transition:none!important;animation:none!important}}
      `;
      shadow.appendChild(inline);
    }

    // ---- Launcher button ----
    var fab = el(doc, "button", { class: "nz-fab", title: "Nativize", "aria-label": "Open Nativize" }, ICON_FAB);
    shadow.appendChild(fab);

    // ---- Panel ----
    var panel = el(doc, "div", { class: "nz-panel", role: embedded ? "region" : "dialog", "aria-label": embedded ? "Build configuration" : "Nativize" });
    panel.innerHTML =
      '<div class="nz-header">' +
        '<h1>' + iconUp(18) + 'Nativize</h1>' +
        '<p>Ship this Lovable app to the App Store &amp; Play Store</p>' +
        '<button class="nz-close" aria-label="Close">&times;</button>' +
      '</div>' +
      '<div class="nz-body">' +
        // ---- Sign in with GitHub (one click, via Supabase) ----
        '<div class="nz-auth">' +
          '<button class="nz-btn nz-btn-gh" id="nz-signinBtn">' + ICON_GH + 'Sign in with GitHub</button>' +
          '<div class="nz-signed" id="nz-signedIn" style="display:none">✓ Connected to GitHub · <button class="nz-link" id="nz-signout" type="button">sign out</button></div>' +
          '<div class="nz-hint" id="nz-authHint">Sign in before generating an app so Supabase can verify your Nativize plan.</div>' +
        '</div>' +
        '<div class="nz-auth-lock" id="nz-authLock">Sign in with GitHub first so Supabase can verify your Nativize plan before you make an app.</div>' +
        // ---- Essentials ----
        '<div class="nz-field"><label for="nz-appName">App name</label>' +
          '<input type="text" id="nz-appName" maxlength="80" placeholder="My Lovable App"></div>' +
        '<div class="nz-field"><label for="nz-repo">GitHub repo (owner/repo)</label>' +
          '<input type="text" id="nz-repo" maxlength="140" placeholder="octocat/my-app"></div>' +
        // ---- Build (hero) ----
        '<div class="nz-actions nz-actions-stack">' +
          '<button class="nz-btn nz-btn-primary nz-btn-hero" id="nz-buildBtn">Build iOS App</button>' +
          '<div class="nz-hint nz-build-sub">Free builds a watermarked <b>iOS</b> app. Paid plans unlock Android, Mac, Windows, permissions, uploads, and no watermark.</div>' +
        '</div>' +
        '<div class="nz-status" id="nz-status"></div>' +
        // ---- App settings (collapsed) ----
        '<div class="nz-advanced">' +
          '<button class="nz-link nz-section-toggle" id="nz-optToggle" type="button"><span class="nz-section-copy"><b>App settings</b><small>Bundle ID and web build folder</small></span><span class="nz-chevron"></span></button>' +
          '<div class="nz-advBody" id="nz-optBody">' +
            '<div class="nz-field"><label for="nz-appId">App ID (reverse-DNS)</label>' +
              '<input type="text" id="nz-appId" maxlength="120" placeholder="app.lovable.myapp">' +
              '<div class="nz-hint">Must match your App Store / Play bundle identifier.</div></div>' +
            '<div class="nz-field" style="margin-bottom:0"><label for="nz-webDir">Web build dir</label>' +
              '<input type="text" id="nz-webDir" maxlength="120" placeholder="dist"></div>' +
          '</div>' +
        '</div>' +
        // ---- Push notifications (collapsed) ----
        '<div class="nz-advanced">' +
          '<button class="nz-link nz-section-toggle" id="nz-pushToggle" type="button"><span class="nz-section-copy"><b>Push notifications</b><small>Firebase messaging setup</small></span><span class="nz-chevron"></span></button>' +
          '<div class="nz-advBody" id="nz-pushBody">' +
            '<div class="nz-hint">Adds native Firebase messaging setup with a static web-safe import path.</div>' +
            '<div class="nz-toggle-row">' +
              '<div><div class="nz-tlabel">Enable push notifications</div>' +
                '<div class="nz-tsub">Writes the native setup files for iOS and Android.</div></div>' +
              '<label class="nz-switch"><input type="checkbox" id="nz-push"><span class="nz-slider"></span></label>' +
            '</div>' +
            '<div class="nz-sub" id="nz-pushConfig">' +
              '<div class="nz-subhead">Firebase config — required, or push won\'t work</div>' +
              '<div class="nz-field"><label>Android — google-services.json</label><input type="file" id="nz-fcmAndroid" accept=".json,application/json"><div class="nz-hint" id="nz-fcmAndroidInfo">Firebase Console &rarr; Project settings &rarr; your Android app.</div></div>' +
              '<div class="nz-field"><label>iOS — GoogleService-Info.plist</label><input type="file" id="nz-fcmIos" accept=".plist"><div class="nz-hint" id="nz-fcmIosInfo">Firebase Console &rarr; Project settings &rarr; your iOS app.</div></div>' +
              '<div class="nz-hint">These get baked into the build. Leave empty and it uses non-working placeholders. The iOS APNs key in Firebase must be enabled for <b>Sandbox &amp; Production</b>.</div>' +
            '</div>' +
            '<div class="nz-paid-lock" id="nz-pushLock">Paid plan required for push notifications. Choose Starter, Pro, or Max to enable it.</div>' +
          '</div>' +
        '</div>' +
        // ---- Store upload (collapsed) ----
        '<div class="nz-advanced">' +
          '<button class="nz-link nz-section-toggle" id="nz-storeToggle" type="button"><span class="nz-section-copy"><b>Store upload</b><small>TestFlight and Play internal testing</small></span><span class="nz-chevron"></span></button>' +
          '<div class="nz-advBody" id="nz-storeBody">' +
            '<div class="nz-hint">Configure signed upload workflows when you are ready to submit builds.</div>' +
            '<div class="nz-toggle-row">' +
              '<div><div class="nz-tlabel">Auto-upload to stores</div>' +
                '<div class="nz-tsub">Signed build &rarr; TestFlight + Play internal testing</div></div>' +
              '<label class="nz-switch"><input type="checkbox" id="nz-store"><span class="nz-slider"></span></label>' +
            '</div>' +
            '<div class="nz-paid-lock" id="nz-storeLock">Paid plan required for App Store Connect and Google Play upload settings.</div>' +
            '<div class="nz-sub" id="nz-storeWrap">' +
          // ---- iOS / App Store Connect ----
          '<div class="nz-toggle-row" style="padding-top:0">' +
            '<div><div class="nz-tlabel" style="font-size:12.5px">App Store Connect &rarr; TestFlight</div></div>' +
            '<label class="nz-switch"><input type="checkbox" id="nz-ios"><span class="nz-slider"></span></label>' +
          '</div>' +
          '<div class="nz-sub" id="nz-iosWrap">' +
            '<div class="nz-subhead">iOS credentials (App Store Connect API key)</div>' +
            '<div class="nz-field"><label>Key ID</label><input type="text" id="nz-ascKeyId" maxlength="80" placeholder="ABCD123456"></div>' +
            '<div class="nz-field"><label>Issuer ID</label><input type="text" id="nz-ascIssuer" maxlength="80" placeholder="69a6de7e-…"></div>' +
            '<div class="nz-field"><label>Apple Team ID</label><input type="text" id="nz-appleTeam" maxlength="20" placeholder="A1B2C3D4E5"></div>' +
            '<div class="nz-field"><label>API key (.p8 contents)</label><textarea id="nz-ascP8" maxlength="10000" placeholder="-----BEGIN PRIVATE KEY-----&#10;…"></textarea></div>' +
          '</div>' +
          // ---- Android / Google Play ----
          '<div class="nz-toggle-row">' +
            '<div><div class="nz-tlabel" style="font-size:12.5px">Google Play &rarr; Internal testing</div></div>' +
            '<label class="nz-switch"><input type="checkbox" id="nz-android"><span class="nz-slider"></span></label>' +
          '</div>' +
          '<div class="nz-sub" id="nz-androidWrap">' +
            '<div class="nz-subhead">Android credentials</div>' +
            '<div class="nz-field"><label>Upload keystore (.jks / .keystore)</label><input type="file" id="nz-keystore" accept=".jks,.keystore"><div class="nz-hint" id="nz-keystoreInfo">Read in-browser, base64-encoded into a secret.</div></div>' +
            '<div class="nz-field"><label>Keystore password</label><input type="password" id="nz-ksPass" maxlength="256" autocomplete="off"></div>' +
            '<div class="nz-field"><label>Key alias</label><input type="text" id="nz-keyAlias" maxlength="120" placeholder="upload"></div>' +
            '<div class="nz-field"><label>Key password</label><input type="password" id="nz-keyPass" maxlength="256" autocomplete="off"></div>' +
            '<div class="nz-field"><label>Play service account JSON</label><textarea id="nz-playJson" maxlength="20000" placeholder=\'{ "type": "service_account", … }\'></textarea></div>' +
          '</div>' +
              '<div class="nz-hint">Stored only as encrypted GitHub Actions secrets via the API. First Play release must be created manually once (Google requirement).</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
        // ---- App permissions (populated from the catalog at mount) ----
        '<div class="nz-advanced">' +
          '<button class="nz-link nz-section-toggle" id="nz-permToggle" type="button"><span class="nz-section-copy"><b>App permissions</b><small>Camera, location, media, and device access</small></span><span class="nz-chevron"></span></button>' +
          '<div class="nz-advBody" id="nz-permBody">' +
            '<div class="nz-hint">Turn on only what your app needs. iOS requires a short reason for each — write it in plain language. This writes the iOS Info.plist + Android manifest for you.</div>' +
            '<div class="nz-paid-lock" id="nz-permLock">Paid plan required for app permissions. Free builds stay iOS-only with the Nativize watermark.</div>' +
            '<div id="nz-permsList"></div>' +
            '<div class="nz-permwarn" id="nz-permWarn" style="display:none"></div>' +
          '</div>' +
        '</div>' +
        // ---- Social sign-in (populated from the catalog at mount) ----
        '<div class="nz-advanced">' +
          '<button class="nz-link nz-section-toggle" id="nz-socialToggle" type="button"><span class="nz-section-copy"><b>Social sign-in</b><small>Native Apple and Google login</small></span><span class="nz-chevron"></span></button>' +
          '<div class="nz-advBody" id="nz-socialBody">' +
            '<div class="nz-hint">Add native Sign in with Apple / Google. Returns an idToken your app passes to Supabase. We install the plugin, write the iOS URL scheme + Apple entitlement, and drop a ready-to-use helper at <code>src/nativeSocialAuth.ts</code>.</div>' +
            '<div class="nz-paid-lock" id="nz-socialLock">Paid plan required for native Apple and Google sign-in.</div>' +
            '<div id="nz-socialList"></div>' +
            '<div class="nz-permwarn" id="nz-socialWarn" style="display:none"></div>' +
          '</div>' +
        '</div>' +
        // ---- Branding: custom app icon + iOS Dynamic Island header (premium) ----
        '<div class="nz-advanced">' +
          '<button class="nz-link nz-section-toggle" id="nz-brandToggle" type="button"><span class="nz-section-copy"><b>App icon &amp; iOS header</b><small>Logo, splash assets, and native header polish</small></span><span class="nz-chevron"></span></button>' +
          '<div class="nz-advBody" id="nz-brandBody">' +
            '<div class="nz-hint">Upload your logo once. We resize it in your browser and generate every iOS, Android, Mac &amp; Windows app icon for you.</div>' +
            '<div class="nz-paid-lock" id="nz-brandLock">Paid plan required for a custom app icon and the iOS Dynamic Island header.</div>' +
            '<div class="nz-field"><label for="nz-logo">App logo (PNG, JPG or WebP)</label>' +
              '<input type="file" id="nz-logo" accept="image/png,image/jpeg,image/webp">' +
              '<div style="display:flex;align-items:center;gap:12px;margin-top:8px">' +
                '<div id="nz-logoPreview" aria-hidden="true" style="width:56px;height:56px;border-radius:14px;background:#ffffff center/cover no-repeat;border:1px solid rgba(255,255,255,.14);flex:none;display:none"></div>' +
                '<div class="nz-hint" id="nz-logoInfo">Resized to 1024×1024 and used for every app icon.</div>' +
                '<button type="button" class="nz-link" id="nz-logoRemove" hidden>Remove icon</button>' +
              '</div>' +
            '</div>' +
            '<div class="nz-field"><label for="nz-logoBg">Icon background</label>' +
              '<input type="color" id="nz-logoBg" value="#ffffff" style="width:54px;height:34px;padding:2px;background:none;border:1px solid rgba(255,255,255,.14);border-radius:8px;cursor:pointer">' +
              '<div class="nz-hint">iOS app icons can\'t be transparent — your logo sits on this color.</div></div>' +
            '<div class="nz-divider"></div>' +
            '<div class="nz-toggle-row">' +
              '<div><div class="nz-tlabel">iOS Dynamic Island header</div>' +
                '<div class="nz-tsub">A clean frosted bar that fills the notch / Dynamic Island strip</div></div>' +
              '<label class="nz-switch"><input type="checkbox" id="nz-island"><span class="nz-slider"></span></label>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="nz-advanced">' +
          '<button class="nz-link nz-section-toggle" id="nz-advToggle" type="button"><span class="nz-section-copy"><b>Advanced</b><small>Manual setup kit for local projects</small></span><span class="nz-chevron"></span></button>' +
          '<div class="nz-advBody" id="nz-advBody">' +
            '<div class="nz-hint"><b>This is not your built app.</b> It downloads the Capacitor config + setup scripts as a .zip — the recipe you add to your project, then run <code>bash nativize.sh</code> yourself to create the native projects.</div>' +
            '<button class="nz-btn nz-btn-ghost" id="nz-download" style="margin-top:8px">Download setup kit (.zip)</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="nz-success" id="nz-success">' +
        '<div class="nz-check">' + ICON_CHECK + '</div>' +
        '<h2 id="nz-successTitle">Kit generated</h2>' +
        '<div class="nz-success-msg" id="nz-successMsg"></div>' +
        '<button class="nz-btn nz-btn-ghost" id="nz-again" style="max-width:140px;margin:0 auto">Back</button>' +
      '</div>' +
      '<div class="nz-foot">Nativize · Capacitor 8 · runs entirely in your browser</div>';
    shadow.appendChild(panel);

    var $ = function (id) { return shadow.getElementById(id); };
    if (embedded) {
      // Studio has its own project fields, sign-in, builds and store access.
      var body = panel.querySelector(".nz-body");
      var nativeList = el(doc, "div", { class: "nz-native-list" });
      Array.from(body.children).forEach(function (child) { if (child.id !== "nz-status") child.setAttribute("data-studio-owned", ""); });
      ["nz-brandToggle", "nz-permToggle", "nz-pushToggle", "nz-socialToggle", "nz-advToggle"].forEach(function (id) {
        var section = $(id).closest(".nz-advanced");
        section.removeAttribute("data-studio-owned");
        nativeList.appendChild(section);
      });
      body.prepend(nativeList);
      if (initial.hasIcon) $("nz-logoInfo").textContent = "Your last build’s icon is kept until you choose another.";
    }
    var paidPlanIds = { starter: true, pro: true, max: true };
    var paidControlSelector = [
      "#nz-push", "#nz-fcmAndroid", "#nz-fcmIos", "#nz-store", "#nz-ios", "#nz-android", "#nz-keystore",
      "#nz-ascKeyId", "#nz-ascIssuer", "#nz-appleTeam", "#nz-ascP8",
      "#nz-ksPass", "#nz-keyAlias", "#nz-keyPass", "#nz-playJson",
      "#nz-logo", "#nz-logoRemove", "#nz-logoBg", "#nz-island",
      "[data-permtoggle]", "[data-perm]",
      "[data-socialtoggle]", "[data-social]"
    ].join(",");

    function isPaidUi() {
      return paidPlanIds[planId] === true;
    }
    function setPanelVisible(id, on) {
      var el = $(id);
      if (el) el.classList.toggle("nz-show", !!on);
    }
    function clearPaidSelections() {
      $("nz-push").checked = false;
      $("nz-store").checked = false;
      $("nz-ios").checked = false;
      $("nz-android").checked = false;
      if ($("nz-island")) $("nz-island").checked = false;
      setPanelVisible("nz-storeWrap", false);
      setPanelVisible("nz-iosWrap", false);
      setPanelVisible("nz-androidWrap", false);
      Array.prototype.forEach.call(shadow.querySelectorAll("[data-permtoggle]"), function (cb) { cb.checked = false; });
      Array.prototype.forEach.call(shadow.querySelectorAll('[id^="pd-"]'), function (box) { box.classList.remove("nz-show"); });
      Array.prototype.forEach.call(shadow.querySelectorAll("[data-socialtoggle]"), function (cb) { cb.checked = false; });
      Array.prototype.forEach.call(shadow.querySelectorAll('[id^="sd-"]'), function (box) { box.classList.remove("nz-show"); });
    }
    function applyControlLocks() {
      var planLocked = !isPaidUi();
      if (planLocked) clearPaidSelections();
      var buildBtn = $("nz-buildBtn");
      if (buildBtn) buildBtn.textContent = isPaidUi() ? "Build App Files" : "Build iOS App";
      setPanelVisible("nz-pushLock", planLocked);
      setPanelVisible("nz-permLock", planLocked);
      setPanelVisible("nz-storeLock", planLocked);
      setPanelVisible("nz-socialLock", planLocked);
      setPanelVisible("nz-brandLock", planLocked);
      Array.prototype.forEach.call(shadow.querySelectorAll("input, textarea, select, button"), function (control) {
        if (!control) return;
        if (control.id === "nz-signinBtn" || control.id === "nz-signout" || control.id === "nz-again") return;
        // Never disable navigation: the launcher must stay clickable to OPEN the
        // panel, and section headers must expand so the user can look around
        // before signing in. Only action controls (build/download/inputs) lock.
        if (control.classList && (control.classList.contains("nz-close") ||
            control.classList.contains("nz-fab") ||
            control.classList.contains("nz-section-toggle"))) return;
        var canEditLocally = embedded && ["nz-appName", "nz-repo", "nz-appId", "nz-webDir"].indexOf(control.id) !== -1;
        control.disabled = !!authLocked && !canEditLocally;
        if (control.id === "nz-buildBtn" && building) control.disabled = true;
      });
      Array.prototype.forEach.call(shadow.querySelectorAll(paidControlSelector), function (control) {
        control.disabled = !!authLocked || planLocked;
      });
    }
    function setPlan(nextPlanId) {
      var previousPlanId = planId;
      planId = String(nextPlanId || "free").toLowerCase();
      applyControlLocks();
      if (previousPlanId !== planId) emitChange();
    }

    // ---- Prefill ----
    $("nz-appName").value = initial.appName || "";
    $("nz-appId").value = initial.appId || "";
    $("nz-repo").value = initial.githubRepo || "";
    $("nz-webDir").value = initial.webDir || "dist";
    $("nz-push").checked = initial.enablePush === true;
    $("nz-island").checked = initial.iosHeader === true;

    function setSignedIn(on) {
      signedIn = !!on;
      $("nz-signinBtn").style.display = on ? "none" : "inline-flex";
      $("nz-signedIn").style.display = on ? "block" : "none";
      $("nz-authHint").style.display = on ? "none" : "block";
    }
    function syncSession(token, hasSession) {
      githubToken = String(token || "").trim();
      setSignedIn(hasSession && !!githubToken);
      setAuthLocked(authRequired && !signedIn);
      if (!signedIn) setStatus("");
    }
    function setAuthLocked(locked) {
      authLocked = !!locked;
      var lock = $("nz-authLock");
      if (lock) lock.classList.toggle("nz-show", authLocked);
      applyControlLocks();
    }
    function requireSignedInUi(action) {
      if (!authRequired || signedIn) return true;
      setAuthLocked(true);
      setStatus("Sign in with GitHub first so Supabase can verify your Nativize plan before you " + action + ".", "err");
      return false;
    }
    setSignedIn(signedIn);

    var keystoreB64 = ""; // populated when a keystore file is selected
    var firebaseAndroidJson = ""; // google-services.json contents (push)
    var firebaseIosPlist = "";    // GoogleService-Info.plist contents (push)

    // ---- App logo → app icon + splash (resized in-browser via canvas) ----
    var logoImg = null, logoIconB64 = "", logoSplashB64 = "";
    var logoRevision = 0, iconRemoved = initial.iconRemoved === true;
    $("nz-logoRemove").hidden = !initial.hasIcon || iconRemoved;
    $("nz-logoRemove").addEventListener("click", function () {
      logoRevision++;
      logoImg = null;
      logoIconB64 = logoSplashB64 = "";
      iconRemoved = true;
      $("nz-logo").value = "";
      $("nz-logoPreview").style.display = "none";
      $("nz-logoPreview").style.backgroundImage = "";
      $("nz-logoRemove").hidden = true;
      $("nz-logoInfo").textContent = "No custom icon selected.";
      emitChange();
      $("nz-logo").focus();
    });
    function composeImage(img, size, bg, scale) {
      var c = document.createElement("canvas");
      c.width = c.height = size;
      var x = c.getContext("2d");
      x.fillStyle = bg; x.fillRect(0, 0, size, size);
      var box = size * scale;
      var r = Math.min(box / img.width, box / img.height);
      var w = img.width * r, h = img.height * r;
      x.imageSmoothingEnabled = true; x.imageSmoothingQuality = "high";
      x.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
      return c.toDataURL("image/png");
    }
    function renderLogo() {
      if (!logoImg) return;
      var bg = ($("nz-logoBg") && $("nz-logoBg").value) || "#ffffff";
      logoIconB64 = composeImage(logoImg, 1024, bg, 0.82);          // icon: logo on chosen bg
      logoSplashB64 = composeImage(logoImg, 2732, "#0b0b12", 0.3);  // splash: logo on the brand dark
      var pv = $("nz-logoPreview");
      if (pv) { pv.style.display = "block"; pv.style.backgroundImage = "url(" + logoIconB64 + ")"; }
    }
    function handleLogo(e) {
      var file = e.target.files && e.target.files[0];
      var info = $("nz-logoInfo");
      if (!file) return;
      var revision = ++logoRevision;
      if (file.size > 12 * 1024 * 1024) { if (info) info.textContent = "That image is too large (max 12MB)."; return; }
      var reader = new FileReader();
      reader.onload = function () {
        var img = new Image();
        img.onload = function () {
          if (revision !== logoRevision) return;
          logoImg = img; renderLogo();
          iconRemoved = false;
          $("nz-logoRemove").hidden = false;
          if (info) info.textContent = file.name + " · resized to 1024×1024 ✓";
          emitChange();
        };
        img.onerror = function () { if (revision === logoRevision && info) info.textContent = "Couldn't read that image."; };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    }

    function getState() {
      var storeOn = isPaidUi() && $("nz-store").checked;
      var iosUpload = storeOn && $("nz-ios").checked;
      var androidUpload = storeOn && $("nz-android").checked;
      // Map UI fields to the exact GitHub secret names the workflow expects.
      var secrets = {};
      if (iosUpload) {
        secrets.ASC_KEY_ID = $("nz-ascKeyId").value.trim();
        secrets.ASC_ISSUER_ID = $("nz-ascIssuer").value.trim();
        secrets.APPLE_TEAM_ID = $("nz-appleTeam").value.trim();
        secrets.ASC_KEY_P8 = $("nz-ascP8").value;
      }
      if (androidUpload) {
        secrets.ANDROID_KEYSTORE_BASE64 = keystoreB64;
        secrets.ANDROID_KEYSTORE_PASSWORD = $("nz-ksPass").value;
        secrets.ANDROID_KEY_ALIAS = $("nz-keyAlias").value.trim();
        secrets.ANDROID_KEY_PASSWORD = $("nz-keyPass").value;
        secrets.PLAY_SERVICE_ACCOUNT_JSON = $("nz-playJson").value;
      }
      var pushOn = isPaidUi() && $("nz-push").checked;
      return {
        appName: $("nz-appName").value.trim(),
        appId: $("nz-appId").value.trim(),
        githubRepo: $("nz-repo").value.trim(),
        webDir: $("nz-webDir").value.trim() || "dist",
        enablePush: isPaidUi() && $("nz-push").checked,
        firebaseAndroidJson: pushOn ? firebaseAndroidJson : "",
        firebaseIosPlist: pushOn ? firebaseIosPlist : "",
        token: githubToken.trim(),
        iosUpload: iosUpload,
        androidUpload: androidUpload,
        storeSecrets: secrets,
        permissions: isPaidUi() ? collectPermissions() : [],
        socialAuth: isPaidUi() ? collectSocial() : {},
        appIcon: isPaidUi() ? (logoIconB64 || null) : null,
        iconRemoved: iconRemoved,
        appSplash: isPaidUi() ? (logoSplashB64 || null) : null,
        iosHeader: isPaidUi() && !!($("nz-island") && $("nz-island").checked)
      };
    }

    // ---- App permissions: render the catalog, collect selection, validate ----
    var KIT = (typeof module === "object" && module.exports) ? require("./kit-generator.js")
      : (typeof self !== "undefined" ? self.NativizeKit : null);
    var PERM_CATALOG = (KIT && KIT.PERMISSION_CATALOG) || [];

    function renderPermissions() {
      var host = $("nz-permsList");
      if (!host) return;
      var saved = {};
      ((initial.permissions) || []).forEach(function (p) { if (p && p.key) saved[p.key] = p; });
      host.innerHTML = PERM_CATALOG.map(function (cat) {
        var on = !!saved[cat.key];
        var desc = (saved[cat.key] && saved[cat.key].description) || "";
        var descBox = cat.needsDesc
          ? '<div class="nz-perm-desc" id="pd-' + cat.key + '">' +
              '<input type="text" data-perm="' + cat.key + '" maxlength="240" placeholder="Why does your app need this? (shown to users)" value="' + esc(desc) + '">' +
              '<div class="nz-perm-miss" id="pm-' + cat.key + '" style="display:none">iOS needs a reason for this permission.</div>' +
            '</div>'
          : '';
        return '<div class="nz-perm">' +
            '<div class="nz-perm-top">' +
              '<span class="nz-perm-name">' + esc(cat.label) + '</span>' +
              '<label class="nz-switch"><input type="checkbox" data-permtoggle="' + cat.key + '"' + (on ? ' checked' : '') + '><span class="nz-slider"></span></label>' +
            '</div>' + descBox +
          '</div>';
      }).join("");
      // wire toggles + inputs
      Array.prototype.forEach.call(host.querySelectorAll("[data-permtoggle]"), function (cb) {
        var key = cb.getAttribute("data-permtoggle");
        var box = $("pd-" + key);
        if (box) box.classList.toggle("nz-show", cb.checked);
        cb.addEventListener("change", function () {
          if (box) box.classList.toggle("nz-show", cb.checked);
          validatePerms(); emitChange();
        });
      });
      Array.prototype.forEach.call(host.querySelectorAll("[data-perm]"), function (inp) {
        inp.addEventListener("input", function () { validatePerms(); emitChange(); });
      });
      validatePerms();
    }
    function collectPermissions() {
      var host = $("nz-permsList");
      if (!host) return (initial.permissions || []);
      var out = [];
      Array.prototype.forEach.call(host.querySelectorAll("[data-permtoggle]"), function (cb) {
        if (!cb.checked) return;
        var key = cb.getAttribute("data-permtoggle");
        var inp = host.querySelector('[data-perm="' + key + '"]');
        out.push({ key: key, description: inp ? inp.value.trim() : "" });
      });
      return out;
    }
    // Returns the list of enabled permissions missing a required description; also paints the UI.
    function validatePerms() {
      var host = $("nz-permsList");
      if (!host || !KIT) return [];
      if (!isPaidUi()) {
        var lockedWarn = $("nz-permWarn");
        if (lockedWarn) lockedWarn.style.display = "none";
        return [];
      }
      var missing = KIT.validatePermissions(collectPermissions()); // array of labels
      var missingKeys = {};
      collectPermissions().forEach(function (p) {
        var cat = PERM_CATALOG.filter(function (c) { return c.key === p.key; })[0];
        if (cat && cat.needsDesc && !p.description) missingKeys[p.key] = true;
      });
      PERM_CATALOG.forEach(function (cat) {
        var inp = host.querySelector('[data-perm="' + cat.key + '"]');
        var miss = $("pm-" + cat.key);
        var bad = !!missingKeys[cat.key];
        if (inp) inp.classList.toggle("nz-bad", bad);
        if (miss) miss.style.display = bad ? "block" : "none";
      });
      var warn = $("nz-permWarn");
      if (warn) {
        if (missing.length) {
          warn.style.display = "block";
          warn.innerHTML = "Add a reason for: <b>" + missing.map(esc).join(", ") + "</b>. iOS rejects builds with a permission but no usage description.";
        } else { warn.style.display = "none"; }
      }
      return missing;
    }

    // ---- Social sign-in: render the catalog, collect selection, validate ----
    var SOCIAL_CATALOG = (KIT && KIT.SOCIAL_AUTH_CATALOG) || [];

    function renderSocial() {
      var host = $("nz-socialList");
      if (!host) return;
      var saved = (initial.socialAuth) || {};
      host.innerHTML = SOCIAL_CATALOG.map(function (prov) {
        var sv = saved[prov.key] || {};
        var on = sv.enabled === true;
        var fields = prov.fields.map(function (f) {
          var val = sv[f.key] == null ? "" : sv[f.key];
          return '<input type="text" data-social="' + prov.key + '" data-field="' + f.key + '"' +
                   ' maxlength="500"' +
                   ' placeholder="' + esc(f.label) + (f.required ? " (required)" : "") + '"' +
                   ' value="' + esc(val) + '">' +
                 '<div class="nz-perm-miss" id="sm-' + prov.key + "-" + f.key + '" style="display:none">Required for ' + esc(prov.label) + '.</div>';
        }).join("");
        return '<div class="nz-perm">' +
            '<div class="nz-perm-top">' +
              '<span class="nz-perm-name">' + esc(prov.label) + '</span>' +
              '<label class="nz-switch"><input type="checkbox" data-socialtoggle="' + prov.key + '"' + (on ? ' checked' : '') + '><span class="nz-slider"></span></label>' +
            '</div>' +
            '<div class="nz-perm-desc" id="sd-' + prov.key + '">' + fields + '</div>' +
          '</div>';
      }).join("");
      Array.prototype.forEach.call(host.querySelectorAll("[data-socialtoggle]"), function (cb) {
        var key = cb.getAttribute("data-socialtoggle");
        var box = $("sd-" + key);
        if (box) box.classList.toggle("nz-show", cb.checked);
        cb.addEventListener("change", function () {
          if (box) box.classList.toggle("nz-show", cb.checked);
          validateSocial(); emitChange();
        });
      });
      Array.prototype.forEach.call(host.querySelectorAll("[data-social]"), function (inp) {
        inp.addEventListener("input", function () { validateSocial(); emitChange(); });
      });
      validateSocial();
    }
    function collectSocial() {
      var host = $("nz-socialList");
      if (!host) return (initial.socialAuth || {});
      var out = {};
      SOCIAL_CATALOG.forEach(function (prov) {
        var cb = host.querySelector('[data-socialtoggle="' + prov.key + '"]');
        var entry = { enabled: !!(cb && cb.checked) };
        prov.fields.forEach(function (f) {
          var inp = host.querySelector('[data-social="' + prov.key + '"][data-field="' + f.key + '"]');
          entry[f.key] = inp ? inp.value.trim() : "";
        });
        out[prov.key] = entry;
      });
      return out;
    }
    // Returns the list of "Provider: Field" problems; also paints the UI.
    function validateSocial() {
      var host = $("nz-socialList");
      if (!host || !KIT) return [];
      var state = collectSocial();
      var problems = KIT.validateSocialAuth(state); // array of "Provider: Field"
      SOCIAL_CATALOG.forEach(function (prov) {
        var on = state[prov.key] && state[prov.key].enabled;
        prov.fields.forEach(function (f) {
          var inp = host.querySelector('[data-social="' + prov.key + '"][data-field="' + f.key + '"]');
          var miss = $("sm-" + prov.key + "-" + f.key);
          var bad = !!(on && f.required && !(state[prov.key][f.key]));
          if (inp) inp.classList.toggle("nz-bad", bad);
          if (miss) miss.style.display = bad ? "block" : "none";
        });
      });
      var warn = $("nz-socialWarn");
      if (warn) {
        if (problems.length) {
          warn.style.display = "block";
          warn.innerHTML = "Add: <b>" + problems.map(esc).join(", ") + "</b>.";
        } else { warn.style.display = "none"; }
      }
      return problems;
    }

    function setStatus(msg, kind) {
      var s = $("nz-status");
      s.textContent = msg || "";
      s.className = "nz-status" + (kind ? " " + kind : "");
      if (embedded) s.setAttribute("role", kind === "err" ? "alert" : "status");
    }

    function showSuccess(title, msgHtml) {
      $("nz-successTitle").textContent = title;
      $("nz-successMsg").innerHTML = msgHtml || "";
      panel.querySelector(".nz-body").style.display = "none";
      $("nz-success").classList.add("nz-show");
      $("nz-success").scrollTop = 0;
    }
    function backFromSuccess() {
      $("nz-success").classList.remove("nz-show");
      panel.querySelector(".nz-body").style.display = "block";
      setStatus("");
    }
    function setRepo(repo) {
      repo = String(repo || "").trim();
      if (!repo) return;
      var input = $("nz-repo");
      if (!input || input.value.trim()) return;
      input.value = repo;
      emitChange();
    }

    function open() { panel.classList.add("nz-show"); }
    function close() { panel.classList.remove("nz-show"); }
    function toggle() { panel.classList.toggle("nz-show"); }

    // ---- Wiring ----
    fab.addEventListener("click", toggle);
    panel.querySelector(".nz-close").addEventListener("click", close);
    $("nz-again").addEventListener("click", backFromSuccess);

    // Auto-derive appId from app name if the user hasn't typed one.
    $("nz-appName").addEventListener("input", function () {
      if (!$("nz-appId").dataset.touched) {
        var lib = (typeof module === "object" && module.exports)
          ? require("./kit-generator.js")
          : (typeof self !== "undefined" ? self.NativizeKit : null);
        if (lib) $("nz-appId").value = lib.normalizeAppId("", getState().appName);
      }
      emitChange();
    });
    $("nz-appId").addEventListener("input", function () { $("nz-appId").dataset.touched = "1"; emitChange(); });
    ["nz-repo", "nz-webDir"].forEach(function (id) {
      $(id).addEventListener("input", emitChange);
    });
    // ---- Store auto-upload toggles ----
    function reveal(id, on) { $(id).classList.toggle("nz-show", !!on); }
    $("nz-push").addEventListener("change", function () { reveal("nz-pushConfig", $("nz-push").checked); emitChange(); });

    // Read a Firebase config file as text (google-services.json / GoogleService-Info.plist).
    function readFirebaseFile(inputId, infoId, assign) {
      $(inputId).addEventListener("change", function (e) {
        var file = e.target.files && e.target.files[0];
        if (!file) { assign(""); emitChange(); return; }
        if (file.size > 200000) {
          assign(""); e.target.value = "";
          $(infoId).textContent = "That file is too large (max 200 KB).";
          emitChange(); return;
        }
        var reader = new FileReader();
        reader.onload = function () {
          assign(String(reader.result || ""));
          $(infoId).textContent = file.name + " · " + file.size + " bytes ✓";
          emitChange();
        };
        reader.readAsText(file);
      });
    }
    readFirebaseFile("nz-fcmAndroid", "nz-fcmAndroidInfo", function (v) { firebaseAndroidJson = v; });
    readFirebaseFile("nz-fcmIos", "nz-fcmIosInfo", function (v) { firebaseIosPlist = v; });

    $("nz-store").addEventListener("change", function () { reveal("nz-storeWrap", $("nz-store").checked); emitChange(); });
    $("nz-ios").addEventListener("change", function () { reveal("nz-iosWrap", $("nz-ios").checked); emitChange(); });
    $("nz-android").addEventListener("change", function () { reveal("nz-androidWrap", $("nz-android").checked); emitChange(); });
    ["nz-ascKeyId", "nz-ascIssuer", "nz-appleTeam", "nz-ascP8", "nz-ksPass", "nz-keyAlias", "nz-keyPass", "nz-playJson"]
      .forEach(function (id) { $(id).addEventListener("input", emitChange); });

    // Read the keystore file entirely in-browser and base64-encode it.
    $("nz-keystore").addEventListener("change", function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) { keystoreB64 = ""; return; }
      if (file.size > 180000) {
        keystoreB64 = "";
        e.target.value = "";
        $("nz-keystoreInfo").textContent = "Keystore is too large. Use a .jks/.keystore under 180 KB.";
        setStatus("Keystore file is too large.", "err");
        emitChange();
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        var bytes = new Uint8Array(reader.result);
        var bin = "";
        for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        keystoreB64 = (typeof btoa === "function") ? btoa(bin) : "";
        $("nz-keystoreInfo").textContent = file.name + " · " + bytes.length + " bytes · encoded ✓";
        emitChange();
      };
      reader.readAsArrayBuffer(file);
    });

    function emitChange() { if (typeof opts.onChange === "function") opts.onChange(getState()); }

    $("nz-download").addEventListener("click", function () {
      var st = getState();
      if (!requireSignedInUi("download a native kit")) return;
      setStatus("Generating kit…");
      Promise.resolve(opts.onDownload && opts.onDownload(st))
        .then(function () {
          showSuccess("Kit downloaded", "Your native kit <b>" + esc(st.appName || "app") +
            "</b>.zip is in Downloads. Unzip into your project root and run <code>bash nativize.sh</code>.");
        })
        .catch(function (e) { setStatus("Download failed: " + (e && e.message || e), "err"); });
    });

    // Advanced disclosure for the (demoted) manual setup-kit download.
    $("nz-advToggle").addEventListener("click", function () {
      $("nz-advBody").classList.toggle("nz-show");
    });
    // App settings disclosure.
    $("nz-optToggle").addEventListener("click", function () {
      $("nz-optBody").classList.toggle("nz-show");
    });
    $("nz-pushToggle").addEventListener("click", function () {
      $("nz-pushBody").classList.toggle("nz-show");
    });
    $("nz-storeToggle").addEventListener("click", function () {
      $("nz-storeBody").classList.toggle("nz-show");
    });
    // App permissions disclosure + populate the catalog list.
    $("nz-permToggle").addEventListener("click", function () {
      $("nz-permBody").classList.toggle("nz-show");
    });
    renderPermissions();
    // Social sign-in disclosure + populate the provider list.
    $("nz-socialToggle").addEventListener("click", function () {
      $("nz-socialBody").classList.toggle("nz-show");
    });
    renderSocial();
    // App icon + iOS header disclosure and controls.
    $("nz-brandToggle").addEventListener("click", function () {
      $("nz-brandBody").classList.toggle("nz-show");
    });
    $("nz-logo").addEventListener("change", handleLogo);
    $("nz-logoBg").addEventListener("input", function () { renderLogo(); emitChange(); });
    $("nz-island").addEventListener("change", emitChange);
    setAuthLocked(authRequired && !signedIn);

    // ---- Sign in with GitHub (one click, via Supabase) ----
    $("nz-signinBtn").addEventListener("click", function () {
      if (typeof opts.onSignIn !== "function") {
        return setStatus("Sign-in isn't wired in this context.", "err");
      }
      setStatus("Opening GitHub sign-in…");
      Promise.resolve(opts.onSignIn())
        .then(function (token) {
          if (!token) throw new Error("No token returned.");
          githubToken = String(token);
          setSignedIn(true);
          setAuthLocked(false);
          setStatus("✓ Signed in with GitHub.", "ok");
          emitChange();
        })
        .catch(function (e) { setStatus("Sign-in failed: " + (e && e.message || e), "err"); });
    });
    $("nz-signout").addEventListener("click", function () {
      githubToken = "";
      setSignedIn(false);
      setAuthLocked(authRequired);
      if (typeof opts.onSignOut === "function") { try { opts.onSignOut(); } catch (e) {} }
      setStatus("");
      emitChange();
    });

    function actionsLink(url) {
      return url ? ' <a href="' + esc(url) + '" target="_blank" rel="noopener">Open the build ↗</a>' : "";
    }
    // Map a build artifact to a plain-English "what is this / where does it open".
    function describeArtifact(name) {
      var n = String(name).toLowerCase();
      if (n === "ios-unsigned-app" || n === "ios-simulator-app") {
        return { hidden: true, legacy: true };
      }
      if (n.indexOf("nativized ios preview") >= 0 || n.indexOf("ios-simulator-preview") >= 0) {
        return { label: "Nativized iOS Preview", note: "Tested in the cloud. Unzip, read NATIVIZE_README.md, then run install-in-simulator.txt." };
      }
      if (n.indexOf("nativized ios") >= 0 || n.indexOf("ios-xcode-project") >= 0) {
        return { label: "Nativized iOS", note: "Open the included Xcode workspace using the Nativize README." };
      }
      if (n.indexOf("nativized android") >= 0 || n.indexOf("android-studio-project") >= 0 ||
          n.indexOf("android-installable") >= 0 || n === "android") {
        return { label: "Nativized Android", note: "Open in Android Studio, or use the included APK/AAB files." };
      }
      if (n.indexOf("nativized desktop") >= 0 || n.indexOf("mac") >= 0) return { label: "Nativized Desktop", note: "macOS desktop build with README instructions for opening and signing." };
      if (n.indexOf("nativized windows") >= 0 || n.indexOf("win") >= 0) return { label: "Nativized Windows", note: "Windows desktop build with README instructions for first launch." };
      return { label: name, note: "" };
    }
    function visibleArtifacts(artifacts) {
      return (artifacts || []).filter(function (a) { return !describeArtifact(a.name).hidden; });
    }
    function artifactsHtml(res) {
      if (!res.artifacts || !res.artifacts.length) return "";
      var visible = visibleArtifacts(res.artifacts);
      if (!visible.length) {
        return '<div class="nz-arts"><div class="nz-art" style="cursor:default;box-shadow:none">' +
          '<span class="nz-art-main">Rebuild required</span>' +
          '<span class="nz-art-note">This run used an older raw iOS .app artifact format. Run Build again to get the tested simulator preview package.</span>' +
          '</div></div>';
      }
      var html = '<div class="nz-arts">';
      visible.forEach(function (a, idx) {
        var d = describeArtifact(a.name);
        var mb = a.sizeBytes ? " · " + Math.max(1, Math.round(a.sizeBytes / 1048576)) + " MB" : "";
        html += '<button class="nz-art" type="button" data-artifact-index="' + idx + '">' +
          '<span class="nz-art-main">⬇ ' + esc(d.label) + mb + '</span>' +
          (d.note ? '<span class="nz-art-note">' + esc(d.note) + '</span>' : '') +
          '</button>';
      });
      if (isPaidUi()) {
        html += '<button class="nz-art" type="button" id="nz-successProjectBtn">' +
          '<span class="nz-art-main">⬇ Download Full Source Code</span>' +
          '<span class="nz-art-note">Available after this successful build. Includes the complete repo archive and generated native projects.</span>' +
          '</button>';
      } else {
        html += '<button class="nz-art nz-art-locked" type="button" disabled>' +
          '<span class="nz-art-main">Full Source Code Available on Paid Plans</span>' +
          '<span class="nz-art-note">Free builds include the watermarked iOS simulator preview only. Upgrade to download complete project files.</span>' +
          '</button>';
      }
      return html + '</div><div class="nz-hint">Downloads are project/preview packages, not unsupported standalone Mac apps.</div>';
    }
    function wireArtifactDownloads(res) {
      var artifacts = visibleArtifacts(res && res.artifacts);
      if (!artifacts.length) return;
      var pb = shadow.getElementById("nz-successProjectBtn");
      if (pb && !pb.disabled) pb.addEventListener("click", function () { runProjectDownload(pb); });
      Array.prototype.forEach.call(shadow.querySelectorAll("[data-artifact-index]"), function (btn) {
        btn.addEventListener("click", function () {
          var idx = Number(btn.getAttribute("data-artifact-index"));
          var artifact = artifacts[idx];
          if (!artifact) return;
          if (typeof opts.onDownloadArtifact !== "function") {
            if (artifact.fallbackUrl) window.open(artifact.fallbackUrl, "_blank", "noopener");
            return;
          }
          var main = btn.querySelector(".nz-art-main");
          var old = main ? main.textContent : btn.textContent;
          btn.disabled = true;
          setStatus("");
          var d = describeArtifact(artifact.name);
          var artifactLabel = d.label || "App Files";
          if (main) main.textContent = "Downloading " + artifactLabel + "...";
          Promise.resolve(opts.onDownloadArtifact(artifact, getState()))
            .then(function () {
              btn.disabled = false;
              if (main) main.textContent = "Downloaded " + artifactLabel;
              setStatus("✓ Downloaded " + artifactLabel + ".", "ok");
            })
            .catch(function (e) {
              btn.disabled = false;
              if (main) main.textContent = old;
              setStatus("Download failed: " + (e && e.message || e), "err");
            });
        });
      });
    }

    // Live progress for the long cloud build. GitHub only reports coarse states,
    // so the UI shows five honest steps and never marks the final step complete
    // until the run actually completes.
    var BUILD_STEPS = [
      { title: "Preparing project files", short: "Files", detail: "Collecting app metadata, icons, and native project files." },
      { title: "Checking app configuration", short: "Config", detail: "Validating bundle ID, permissions, sign-in, and push settings." },
      { title: "Installing required dependencies", short: "Deps", detail: "Restoring packages and native build tools in the cloud runner." },
      { title: "Building and validating iOS", short: "Build", detail: "Generating simulator-ready files and checking the Xcode project." },
      { title: "Preparing final download", short: "Download", detail: "Packaging the useful project and preview files for download." }
    ];
    function stageToStepIndex(stage, elapsedSec) {
      if (stage === "completed") return 4;
      if (stage === "in_progress") {
        if (elapsedSec >= 75) return 4;
        if (elapsedSec >= 30) return 3;
        return 2;
      }
      if (stage === "dispatched" || stage === "queued") return 1;
      return 0; // push
    }
    function fillForStep(stepIndex, completed) {
      var fills = [12, 32, 52, 72, completed ? 100 : 88];
      return fills[Math.max(0, Math.min(4, stepIndex))];
    }
    function startBuildProgress() {
      var t0 = Date.now();
      var s = $("nz-status");
      var stepItems = BUILD_STEPS.map(function (step, i) {
        return '<div class="nz-step-item" data-step="' + i + '">' +
          '<span class="nz-step-num">' + (i + 1) + '</span>' +
          '<span class="nz-step-copy">' + esc(step.short) + '</span>' +
        '</div>';
      }).join("");
      s.className = "nz-status";
      s.innerHTML =
        '<div class="nz-prog">' +
          '<div class="nz-prog-top"><span class="nz-prog-stage-wrap">' +
              '<span class="nz-prog-stage" id="nz-progStage">Starting...</span>' +
              '<span class="nz-prog-detail" id="nz-progDetail">Getting the build request ready.</span>' +
            '</span>' +
            '<span class="nz-prog-time"><span id="nz-progStepText">Step 1 of 5</span> · <span id="nz-progTime">0:00</span></span></div>' +
          '<div class="nz-prog-bar"><span class="nz-prog-fill" id="nz-progFill"></span></div>' +
          '<div class="nz-step-list" id="nz-progSteps">' + stepItems + '</div>' +
          '<div class="nz-prog-note">Runs in the cloud - we smoke-test the simulator build before showing downloads.</div>' +
        '</div>';
      var stepsEl = $("nz-progSteps");
      var backendStage = "push";
      var currentStep = 0;
      function paint(stepIndex) {
        stepIndex = Math.max(currentStep, Math.min(4, stepIndex));
        currentStep = stepIndex;
        for (var i = 0; i < stepsEl.children.length; i++) {
          stepsEl.children[i].className = "nz-step-item" + (i < stepIndex ? " on" : (i === stepIndex ? " on cur" : ""));
        }
        var step = BUILD_STEPS[stepIndex];
        var complete = backendStage === "completed";
        var st = $("nz-progStage"); if (st) st.textContent = complete ? "Build complete" : step.title;
        var detail = $("nz-progDetail"); if (detail) detail.textContent = complete ? "The simulator preview was checked and downloads are ready." : step.detail;
        var label = $("nz-progStepText"); if (label) label.textContent = "Step " + (stepIndex + 1) + " of " + BUILD_STEPS.length;
        var fill = $("nz-progFill"); if (fill) fill.style.width = fillForStep(stepIndex, complete) + "%";
      }
      paint(0);
      setTimeout(function () {
        var body = panel.querySelector(".nz-body");
        if (body) body.scrollTop = body.scrollHeight;
      }, 0);
      var timer = setInterval(function () {
        var el = $("nz-progTime"); if (!el) return;
        var sec = Math.floor((Date.now() - t0) / 1000);
        el.textContent = Math.floor(sec / 60) + ":" + ("0" + (sec % 60)).slice(-2);
        paint(stageToStepIndex(backendStage, sec));
      }, 1000);
      return {
        update: function (stage) {
          backendStage = stage || backendStage;
          var sec = Math.floor((Date.now() - t0) / 1000);
          paint(stageToStepIndex(backendStage, sec));
        },
        stop: function () { clearInterval(timer); }
      };
    }

    // Download the complete source archive after a successful paid build.
    function runProjectDownload(b) {
      var st = getState();
      if (!requireSignedInUi("download the full project")) return;
      if (!st.githubRepo) return setStatus("Enter a GitHub repo (owner/repo) first.", "err");
      if (!st.token) return setStatus("GitHub access is missing. Sign out, then sign in with GitHub again.", "err");
      if (typeof opts.onDownloadProject !== "function") return setStatus("Project download isn't wired here.", "err");
      if (b) b.disabled = true;
      setStatus("Preparing the Full Source Code download... this can take a moment for a big repo.");
      Promise.resolve(opts.onDownloadProject(st))
        .then(function () { if (b) b.disabled = false; setStatus("✓ Full Source Code downloaded.", "ok"); })
        .catch(function (e) { if (b) b.disabled = false; setStatus("Project download failed: " + (e && e.message || e), "err"); });
    }

    var building = false;
    function startBuild() {
      if (building) return;
      var st = getState();
      if (!requireSignedInUi("build an app")) return;
      if (!st.githubRepo) return setStatus("Enter a GitHub repo (owner/repo) first.", "err");
      if (!st.token) return setStatus("GitHub access is missing. Sign out, then sign in with GitHub again.", "err");
      var permMissing = validatePerms();
      if (permMissing.length) {
        $("nz-permBody").classList.add("nz-show");
        return setStatus("Add a usage reason for: " + permMissing.join(", ") + " (under App permissions).", "err");
      }
      var btn = $("nz-buildBtn");
      building = true;
      if (opts.onBuildState) opts.onBuildState(true);
      btn.disabled = true;
      var prog = startBuildProgress();
      prog.update("push");
      var onProgress = function (stage) { prog.update(stage); };

      return Promise.resolve().then(function () { return opts.onPush && opts.onPush(st, st.token, onProgress); })
        .then(function (res) {
          res = res || {};
          prog.stop();
          btn.disabled = false;
          var hasArtifacts = res.artifacts && res.artifacts.length;
          var hasUsefulArtifacts = visibleArtifacts(res.artifacts).length > 0;
          var failed = res.conclusion && res.conclusion !== "success";

          if (hasArtifacts && hasUsefulArtifacts) {
            showSuccess("🎉 Your build is ready", "Your cloud build passed and the simulator preview was smoke-tested. Download:" +
              artifactsHtml(res));
            wireArtifactDownloads(res);
          } else if (hasArtifacts) {
            showSuccess("Run build again", "This build finished with an older raw iOS app format. Run Build again to get the tested simulator preview package." +
              artifactsHtml(res));
          } else if (failed) {
            showSuccess("Build didn't pass", "The cloud build finished as <b>" + esc(res.conclusion) +
              "</b>." + actionsLink(res.runUrl) + " to read the logs and retry.");
          } else if (res.runUrl || res.actionsUrl) {
            // Build started but we didn't wait for artifacts (or none were produced).
            showSuccess("Building your app", "Your tested simulator preview and native project downloads will appear " +
              "when the run finishes (~5–10 min)." + actionsLink(res.runUrl || res.actionsUrl));
          } else {
            showSuccess("Pushed to GitHub", "Kit pushed to <b>" + esc(st.githubRepo) +
              "</b>. Start the build from <b>Actions → Nativize Build → Run workflow</b>.");
          }
        })
        .catch(function (e) { prog.stop(); btn.disabled = false; setStatus("Build failed: " + (e && e.message || e), "err"); })
        .finally(function () { building = false; if (opts.onBuildState) opts.onBuildState(false); });
    }
    $("nz-buildBtn").addEventListener("click", startBuild);

    function esc(s) {
      return String(s).replace(/[&<>"]/g, function (ch) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch];
      });
    }

    if (embedded) {
      $("nz-pushConfig").classList.toggle("nz-show", $("nz-push").checked);
      Array.prototype.forEach.call(shadow.querySelectorAll(".nz-switch input"), function (input) {
        var name = (input.closest(".nz-toggle-row, .nz-perm-top") || panel).querySelector(".nz-tlabel, .nz-perm-name");
        if (name) input.setAttribute("aria-label", name.textContent);
      });
      Array.prototype.forEach.call(shadow.querySelectorAll(".nz-section-toggle"), function (toggleButton) {
        var section = toggleButton.parentNode.querySelector(".nz-advBody");
        toggleButton.setAttribute("aria-expanded", "false");
        toggleButton.setAttribute("aria-controls", section.id);
        toggleButton.addEventListener("click", function () { toggleButton.setAttribute("aria-expanded", String(section.classList.contains("nz-show"))); });
      });
    }
    if (opts.openNow) open();

    return {
      open: open, close: close, toggle: toggle,
      // What still has to be filled in before these native settings can build.
      problem: function () {
        var missing = validatePerms(), social = validateSocial();
        return missing.length ? "Add a usage reason for: " + missing.join(", ") + "." : social.length ? "Social sign-in still needs: " + social.join(", ") + "." : "";
      },
      getState: getState, setStatus: setStatus, setPlan: setPlan, setRepo: setRepo, showSuccess: showSuccess, startBuild: startBuild,
      syncSession: syncSession,
      root: shadow,
      destroy: function () { try { host.remove(); } catch (e) {} }
    };
  }

  return { mount: mount };
});
