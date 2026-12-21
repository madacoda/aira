try {
  var v = localStorage.getItem("color-scheme");
  var m = document.querySelector('meta[name="color-scheme"]');
  if (m) m.content = v === "light" || v === "dark" ? v : "light dark";
  var d =
    v === "dark" ||
    (v !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", d);
} catch {}
