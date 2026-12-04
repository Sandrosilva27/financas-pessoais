const CACHE_NAME = 'financas-static-v1.10';
const VAPID_PUBLIC_KEY = 'BJ1sWtHHRQdhp7CxYcy6C-k8Kbzsz6rhXMJyUF_E20cA3qD-Rb51xAwNPdIJ0T_Fad3_eDgpriRhAZsA7vWPplg';

const STATIC_ASSETS = [
    '/',
    '/index.html',
    '/styles.css?v=1.8',
    '/app.js?v=1.9',
    '/manifest.json',
    '/logo.png'
];

function urlB64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(STATIC_ASSETS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    // Cache apenas arquivos estáticos essenciais da mesma origem.
    // Ignora /frames/ para não estourar a cota de Cache Storage em PWAs mobile (iOS/Android),
    // o que poderia fazer o sistema operacional remover o Service Worker e desativar o Push.
    if (url.origin !== self.location.origin) return;
    if (url.pathname.startsWith('/frames/')) return;

    event.respondWith(
        fetch(req)
            .then((networkRes) => {
                if (networkRes && networkRes.status === 200 && networkRes.type === 'basic') {
                    const resClone = networkRes.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, resClone));
                }
                return networkRes;
            })
            .catch(() => caches.match(req).then((cached) => cached || caches.match('/index.html')))
    );
});

self.addEventListener('push', (event) => {
    let data = {};
    if (event.data) {
        try {
            data = event.data.json();
        } catch {
            data = { title: 'Lembrete de Vencimento', body: event.data.text() };
        }
    }

    const title = data.title || 'Lembrete de Vencimento';
    const targetUrl = data.url || '/';
    const options = {
        body: data.body || 'Você tem uma conta vencendo em breve.',
        icon: '/logo.png',
        badge: '/logo.png',
        tag: data.tag || `financas-push-${Date.now()}`,
        renotify: true,
        vibrate: [200, 100, 200],
        requireInteraction: false,
        data: {
            url: targetUrl
        }
    };

    event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();

    const relativeUrl = (event.notification && event.notification.data && event.notification.data.url) || '/';
    const targetUrl = new URL(relativeUrl, self.location.origin).href;

    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
            for (const client of clientList) {
                if (client.url.startsWith(self.location.origin) && 'focus' in client) {
                    return client.focus();
                }
            }
            if (clients.openWindow) {
                return clients.openWindow(targetUrl);
            }
        })
    );
});

// Renovação automática caso o sistema operacional do celular rotacione o token de Push em background
self.addEventListener('pushsubscriptionchange', (event) => {
    event.waitUntil(
        self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlB64ToUint8Array(VAPID_PUBLIC_KEY)
        }).then((newSub) => {
            return clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
                clientList.forEach((client) => {
                    client.postMessage({
                        type: 'PUSH_SUBSCRIPTION_CHANGED',
                        subscription: newSub ? newSub.toJSON() : null
                    });
                });
            });
        }).catch(() => {})
    );
});
