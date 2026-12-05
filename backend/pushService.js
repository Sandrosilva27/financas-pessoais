import webpush from 'web-push';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const vapidConfigured = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);

if (vapidConfigured) {
    webpush.setVapidDetails(
        process.env.VAPID_MAILTO || 'mailto:suporte@seudominio.com',
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
} else {
    console.error('[SEGURANÇA] Chaves VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY não configuradas.');
}

export const enviarNotificacao = async (subscription, payload) => {
    if (!vapidConfigured) {
        return { success: false, error: 'vapid_not_configured' };
    }
    try {
        // urgency: 'high' e TTL de 24h são essenciais para acordar aparelhos Android (Doze Mode)
        // e iPhones (PWA na Tela de Início) mesmo com a tela bloqueada.
        await webpush.sendNotification(subscription, JSON.stringify(payload), {
            TTL: 86400,
            urgency: 'high'
        });
        return { success: true };
    } catch (error) {
        // Não logar error.body para evitar vazamento de endpoints/chaves de push
        console.error('Erro ao enviar push (status):', error.statusCode || 'unknown');
        if (error.statusCode === 410 || error.statusCode === 404) {
            return { success: false, error: 'gone' };
        }
        return { success: false, error: error.statusCode ? `http_${error.statusCode}` : 'send_failed' };
    }
};
