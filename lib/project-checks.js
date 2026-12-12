(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NativizeProjectChecks = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  var REF = /^[a-z0-9]{18,24}$/;

  function safeCandidate(path) {
    return /^[A-Za-z0-9._/-]{1,180}$/.test(path) && !/(^|\/)\.{1,2}(\/|$)|^\/|(^|\/)(node_modules|vendor|dist|build|\.git|coverage)(\/|$)/i.test(path) &&
      !/(^|\/)\.env(?!\.(?:example|sample|template)$)|\.(?:lock|pem|key)$|(?:package-lock|credentials|service-account|google-services)\.json$/i.test(path) &&
      (/\.(?:[cm]?[jt]sx?|vue|svelte|toml|json|sql|html?|md|ya?ml|xml|plist)$/i.test(path) || /\.env\.(?:example|sample|template)$/.test(path));
  }

  function switchPlan(files, oldRef, newRef) {
    if (!REF.test(oldRef) || !REF.test(newRef) || oldRef === newRef) throw new Error("Enter two different Supabase project references.");
    var exact = new RegExp('(^|[^a-z0-9_-])(' + oldRef + ')(?![a-z0-9_-])', 'ig');
    var changes = Object.create(null), locations = [], manual = [], counted = 0;
    for (var path of Object.keys(files).sort()) {
      if (!safeCandidate(path)) continue;
      var file = files[path];
      var matches = [];
      file.split("\n").forEach(function (line, i) { if (line.search(exact) !== -1) matches.push(i + 1); });
      var key = /(?:sb_(?:secret|publishable)_[\w-]+|eyJ[\w-]{12,}\.[\w-]+\.[\w-]+|(?:postgres(?:ql)?):\/\/[^\s]+:[^@\s]+@|SUPABASE_(?:ANON|PUBLISHABLE|SERVICE_ROLE)_KEY\s*[=:])/i.test(file);
      if (key) manual.push(path);
      if (!matches.length) continue;
      counted += matches.length;
      locations.push({ path: path, lines: matches.slice(0, 30), manual: key || /^\.github\//.test(path) });
      if (!key && !/^\.github\//.test(path)) changes[path] = file.replace(exact, function (_match, prefix) { return prefix + newRef; });
    }
    return { locations: locations, changes: changes, manual: manual, counted: counted };
  }

  function releaseChecks(state, files) {
    var config = state || {};
    var paths = Object.keys(files || {});
    var checks = [];
    function check(title, status, explanation) { checks.push({ title: title, status: status, explanation: explanation }); }
    var id = String(config.appId || "").trim();
    var valid = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*){2,}$/.test(id);
    check("App identifier", valid ? "Configured" : "Review", valid ? id : "Set a stable reverse-domain identifier in the builder.");
    var needsCopy = (config.permissions || []).filter(function (value) { return !value || typeof value === "string" || !String(value.description || "").trim(); });
    check("Purpose strings", needsCopy.length ? "Review" : "Configured", needsCopy.length ? "Add app-specific explanations for the permissions you enabled." : "No missing descriptions in the selected permissions. Compare with actual app behavior.");
    check("Sign-in and deep links", "Device test", "Test sign-in and return to the app on a real device. Check provider allowlists and supply App Review a working demo account when needed.");
    var deletion = paths.some(function (path) { return /(?:delete|close)[-_]?(?:account|profile)|(?:account|profile)[-_]?deletion/i.test(path); });
    check("Account deletion", "Manual check", deletion ? "A possible account deletion file was found. Verify a signed-in user can complete the full flow." : "If customers can create accounts, confirm the app includes a working account deletion flow.");
    var privacy = paths.some(function (path) { return /privacy/i.test(path); });
    check("Privacy and support links", "Manual check", privacy ? "Privacy-related code was found. Open the public URLs and check that they cover this app." : "Prepare working public privacy and support URLs and enter them in the store listing.");
    check("Push delivery", config.enablePush ? "Device test" : "Optional", config.enablePush ? "Send a test to a physical iPhone and Android device with production-style Firebase configuration." : "Push is off in the current builder settings.");
    check("Signed build and store listing", "Manual check", "Open the signed build, test on a real device and prepare screenshots, store disclosures and review notes.");
    return checks;
  }

  function functionInventory(files) {
    var functions = new Map();
    for (var path of Object.keys(files).sort()) {
      var match = path.match(/^supabase\/functions\/([a-z][a-z0-9_-]{0,62})\/.+\.[cm]?[jt]s$/i);
      if (!match || match[1].startsWith("_")) continue;
      var entry = functions.get(match[1]) || { name: match[1], secrets: new Set() };
      for (var key of files[path].matchAll(/Deno\.env\.get\(\s*["']([A-Z_][A-Z0-9_]{0,79})["']\s*\)/g)) if (!/^SUPABASE_/.test(key[1])) entry.secrets.add(key[1]);
      functions.set(match[1], entry);
    }
    return Array.from(functions.values(), function (entry) { return { name: entry.name, secrets: Array.from(entry.secrets).sort() }; });
  }
  return { safeCandidate: safeCandidate, switchPlan: switchPlan, releaseChecks: releaseChecks, functionInventory: functionInventory };
});
