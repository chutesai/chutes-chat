/**
 * One automatic reload when an island's code from an earlier deployment can no longer load.
 *
 * Each deployment serves only its own hashed /_astro files. A page whose HTML came from the
 * previous deployment (a browser or prefetch copy, or an edge still serving the old version while
 * the new one rolls out) asks for files that now answer with the 404 page (text/html), so its
 * islands fail with "Failed to fetch dynamically imported module" and never hydrate. Astro then
 * dispatches `astro:hydration-error`. A fresh load gets the current HTML, so this reloads once.
 *
 * Guard: at most one automatic reload per tab in RELOAD_WINDOW_MS, recorded in sessionStorage (a
 * time only, never a credential). A page that still fails after that reload stays as it is, so it
 * can never loop; without sessionStorage, or offline, it never reloads. Other hydration errors
 * (a component that throws) are left to Astro's own logging.
 *
 * The page layouts (chat/src/layouts/ChatShell.astro among them) inline this function's source (it
 * must work before any bundled file loads), so it must stay self-contained: no imports and no outer
 * variables.
 */
export function installStaleAssetReload(win: Window): void {
  const KEY = 'chutes.stale-asset-reload', RELOAD_WINDOW_MS = 10 * 60 * 1000;
  const marked = win as Window & { chutesStaleAssetReload?: boolean };
  if (marked.chutesStaleAssetReload) return;
  marked.chutesStaleAssetReload = true;
  win.document.addEventListener('astro:hydration-error', event => {
    const error = (event as CustomEvent<{ error?: unknown }>).detail?.error;
    // Chromium, Firefox and Safari messages for a module script that could not be fetched or parsed.
    if (!(error instanceof TypeError) || !/dynamically imported module|importing a module script failed/i.test(error.message) || !win.navigator.onLine) return;
    try {
      const last = Number(win.sessionStorage.getItem(KEY));
      if (last > 0 && Date.now() - last < RELOAD_WINDOW_MS) return;
      win.sessionStorage.setItem(KEY, String(Date.now()));
    } catch { return; }
    event.preventDefault();
    win.location.reload();
  });
}
