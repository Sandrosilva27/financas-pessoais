self.addEventListener('push', function(event) {
    let data = {};
    if (event.data) {
        try {
            data = event.data.json();
        } catch (e) {
            data = { title: 'Nova Notificação', body: event.data.text() };
        }
    }

    const title = data.title || 'Lembrete de Vencimento';
    const options = {
        body: data.body || 'Você tem uma conta vencendo em breve.',
        icon: '/logo.png',
        badge: '/logo.png',
        data: {
            url: self.registration.scope
        }
    };

    event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function(event) {
    event.notification.close();
    
    // Abre a aba do aplicativo ou foca nela se já estiver aberta
    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(clientList) {
            for (let i = 0; i < clientList.length; i++) {
                let client = clientList[i];
                if (client.url.includes(self.registration.scope) && 'focus' in client) {
                    return client.focus();
                }
            }
            if (clients.openWindow) {
                return clients.openWindow('/');
            }
        })
    );
});
