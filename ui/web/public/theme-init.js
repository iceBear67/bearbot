(function () {
  var key = "bearbot-ui-theme";
  var saved = null;
  try {
    saved = window.localStorage.getItem(key);
  } catch (e) {}
  var prefersDark =
    window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  var dark = saved === "dark" || (saved !== "light" && prefersDark);
  var root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.classList.toggle("dark-theme", dark);
  root.setAttribute("data-theme-mode", dark ? "dark" : "light");
  root.style.colorScheme = dark ? "dark" : "light";
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", dark ? "#111318" : "#f9f9ff");
  }
})();
