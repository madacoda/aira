export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "color-scheme";

export function readThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

export function resolveEffectiveTheme(pref: ThemePreference): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window === "undefined") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyThemePreference(pref: ThemePreference, persist = true): void {
  if (typeof document === "undefined") return;
  const metaContent = pref === "system" ? "light dark" : pref;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.content = metaContent;
  }
  const effective = resolveEffectiveTheme(pref);
  document.documentElement.classList.toggle("dark", effective === "dark");

  if (!persist || typeof window === "undefined") return;
  try {
    if (pref === "system") {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(THEME_STORAGE_KEY, pref);
    }
  } catch {
    // Ignore storage denial (private browsing / site data blocked)
  }
}

export function subscribeThemeChanges(onChange: (pref: ThemePreference) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handleSystem = () => {
    const current = readThemePreference();
    applyThemePreference(current, false);
    onChange(current);
  };
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
    const next = readThemePreference();
    applyThemePreference(next, false);
    onChange(next);
  };
  mq.addEventListener("change", handleSystem);
  window.addEventListener("storage", handleStorage);
  return () => {
    mq.removeEventListener("change", handleSystem);
    window.removeEventListener("storage", handleStorage);
  };
}
