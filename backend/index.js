import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { enviarNotificacao } from './pushService.js';
import dotenv from 'dotenv';
import fs from 'fs';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

// ── Firebase Admin ──────────────────────────────────────────────────────────
const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS
    ? path.resolve(__dirname, process.env.GOOGLE_APPLICATION_CREDENTIALS)
    : path.join(__dirname, 'serviceAccountKey.json');

if (fs.existsSync(serviceAccountPath)) {
    const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
    initializeApp({ credential: cert(serviceAccount) });
    console.log('✓ Firebase Admin inicializado com sucesso.');
} else {
    console.warn(`[AVISO] Arquivo ${serviceAccountPath} não encontrado. Tentando credenciais de ambiente...`);
    initializeApp();
}

const db = getFirestore();

// ── Utilitários ─────────────────────────────────────────────────────────────
// O servidor no Render roda em UTC. Usando getUTCDate/setUTCDate após subtrair 3h,
// a data corresponde sempre ao horário de Brasília (UTC-3), tanto no Render quanto localmente.
const getDateBRT = (offsetDays = 0) => {
    const agora = new Date();
    const brt = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
    brt.setUTCDate(brt.getUTCDate() + offsetDays);
    return brt.toISOString().split('T')[0]; // Formato: YYYY-MM-DD
};

const formatarMoeda = (valor) => {
    const num = Number(valor) || 0;
    return 'R$ ' + num.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const hashCurto = (texto) =>
    crypto.createHash('sha256').update(String(texto || '')).digest('hex').slice(0, 16);

const parseSubscriptionSegura = (raw) => {
    try {
        const sub = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (sub && typeof sub === 'object' && typeof sub.endpoint === 'string' && sub.endpoint.startsWith('https://')) {
            return sub;
        }
    } catch {
        // Ignora JSON inválido
    }
    return null;
};

// Carrega todos os dispositivos inscritos daquele usuário específico (PC + Celular + Legado)
const carregarDispositivosDoUsuario = async (userRef) => {
    const [userDoc, subsSnapshot] = await Promise.all([
        userRef.get(),
        userRef.collection('pushSubscriptions').get()
    ]);

    const dispositivosPorEndpoint = new Map();

    for (const subDoc of subsSnapshot.docs) {
        const data = subDoc.data();
        const sub = parseSubscriptionSegura(data.subscription);
        if (sub) {
            dispositivosPorEndpoint.set(sub.endpoint, {
                sub,
                platform: data.platform || 'dispositivo',
                removerExpirado: () => subDoc.ref.delete()
            });
        }
    }

    // Compatibilidade retroativa com o campo único legado em users/{userId}.pushSubscription
    if (userDoc.exists) {
        const userData = userDoc.data() || {};
        if (userData.pushSubscription) {
            const legacySub = parseSubscriptionSegura(userData.pushSubscription);
            if (legacySub && !dispositivosPorEndpoint.has(legacySub.endpoint)) {
                dispositivosPorEndpoint.set(legacySub.endpoint, {
                    sub: legacySub,
                    platform: 'legado',
                    removerExpirado: () => userRef.update({ pushSubscription: FieldValue.delete() })
                });
            }
        }
    }

    return Array.from(dispositivosPorEndpoint.values());
};

// ── Rotina Principal de Verificação ─────────────────────────────────────────
const verificarContas = async ({ forcarReenvio = false } = {}) => {
    const hojeBRT = getDateBRT(0);

    console.log('\n========================================');
    console.log(`[VERIFICAR] Iniciando rotina de verificação... (forçar=${forcarReenvio})`);
    console.log(`[VERIFICAR] Horário atual (UTC): ${new Date().toISOString()}`);

    const datasAlvo = [
        { data: getDateBRT(-7), texto: 'está ATRASADA há 7 dias', tipo: 'overdue' },
        { data: getDateBRT(-3), texto: 'está ATRASADA há 3 dias', tipo: 'overdue' },
        { data: getDateBRT(-2), texto: 'está ATRASADA há 2 dias', tipo: 'overdue' },
        { data: getDateBRT(-1), texto: 'venceu ONTEM (em atraso)', tipo: 'overdue' },
        { data: hojeBRT, texto: 'vence HOJE', tipo: 'today' },
        { data: getDateBRT(1), texto: 'vence AMANHÃ', tipo: 'upcoming' },
        { data: getDateBRT(2), texto: 'vence em 2 dias', tipo: 'upcoming' }
    ];

    const mapaAlvos = new Map(datasAlvo.map((d) => [d.data, d]));
    const dataMin = datasAlvo[0].data;
    const dataMax = datasAlvo[datasAlvo.length - 1].data;

    console.log(`[VERIFICAR] Janela analisada (BRT): ${dataMin} até ${dataMax}`);

    let totalEncontradas = 0;
    let totalNotificadas = 0;
    let totalJaEnviadasHoje = 0;

    // Agrupa contas pendentes estritamente por userId para isolamento total entre usuários
    // e para ler os dispositivos de cada usuário apenas uma vez por execução.
    const contasPorUsuario = new Map();
    const contagemPorData = new Map(datasAlvo.map((d) => [d.data, 0]));

    let rangeSnapshot = null;
    try {
        rangeSnapshot = await db.collectionGroup('bills')
            .where('paid', '==', false)
            .where('date', '>=', dataMin)
            .where('date', '<=', dataMax)
            .get();
    } catch (queryError) {
        console.error(`[VERIFICAR] Erro na consulta de contas (${dataMin}..${dataMax}):`, queryError.message);
    }

    if (rangeSnapshot) {
        for (const doc of rangeSnapshot.docs) {
            const dadosConta = doc.data();
            const alvo = mapaAlvos.get(dadosConta.date);
            if (!alvo) continue;

            // Valida hierarquia exata: users/{userId}/bills/{billId}
            const billsCol = doc.ref.parent;
            const userRef = billsCol ? billsCol.parent : null;
            const usersCol = userRef ? userRef.parent : null;

            if (!userRef || !usersCol || billsCol.id !== 'bills' || usersCol.id !== 'users') {
                console.warn(`  ↳ [AVISO] Caminho inesperado ignorado para documento ${doc.id}`);
                continue;
            }

            totalEncontradas++;
            contagemPorData.set(alvo.data, (contagemPorData.get(alvo.data) || 0) + 1);

            const userId = userRef.id;
            if (!contasPorUsuario.has(userId)) {
                contasPorUsuario.set(userId, { userRef, itens: [] });
            }
            contasPorUsuario.get(userId).itens.push({
                billId: doc.id,
                conta: dadosConta,
                alvo
            });
        }
    }

    for (const alvo of datasAlvo) {
        const qtd = contagemPorData.get(alvo.data) || 0;
        if (qtd > 0 || alvo.tipo !== 'overdue') {
            console.log(`[${alvo.texto.toUpperCase()}] ${qtd} conta(s) encontrada(s) para ${alvo.data}`);
        }
    }

    // Processa usuário por usuário de maneira completamente isolada
    for (const [userId, { userRef, itens }] of contasPorUsuario.entries()) {
        const userPrefix = userId.slice(0, 6);
        let dispositivos;
        try {
            dispositivos = await carregarDispositivosDoUsuario(userRef);
        } catch (err) {
            console.error(`  ↳ [ERRO] Falha ao carregar dispositivos do usuário ${userPrefix}...:`, err.message);
            continue;
        }

        if (dispositivos.length === 0) {
            console.log(`  ↳ Usuário ${userPrefix}... sem dispositivos Push inscritos — pulando.`);
            continue;
        }

        // Controle diário para não repetir a mesma notificação caso o cron rode mais de uma vez no dia
        const logRef = userRef.collection('pushDeliveryLog').doc(hojeBRT);
        let enviadosHoje = {};
        if (!forcarReenvio) {
            try {
                const logDoc = await logRef.get();
                if (logDoc.exists && logDoc.data().sent && typeof logDoc.data().sent === 'object') {
                    enviadosHoje = { ...logDoc.data().sent };
                }
            } catch {
                enviadosHoje = {};
            }
        }

        let gravarLog = false;

        for (const { billId, conta, alvo } of itens) {
            const { category, value, name } = conta;
            const valorFormatado = formatarMoeda(value);
            const descricaoConta = `${category || 'Conta'} - ${valorFormatado}${name ? ` (${name})` : ''}`;

            const tituloPush = alvo.tipo === 'overdue'
                ? '⚠️ Conta em Atraso!'
                : (alvo.tipo === 'today' ? '🚨 Conta vence HOJE!' : '📅 Lembrete de Vencimento');

            const payload = {
                title: tituloPush,
                body: `${descricaoConta} ${alvo.texto}!`,
                tag: `bill-${billId}-${alvo.data}-${hojeBRT}`,
                url: '/'
            };

            // Inclui hash de data/tipo/valor/nome para que se o usuário reagendar ou editar a conta no dia,
            // o alerta atualizado seja disparado imediatamente sem colidir com envios anteriores do mesmo dia.
            const assinaturaEstadoConta = hashCurto(`${alvo.data}|${alvo.tipo}|${Number(value) || 0}|${name || ''}|${category || ''}`);

            for (const disp of dispositivos) {
                const chaveEntrega = `${billId}_${assinaturaEstadoConta}_${hashCurto(disp.sub.endpoint)}`;
                if (!forcarReenvio && enviadosHoje[chaveEntrega]) {
                    totalJaEnviadasHoje++;
                    continue;
                }

                // LGPD: não registrar valores, descrições ou categorias financeiras em logs
                console.log(`  ↳ Enviando lembrete (${alvo.texto}) para usuário ${userPrefix}... [${disp.platform}]`);

                const resultado = await enviarNotificacao(disp.sub, payload);

                if (resultado.success) {
                    totalNotificadas++;
                    enviadosHoje[chaveEntrega] = true;
                    gravarLog = true;
                    console.log(`  ↳ ✓ Notificação entregue (${disp.platform})!`);
                } else if (resultado.error === 'gone') {
                    console.log(`  ↳ Assinatura expirada (${disp.platform}). Removendo do usuário ${userPrefix}...`);
                    try {
                        await disp.removerExpirado();
                        console.log(`  ↳ ✓ Assinatura expirada removida.`);
                    } catch (deleteError) {
                        console.error(`  ↳ [ERRO] Falha ao remover assinatura:`, deleteError.message);
                    }
                } else {
                    console.error(`  ↳ ✗ Falha ao enviar notificação para ${disp.platform} (código: ${resultado.error}).`);
                }
            }
        }

        if (gravarLog) {
            try {
                await logRef.set({
                    date: hojeBRT,
                    updatedAt: new Date().toISOString(),
                    sent: enviadosHoje
                }, { merge: true });
            } catch (logErr) {
                console.warn(`  ↳ [AVISO] Não foi possível salvar log diário para ${userPrefix}...:`, logErr.message);
            }
        }
    }

    const resumo = {
        totalEncontradas,
        totalNotificadas,
        totalJaEnviadasHoje,
        usuariosComPendencias: contasPorUsuario.size,
        horario: new Date().toISOString()
    };

    console.log('\n[VERIFICAR] ─── RESUMO ───────────────────────');
    console.log(`  Contas encontradas       : ${totalEncontradas}`);
    console.log(`  Usuários com pendências  : ${contasPorUsuario.size}`);
    console.log(`  Notificações enviadas    : ${totalNotificadas}`);
    console.log(`  Já entregues hoje (pulo) : ${totalJaEnviadasHoje}`);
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

    // ── GET / → health check para o Render saber que está vivo (acessado a cada 10 min)
    if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Robô de Notificações Financeiras está ONLINE! (v2.0 multi-dispositivo)\n');
        return;
    }

    // ── GET ou POST /verificar-contas → disparado pelo cron-job.org 1x por dia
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

        const forcarReenvio = url.searchParams.get('force') === '1';
        const agoraMs = Date.now();
        if (verificacaoEmAndamento || (!forcarReenvio && (agoraMs - ultimaExecucaoMs) < MIN_INTERVAL_MS)) {
            res.writeHead(429, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Verificação já em andamento ou executada recentemente.' }));
            return;
        }

        verificacaoEmAndamento = true;
        ultimaExecucaoMs = agoraMs;

        // Responde imediatamente para o cron-job.org registrar 200 OK sem risco de timeout
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', mensagem: 'Verificação de contas iniciada.', forcarReenvio }));

        // Executa a rotina de verificação em background
        verificarContas({ forcarReenvio })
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
