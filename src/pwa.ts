/**
 * Register the offline service worker (`sw.js`, emitted by `pwa/serviceWorkerPlugin.ts` at build time).
 * Production builds only: the dev server has no `sw.js`, and a worker there would cache stale modules.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD) return;
  const nav = globalThis.navigator;
  if (!nav || !('serviceWorker' in nav)) return;
  const base = import.meta.env.BASE_URL ?? '/';
  globalThis.addEventListener?.('load', () => {
    nav.serviceWorker.register(`${base}sw.js`, { scope: base }).catch(() => {
      // Offline support is a bonus; the app works without it.
    });
  });
}
