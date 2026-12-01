import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { enviarNotificacao } from './pushService.js';
import dotenv from 'dotenv';
import fs from 'fs';
import http from 'http';
import crypto from 'crypto';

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

            // Garante que a subscription é um objeto válido
            let sub;
            try {
                sub = typeof userData.pushSubscription === 'string'
                    ? JSON.parse(userData.pushSubscription)
                    : userData.pushSubscription;
            } catch {
                console.warn(`  ↳ [AVISO] pushSubscription inválida para usuário ${userId.slice(0, 6)}... — pulando.`);
                continue;
            }

            if (!sub || typeof sub !== 'object' || !sub.endpoint) {
                console.warn(`  ↳ [AVISO] pushSubscription incompleta para usuário ${userId.slice(0, 6)}... — pulando.`);
                continue;
            }

            const payload = {
                title: alvo.texto === 'vence HOJE' ? '🚨 Vence HOJE!' : '📅 Lembrete de Vencimento',
                body: `${descricaoConta} ${alvo.texto}!`
            };

            // LGPD: não registrar valores, descrições ou categorias financeiras em logs
            console.log(`  ↳ Enviando lembrete (${alvo.texto}) para usuário ${userId.slice(0, 6)}...`);

            const resultado = await enviarNotificacao(sub, payload);

            if (resultado.success) {
                totalNotificadas++;
                console.log(`  ↳ ✓ Notificação enviada com sucesso!`);
            } else if (resultado.error === 'gone') {
                console.log(`  ↳ Subscription expirada. Removendo do usuário ${userId.slice(0, 6)}...`);
                try {
                    await userRef.update({ pushSubscription: FieldValue.delete() });
                    console.log(`  ↳ ✓ Subscription removida.`);
                } catch (deleteError) {
                    console.error(`  ↳ [ERRO] Falha ao remover subscription:`, deleteError.message);
                }
            } else {
                console.error(`  ↳ ✗ Falha ao enviar notificação (código: ${resultado.error}).`);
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
// O token secreto protege o endpoint para que só o cron autorizado
// consiga disparar a verificação (fail-closed: sem CRON_SECRET, recusa acesso).
const SECRET_TOKEN = (process.env.CRON_SECRET || '').trim();
const PORT = process.env.PORT || 3000;
const MIN_INTERVAL_MS = 60 * 1000; // Cooldown mínimo de 1 minuto entre execuções

let verificacaoEmAndamento = false;
let ultimaExecucaoMs = 0;

if (!SECRET_TOKEN) {
    console.error('[SEGURANÇA] Variável CRON_SECRET não definida! O endpoint /verificar-contas ficará bloqueado (fail-closed).');
}

const tokensIguais = (recebido, esperado) => {
    if (!recebido || !esperado) return false;
    const hashRecebido = crypto.createHash('sha256').update(String(recebido)).digest();
    const hashEsperado = crypto.createHash('sha256').update(String(esperado)).digest();
    return crypto.timingSafeEqual(hashRecebido, hashEsperado);
};

const extrairToken = (req, url) => {
    const authHeader = req.headers['authorization'];
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        return { token: authHeader.slice(7).trim(), viaQuery: false };
    }
    const cronHeader = req.headers['x-cron-secret'];
    if (typeof cronHeader === 'string' && cronHeader.trim()) {
        return { token: cronHeader.trim(), viaQuery: false };
    }
    const queryToken = url.searchParams.get('token');
    if (queryToken) {
        return { token: queryToken, viaQuery: true };
    }
    return { token: '', viaQuery: false };
};

const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store'
};

http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);

    // ── GET / → health check para o Render saber que está vivo
    if (url.pathname === '/' && req.method === 'GET') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Robô de Notificações Financeiras está ONLINE!\n');
        return;
    }

    // ── GET ou POST /verificar-contas → disparado pelo cron-job.org
    if (url.pathname === '/verificar-contas' && (req.method === 'GET' || req.method === 'POST')) {
        // Fail-closed: bloqueia se CRON_SECRET não estiver configurado
        if (!SECRET_TOKEN) {
            console.error('[SEGURANÇA] Requisição bloqueada: CRON_SECRET não configurado.');
            res.writeHead(503, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Serviço indisponível' }));
            return;
        }

        const { token: tokenRecebido, viaQuery } = extrairToken(req, url);

        if (!tokensIguais(tokenRecebido, SECRET_TOKEN)) {
            // Nunca registrar o valor do token recebido em logs
            console.warn('[SEGURANÇA] Acesso negado em /verificar-contas (credencial inválida ou ausente).');
            res.writeHead(401, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Não autorizado' }));
            return;
        }

        if (viaQuery) {
            console.warn('[SEGURANÇA] Token enviado via query string. Prefira o header "Authorization: Bearer <CRON_SECRET>" ou "X-Cron-Secret".');
        }

        const agoraMs = Date.now();
        if (verificacaoEmAndamento || (agoraMs - ultimaExecucaoMs) < MIN_INTERVAL_MS) {
            res.writeHead(429, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Verificação já em andamento ou executada recentemente.' }));
            return;
        }

        verificacaoEmAndamento = true;
        ultimaExecucaoMs = agoraMs;

        // Responde imediatamente para o cron-job.org registrar 200 OK
        // e executa a verificação em seguida (sem bloquear a resposta HTTP)
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', mensagem: 'Verificação de contas iniciada.' }));

        // Executa a rotina de verificação
        verificarContas()
            .catch(err => {
                console.error('[VERIFICAR] Erro não tratado na rotina:', err.message);
            })
            .finally(() => {
                verificacaoEmAndamento = false;
            });

        return;
    }

    // ── Qualquer outra rota → 404
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');

}).listen(PORT, () => {
    console.log(`\n✓ Servidor rodando na porta ${PORT}`);
    console.log(`  Health check : GET /`);
    console.log(`  Verificar contas: POST/GET /verificar-contas (header Authorization: Bearer <CRON_SECRET>)`);
});

console.log('Robô de Notificações Financeiras iniciado e aguardando requisições...');
