// Recebe as notificações com o app fechado. Não guarda páginas em cache: a escala vem sempre atualizada.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let message = {};
  try { message = event.data.json(); } catch { /* aviso sem conteúdo */ }
  event.waitUntil(self.registration.showNotification(message.title || 'Escala', {
    body: message.body || 'Abra o app para ver as novidades.',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: message.tag,
    lang: 'pt-BR',
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windows => (windows.length ? windows[0].focus() : self.clients.openWindow('/'))));
});
