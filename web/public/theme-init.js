// Runs before the page is first drawn, so a chosen light or dark theme is there from the start
// and never flashes in. It is a file of its own because the page allows no inline script.
// With nothing chosen (Auto), or with storage blocked, the stylesheet follows the system.
(function () {
  try {
    var theme = localStorage.getItem("hearth-theme");
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  } catch (e) {}
})();
