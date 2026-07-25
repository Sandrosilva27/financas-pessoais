import webpush from 'web-push';
import dotenv from 'dotenv';
dotenv.config();

webpush.setVapidDetails(
    process.env.VAPID_MAILTO || 'mailto:suporte@seudominio.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
);

export const enviarNotificacao = async (subscription, payload) => {
    try {
        await webpush.sendNotification(subscription, JSON.stringify(payload));
        return { success: true };
    } catch (error) {
        console.error('Erro ao enviar push:', error.statusCode, error.body);
        if (error.statusCode === 410 || error.statusCode === 404) {
            return { success: false, error: 'gone' };
        }
        return { success: false, error: error.message };
    }
};
