(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NativizeSetup = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function entry(progress, repo, returning, bypass) {
    if (bypass || progress.done) return 0;
    if (progress.repo === repo && Number.isInteger(progress.step) && progress.step >= 1 && progress.step <= (repo ? 5 : 1)) return progress.step;
    return returning ? 0 : 1;
  }

  function numbers(R, detected, releases, draft) {
    var next = R.nextVersions(detected, releases);
    if (draft.intent === "update") {
      next.version = draft.storeVersion == null ? R.currentVersion(detected, releases) : draft.storeVersion;
    }
    return next;
  }

  // Used only to separate browser drafts, never for authorization.
  function accountSuffix(access) {
    try {
      var sub = JSON.parse(atob(access.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub;
      return typeof sub === "string" && sub ? ":" + sub : "";
    } catch (_) { return ""; }
  }
  function draftSuffix(access, legacyOwner) {
    var suffix = accountSuffix(access);
    return suffix === legacyOwner ? "" : suffix;
  }
  return { entry: entry, numbers: numbers, accountSuffix: accountSuffix, draftSuffix: draftSuffix };
});
