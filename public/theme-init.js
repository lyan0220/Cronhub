try {
  var t = localStorage.getItem("theme");
  if (t !== "light" && t !== "dark") t = "system";
  if (t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches)) {
    document.documentElement.classList.add("dark");
  }
} catch (e) {}
