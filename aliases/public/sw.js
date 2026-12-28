/*
 * A service worker that caches nothing.
 *
 * It exists so the app is installable -- iOS wants one registered before it
 * will treat a page as a real home-screen app. Caching is deliberately absent:
 * a stale list of aliases, shown confidently from a cache, is worse than an
 * honest failure to reach the server.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
