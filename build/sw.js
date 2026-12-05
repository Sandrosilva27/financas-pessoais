const CACHE_NAME = 'financas-static-v2.4';
const VAPID_PUBLIC_KEY = 'BJ1sWtHHRQdhp7CxYcy6C-k8Kbzsz6rhXMJyUF_E20cA3qD-Rb51xAwNPdIJ0T_Fad3_eDgpriRhAZsA7vWPplg';

const STATIC_ASSETS = [
    '/',
    '/index.html',
    '/styles.css?v=2.4',
    '/app.js?v=2.4',
    '/js/config.js',
    '/js/utils.js',
    '/js/state.js',
    '/js/ui.js',
    '/js/offline.js',
    '/js/categories.js',
    '/js/render.js',
    '/js/finance.js',
    '/js/push.js',
    '/manifest.json',
    '/logo.png',
    '/icon-192.png',
    '/icon-512.png',
    '/icon-maskable-512.png',
    '/vendor/lucide.min.js',
    '/vendor/chart.umd.min.js',
    '/vendor/firebase-app-compat.js',
    '/vendor/firebase-auth-compat.js',
    '/vendor/firebase-firestore-compat.js'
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

function fetchWithTimeout(input, timeoutMs, init) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('sw-timeout')), timeoutMs);
        fetch(input, init).then(
            (res) => {
                clearTimeout(timer);
                resolve(res);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            }
        );
    });
}

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => Promise.all(
                STATIC_ASSETS.map(async (assetUrl) => {
                    const res = await fetch(new Request(assetUrl, { cache: 'reload' }));
                    if (!res.ok) {
                        throw new Error(`Falha ao armazenar asset em cache: ${assetUrl} (${res.status})`);
                    }
                    await cache.put(assetUrl, res);
                })
            ))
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

    // Cache opcional para fontes Google (suportam CORS, leves e sem risco de resposta opaca)
    if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
        event.respondWith(
            caches.match(req).then((cached) => {
                const networkFetch = fetch(req).then((res) => {
                    if (res && res.status === 200) {
                        const clone = res.clone();
                        caches.open(CACHE_NAME).then((c) => c.put(req, clone));
                    }
                    return res;
                });
                return cached || networkFetch.catch(() => new Response('', { status: 204 }));
            })
        );
        return;
    }

    // Nunca intercepta APIs externas (Firebase Auth / Cloud Firestore / Google APIs)
    if (url.origin !== self.location.origin) return;

    // Ignora /frames/ para não estourar a cota de Cache Storage em PWAs mobile (iOS/Android)
    if (url.pathname.startsWith('/frames/')) return;

    // Bibliotecas fixas em /vendor/: Cache-First (carregamento instantâneo online e offline)
    if (url.pathname.startsWith('/vendor/')) {
        event.respondWith(
            caches.match(req).then((cached) => {
                if (cached) return cached;
                return fetch(req).then((res) => {
                    if (res && res.status === 200 && res.type === 'basic') {
                        const clone = res.clone();
                        caches.open(CACHE_NAME).then((c) => c.put(req, clone));
                    }
                    return res;
                });
            })
        );
        return;
    }

    // App shell (HTML, CSS, JS, ícones): Network-First com timeout curto para abrir rápido mesmo em rede instável/offline
    event.respondWith(
        caches.match(req).then((cached) => {
            const networkAttempt = cached
                ? fetchWithTimeout(req.url, 2500, { cache: 'no-cache' })
                : fetch(req.url, { cache: 'no-cache' });
            return networkAttempt
                .then((networkRes) => {
                    if (networkRes && networkRes.status === 200 && networkRes.type === 'basic') {
                        const resClone = networkRes.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(req, resClone));
                    }
                    return networkRes;
                })
                .catch(() => cached || (req.mode === 'navigate' ? caches.match('/index.html') : Response.error()));
        })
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
        icon: '/icon-192.png',
        badge: '/icon-192.png',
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
