import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import cron from 'node-cron';
import dotenv from 'dotenv';
import { enviarNotificacao } from './pushService.js';
import fs from 'fs';
import http from 'http';

dotenv.config();

// Inicializa Firebase Admin (ajuste o caminho se necessário)
const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || './serviceAccountKey.json';

if (fs.existsSync(serviceAccountPath)) {
    const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
    initializeApp({
        credential: cert(serviceAccount)
    });
    console.log('Firebase Admin inicializado com sucesso.');
} else {
    console.warn(`[AVISO] Arquivo ${serviceAccountPath} não encontrado.`);
    console.warn('O Firebase Admin não foi inicializado corretamente. Providencie a Service Account Key.');
    // Inicializa sem argumentos tentando ler default de ambiente
    initializeApp();
}

const db = getFirestore();

// Formata data para YYYY-MM-DD local
const formatDate = (date) => {
    const d = new Date(date);
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().split('T')[0];
};

// Cron Job: Roda todo dia às 08:00
cron.schedule('0 8 * * *', async () => {
    console.log('[CRON] Iniciando rotina de verificação de contas...');
    try {
        const hoje = new Date();
        const dataAlvoObj = new Date(hoje);
        dataAlvoObj.setDate(hoje.getDate() + 2);
        
        const dataAlvo = formatDate(dataAlvoObj);
        console.log(`Buscando contas para o dia: ${dataAlvo}`);

        const contasSnapshot = await db.collectionGroup('bills')
            .where('paid', '==', false)
            .where('date', '==', dataAlvo)
            .get();

        if (contasSnapshot.empty) {
            console.log('Nenhuma conta pendente para essa data.');
            return;
        }

        console.log(`Encontradas ${contasSnapshot.size} contas pendentes.`);

        for (const doc of contasSnapshot.docs) {
            const conta = doc.data();
            const { category, value, name } = conta;
            
            // doc.ref.parent.parent pega o documento do usuário
            const userRef = doc.ref.parent.parent;
            if (!userRef) continue;
            const userId = userRef.id;

            const userDoc = await userRef.get();
            if (!userDoc.exists) continue;

            const userData = userDoc.data();
            if (userData.pushSubscription) {
                const sub = typeof userData.pushSubscription === 'string' 
                    ? JSON.parse(userData.pushSubscription) 
                    : userData.pushSubscription;

                const payload = {
                    title: 'Lembrete de Vencimento',
                    body: `Sua conta de ${category || 'Serviço'} no valor de R$ ${value} para ${name || 'o destinatário'} vence em 2 dias.`
                };

                const resultado = await enviarNotificacao(sub, payload);

                if (!resultado.success && resultado.error === 'gone') {
                    console.log(`Removendo subscription inválida do usuário ${userId}`);
                    await userRef.update({
                        pushSubscription: FieldValue.delete()
                    });
                }
            }
        }
    } catch (error) {
        console.error('[CRON] Erro na execução:', error);
    }
});

console.log('Robô de Notificações Financeiras iniciado. Aguardando horários agendados...');

// --- SERVIDOR WEB FALSO (DUMMY) PARA O RENDER ---
// Como criamos um "Web Service" no plano gratuito do Render, ele exige que a aplicação abra uma porta web.
// Caso contrário, ele derruba a aplicação achando que travou.
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Robo de Notificacoes Financeiras esta ONLINE e operando!\n');
}).listen(PORT, () => {
    console.log(`Servidor web de suporte rodando na porta ${PORT} para manter o Render feliz.`);
});
