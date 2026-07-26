import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { enviarNotificacao } from './pushService.js';
import dotenv from 'dotenv';
import fs from 'fs';
import http from 'http';

dotenv.config();

// ── Firebase Admin ──────────────────────────────────────────────────────────
const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || './serviceAccountKey.json';

if (fs.existsSync(serviceAccountPath)) {
    const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
    initializeApp({ credential: cert(serviceAccount) });
    console.log('✓ Firebase Admin inicializado com sucesso.');
} else {
    console.warn(`[AVISO] Arquivo ${serviceAccountPath} não encontrado. Tentando credenciais de ambiente...`);
    initializeApp();
}

const db = getFirestore();

// ── Utilitário de Data (Fuso de Brasília: UTC-3) ────────────────────────────
// O servidor no Render roda em UTC. Esta função garante que a data usada
// na busca das contas sempre corresponda ao horário de Brasília, não do servidor.
const getDateBRT = (offsetDays = 0) => {
    const agora = new Date();
    // Subtrai 3h para converter UTC → BRT (Brasília)
    const brt = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
    brt.setDate(brt.getDate() + offsetDays);
    return brt.toISOString().split('T')[0]; // Formato: YYYY-MM-DD
};

// ── Rotina Principal de Verificação ─────────────────────────────────────────
const verificarContas = async () => {
    console.log('\n========================================');
    console.log('[VERIFICAR] Iniciando rotina de verificação...');
    console.log(`[VERIFICAR] Horário atual (UTC): ${new Date().toISOString()}`);

    const datasAlvo = [
        { data: getDateBRT(0), texto: 'vence HOJE' },
        { data: getDateBRT(1), texto: 'vence AMANHÃ' },
        { data: getDateBRT(2), texto: 'vence em 2 dias' }
    ];

    console.log(`[VERIFICAR] Datas analisadas (BRT): ${datasAlvo.map(d => d.data).join(' | ')}`);

    let totalEncontradas = 0;
    let totalNotificadas = 0;

    for (const alvo of datasAlvo) {
        let contasSnapshot;
        try {
            contasSnapshot = await db.collectionGroup('bills')
                .where('paid', '==', false)
                .where('date', '==', alvo.data)
                .get();
        } catch (queryError) {
            console.error(`[VERIFICAR] Erro na query para ${alvo.data}:`, queryError.message);
            continue;
        }

        const qtd = contasSnapshot.size;
        totalEncontradas += qtd;
        console.log(`\n[${alvo.texto.toUpperCase()}] ${qtd} conta(s) encontrada(s) para ${alvo.data}`);

        for (const doc of contasSnapshot.docs) {
            const conta = doc.data();
            const { category, value, name } = conta;
            const descricaoConta = `${category || 'Conta'} - R$ ${value}${name ? ` (${name})` : ''}`;

            // Sobe na hierarquia: bills → usuário
            const userRef = doc.ref.parent.parent;
            if (!userRef) {
                console.warn(`  ↳ [AVISO] Conta sem referência de usuário: ${doc.id}`);
                continue;
            }

            const userId = userRef.id;

            let userDoc;
            try {
                userDoc = await userRef.get();
            } catch (userError) {
                console.error(`  ↳ [ERRO] Falha ao buscar usuário ${userId}:`, userError.message);
                continue;
            }

            if (!userDoc.exists) {
                console.warn(`  ↳ [AVISO] Usuário ${userId} não encontrado no Firestore.`);
                continue;
            }

            const userData = userDoc.data();

            if (!userData.pushSubscription) {
                console.log(`  ↳ Usuário ${userId} sem pushSubscription — pulando.`);
                continue;
            }

            // Garante que a subscription é um objeto
            const sub = typeof userData.pushSubscription === 'string'
                ? JSON.parse(userData.pushSubscription)
                : userData.pushSubscription;

            const payload = {
                title: alvo.texto === 'vence HOJE' ? '🚨 Vence HOJE!' : '📅 Lembrete de Vencimento',
                body: `${descricaoConta} ${alvo.texto}!`
            };

            console.log(`  ↳ Enviando para usuário ${userId}: "${payload.body}"`);

            const resultado = await enviarNotificacao(sub, payload);

            if (resultado.success) {
                totalNotificadas++;
                console.log(`  ↳ ✓ Notificação enviada com sucesso!`);
            } else if (resultado.error === 'gone') {
                console.log(`  ↳ Subscription expirada. Removendo do usuário ${userId}...`);
                try {
                    await userRef.update({ pushSubscription: FieldValue.delete() });
                    console.log(`  ↳ ✓ Subscription removida.`);
                } catch (deleteError) {
                    console.error(`  ↳ [ERRO] Falha ao remover subscription:`, deleteError.message);
                }
            } else {
                console.error(`  ↳ ✗ Falha ao enviar notificação: ${resultado.error}`);
            }
        }
    }

    const resumo = {
        totalEncontradas,
        totalNotificadas,
        horario: new Date().toISOString()
    };

    console.log('\n[VERIFICAR] ─── RESUMO ───────────────────────');
    console.log(`  Contas encontradas : ${totalEncontradas}`);
    console.log(`  Notificações enviadas: ${totalNotificadas}`);
    console.log('========================================\n');

    return resumo;
};

// ── Servidor HTTP ────────────────────────────────────────────────────────────
// O token secreto protege o endpoint para que só o cron-job.org autorizado
// consiga disparar a verificação.
const SECRET_TOKEN = process.env.CRON_SECRET;
const PORT = process.env.PORT || 3000;

if (!SECRET_TOKEN) {
    console.warn('[AVISO] Variável CRON_SECRET não definida! O endpoint estará desprotegido.');
}

http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);

    // ── GET / → health check para o Render saber que está vivo
    if (url.pathname === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Robô de Notificações Financeiras está ONLINE!\n');
        return;
    }

    // ── GET /verificar-contas → disparado pelo cron-job.org
    if (url.pathname === '/verificar-contas' && req.method === 'GET') {
        const tokenRecebido = url.searchParams.get('token');

        // Valida o token se CRON_SECRET estiver configurado
        if (SECRET_TOKEN && tokenRecebido !== SECRET_TOKEN) {
            console.warn(`[SEGURANÇA] Acesso negado. Token recebido: "${tokenRecebido}"`);
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Não autorizado' }));
            return;
        }

        // Responde imediatamente para o cron-job.org registrar 200 OK
        // e executa a verificação em seguida (sem bloquear a resposta HTTP)
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', mensagem: 'Verificação de contas iniciada.' }));

        // Executa a rotina de verificação
        verificarContas().catch(err => {
            console.error('[VERIFICAR] Erro não tratado na rotina:', err);
        });

        return;
    }

    // ── Qualquer outra rota → 404
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found\n');

}).listen(PORT, () => {
    console.log(`\n✓ Servidor rodando na porta ${PORT}`);
    console.log(`  Health check : GET /`);
    console.log(`  Verificar contas: GET /verificar-contas?token=<CRON_SECRET>`);
});

console.log('Robô de Notificações Financeiras iniciado e aguardando requisições...');
