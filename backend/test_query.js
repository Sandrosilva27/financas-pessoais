import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { enviarNotificacao } from './pushService.js';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS
    ? path.resolve(__dirname, process.env.GOOGLE_APPLICATION_CREDENTIALS)
    : path.join(__dirname, 'serviceAccountKey.json');
if (fs.existsSync(serviceAccountPath)) {
    const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
    initializeApp({ credential: cert(serviceAccount) });
} else {
    initializeApp();
}

const db = getFirestore();
const enviarTeste = process.argv.includes('--send-test');

const getDateBRT = (offsetDays = 0) => {
    const agora = new Date();
    const brt = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
    brt.setUTCDate(brt.getUTCDate() + offsetDays);
    return brt.toISOString().split('T')[0];
};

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

async function runDiagnostic() {
    const hojeBRT = getDateBRT(0);
    console.log(`[DIAGNÓSTICO] Data de referência (BRT): ${hojeBRT} | Modo envio de teste: ${enviarTeste ? 'ATIVO' : 'DRY-RUN'}`);

    const usersSnapshot = await db.collection('users').get();
    console.log(`[DIAGNÓSTICO] Usuários registrados em /users: ${usersSnapshot.size}`);

    for (const userDoc of usersSnapshot.docs) {
        const userPrefix = userDoc.id.slice(0, 6);
        const [subsSnap, unpaidSnap] = await Promise.all([
            userDoc.ref.collection('pushSubscriptions').get(),
            userDoc.ref.collection('bills').where('paid', '==', false).get()
        ]);

        const dispositivos = new Map();
        for (const subDoc of subsSnap.docs) {
            const sub = parseSubscriptionSegura(subDoc.data().subscription);
            if (sub) {
                dispositivos.set(sub.endpoint, { sub, platform: subDoc.data().platform || 'dispositivo' });
            }
        }

        const userData = userDoc.data() || {};
        if (userData.pushSubscription) {
            const legacy = parseSubscriptionSegura(userData.pushSubscription);
            if (legacy && !dispositivos.has(legacy.endpoint)) {
                dispositivos.set(legacy.endpoint, { sub: legacy, platform: 'legado' });
            }
        }

        let atrasadas = 0;
        let vencemHoje = 0;
        let futuras = 0;

        for (const billDoc of unpaidSnap.docs) {
            const d = billDoc.data().date || '';
            if (d < hojeBRT) atrasadas++;
            else if (d === hojeBRT) vencemHoje++;
            else futuras++;
        }

        // LGPD: exibe apenas contadores agregados e prefixo anonimizado, sem valores ou nomes de contas
        console.log(
            `  • Usuário ${userPrefix}... | Dispositivos Push: ${dispositivos.size} | Pendentes: ${unpaidSnap.size} (atrasadas=${atrasadas}, hoje=${vencemHoje}, futuras=${futuras})`
        );

        if (enviarTeste && dispositivos.size > 0) {
            for (const { sub, platform } of dispositivos.values()) {
                const res = await enviarNotificacao(sub, {
                    title: '🔔 Diagnóstico Controle Financeiro',
                    body: 'Teste de conectividade Web Push concluído com sucesso.',
                    tag: `diag-${hojeBRT}`,
                    url: '/'
                });
                console.log(`    ↳ Disparo de teste [${platform}]: ${res.success ? 'OK' : `FALHA (${res.error})`}`);
            }
        }
    }
}

runDiagnostic().catch((err) => {
    console.error('[DIAGNÓSTICO] Falha na execução:', err.message);
    process.exitCode = 1;
});
