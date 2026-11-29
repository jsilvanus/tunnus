/**
 * Service Worker helper for Web Push notifications.
 *
 * Each client application (e.g. Vuorot, Palaute, etc.) can serve this file as
 * its service worker script (e.g. `/sw.js`) or import it via `importScripts()`.
 *
 * It listens for:
 * 1. 'push' events -> displays the notification banner via registration.showNotification
 * 2. 'notificationclick' events -> focuses an open window with the target URL or opens a new one
 */

/**
 * @typedef {{ json(): any, text(): string }} PushMessageData
 */

/**
 * @typedef {{ data: PushMessageData | null, waitUntil(promise: Promise<unknown>): void }} PushEvent
 */

/**
 * @typedef {{ close(): void, data?: { url?: string } }} ClickedNotification
 */

/**
 * @typedef {{ notification: ClickedNotification, waitUntil(promise: Promise<unknown>): void }} NotificationClickEvent
 */

/**
 * @typedef {{ url: string, focus(): Promise<unknown> }} WindowClientLike
 */

/**
 * Minimal view of the service worker global scope used by this file.
 * @typedef {{
 *   registration: { showNotification(title: string, options?: NotificationOptions): Promise<unknown> },
 *   clients: {
 *     matchAll(options: { type: string, includeUncontrolled: boolean }): Promise<WindowClientLike[]>,
 *     openWindow?: (url: string) => Promise<unknown>,
 *   },
 *   addEventListener(type: 'push', listener: (event: PushEvent) => void): void,
 *   addEventListener(type: 'notificationclick', listener: (event: NotificationClickEvent) => void): void,
 * }} ServiceWorkerScope
 */

const sw = /** @type {ServiceWorkerScope} */ (/** @type {unknown} */ (self));

sw.addEventListener('push', (event) => {
  /** @type {Record<string, any>} */
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { title: 'Uusi ilmoitus', body: event.data.text() };
    }
  }

  const title = payload.title || 'Uusi ilmoitus';
  /** @type {NotificationOptions} */
  const options = {
    body: payload.body || '',
    icon: payload.icon || '/icon.png',
    badge: payload.badge || '/badge.png',
    tag: payload.tag || undefined,
    data: payload.data || { url: '/' },
  };

  event.waitUntil(sw.registration.showNotification(title, options));
});

sw.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const targetUrl = event.notification.data?.url || '/';

  event.waitUntil(
    sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url === targetUrl && 'focus' in client) {
          return client.focus();
        }
      }
      if (sw.clients.openWindow) {
        return sw.clients.openWindow(targetUrl);
      }
    }),
  );
});
