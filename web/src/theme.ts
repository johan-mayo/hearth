// Light, dark, or whichever the system is in. The choice is kept in this browser only: it is
// never sent to the server. Auto is the absence of a choice, so nothing is stored for it.
// web/public/theme-init.js reads the same key before the page is first drawn.

export type Theme = "auto" | "light" | "dark";
export const THEMES: readonly Theme[] = ["auto", "light", "dark"];
export const THEME_LABEL: Record<Theme, string> = { auto: "Auto", light: "Light", dark: "Dark" };
const KEY = "hearth-theme";

/** The stored choice. Storage can be switched off or full; then it is as if nothing had been chosen. */
export function readTheme(): Theme {
  try {
    const stored = localStorage.getItem(KEY);
    return stored === "light" || stored === "dark" ? stored : "auto";
  } catch {
    return "auto";
  }
}

/** Puts a theme on the page. The stylesheet does the rest from the attribute, or from the system when there is none. */
export function applyTheme(theme: Theme): void {
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

/** Applies a choice and keeps it. If it cannot be kept it still holds for as long as this page is open. */
export function chooseTheme(theme: Theme): void {
  applyTheme(theme);
  try {
    if (theme === "auto") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // Nothing to do: the page has the theme, and the next visit follows the system.
  }
}
