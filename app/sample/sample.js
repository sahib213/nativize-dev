(function () {
  "use strict";
  var progress = document.getElementById("habitProgress");
  var meter = document.getElementById("habitMeter");
  var rows = Array.from(document.querySelectorAll("[data-habit]"));
  var tabs = Array.from(document.querySelectorAll("[data-screen]"));
  function updateProgress() {
    var done = rows.filter(function (row) { return row.getAttribute("aria-pressed") === "true"; }).length;
    meter.value = done;
    progress.textContent = done + " of " + rows.length + " done";
  }
  rows.forEach(function (row) {
    row.onclick = function () { row.setAttribute("aria-pressed", String(row.getAttribute("aria-pressed") !== "true")); updateProgress(); };
  });
  function show(screen) {
    tabs.forEach(function (tab) {
      var active = tab.dataset.screen === screen;
      document.getElementById(tab.dataset.screen).hidden = !active;
      if (active) tab.setAttribute("aria-current", "page"); else tab.removeAttribute("aria-current");
    });
  }
  tabs.forEach(function (tab) { tab.onclick = function () { show(tab.dataset.screen); }; });
  document.getElementById("remindersShortcut").onclick = function () { show("settings"); document.getElementById("habitReminders").focus(); };
  document.getElementById("settingsShortcut").onclick = function () { show("settings"); };
  document.getElementById("habitReset").onclick = function () {
    rows.forEach(function (row) { row.setAttribute("aria-pressed", String(row.dataset.habit === "water")); });
    updateProgress(); show("today");
  };
})();
