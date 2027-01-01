(() => {
  const TOKEN_KEY = "sparkdashToken";
  const COLORS = [
    "base", "surface", "surface-elevated", "surface-hover", "border", "border-strong",
    "text", "text-strong", "muted", "muted-strong", "accent", "accent-soft", "accent-text", "on-accent",
    "success", "warning", "danger", "info", "violet",
  ];

  const readToken = () => {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  };

  window.sparkdash = {
    /** fetch() with the dashboard's login. The token only ever goes to the dashboard itself. */
    async fetch(input, options) {
      const request = new Request(input, options);
      if (new URL(request.url).origin !== location.origin) throw new TypeError("sparkdash.fetch only calls the dashboard");
      const token = readToken();
      if (token) request.headers.set("Authorization", `Bearer ${token}`);
      return fetch(request);
    },
  };

  if (window.parent === window) return;
  const source = window.parent.document.documentElement;
  const target = document.documentElement;
  const copyTheme = () => {
    const style = window.parent.getComputedStyle(source);
    target.dataset.theme = source.dataset.theme;
    target.lang = source.lang;
    target.style.colorScheme = style.colorScheme;
    for (const color of COLORS) target.style.setProperty(`--color-${color}`, style.getPropertyValue(`--color-${color}`));
  };
  const observer = new MutationObserver(copyTheme);
  const follow = () => {
    copyTheme();
    observer.observe(source, { attributes: true, attributeFilter: ["data-theme", "lang"] });
  };
  follow();
  window.addEventListener("pageshow", follow);
  window.addEventListener("pagehide", () => observer.disconnect());
})();
