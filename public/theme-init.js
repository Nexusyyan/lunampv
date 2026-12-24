(function () {
  var params = new URLSearchParams(window.location.search);
  var view = params.get("view") || "main";
  var demo = params.get("demo") || "";
  var paramTheme = params.get("theme");
  var storedTheme = null;
  try {
    storedTheme = window.localStorage.getItem("lunampv.theme");
  } catch (_) {
    storedTheme = null;
  }
  var pref =
    paramTheme === "light" || paramTheme === "dark"
      ? paramTheme
      : storedTheme === "light" || storedTheme === "dark"
        ? storedTheme
        : "system";
  var isDark =
    pref === "dark" ||
    (pref === "system" &&
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  var resolved = isDark ? "dark" : "light";
  var root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.view = view;
  if (isDark) {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
  root.style.colorScheme = resolved;
  var isTauri = "__TAURI_INTERNALS__" in window;
  if (demo === "cinema") {
    root.dataset.stage = "cinema";
    root.style.backgroundColor = "#000000";
  } else if (view === "tray") {
    root.style.backgroundColor = isTauri
      ? "transparent"
      : isDark
        ? "#0c1018"
        : "#f4f6fa";
  } else {
    root.style.backgroundColor = isDark ? "#0c1018" : "#f4f6fa";
  }
})();
