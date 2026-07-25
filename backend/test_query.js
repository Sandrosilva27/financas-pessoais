import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { enviarNotificacao } from './pushService.js';
import fs from 'fs';

const serviceAccount = JSON.parse(fs.readFileSync('./serviceAccountKey.json', 'utf8'));
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

async function runTest() {
    console.log('Buscando contas varrendo o banco manualmente (sem index)...');
    
    const usersSnapshot = await db.collection('users').get();
    for (const userDoc of usersSnapshot.docs) {
        const billsSnapshot = await userDoc.ref.collection('bills').get();
        for (const billDoc of billsSnapshot.docs) {
            const conta = billDoc.data();
            console.log(`[USER ${userDoc.id}] Conta: ${conta.name || conta.category} | Valor: ${conta.value} | Paga: ${conta.paid} | Date: ${conta.date}`);
            
            if (conta.date === '2026-07-26' && conta.paid === false) {
                console.log('>>> ENCONTRAMOS A CONTA TESTE PARA O DIA 26! <<<');
                const userData = userDoc.data();
                if (userData.pushSubscription) {
                    console.log(`-> O usuário tem pushSubscription salva! Vamos tentar disparar o PUSH agora...`);
                    try {
                        let sub = userData.pushSubscription;
                        if (typeof sub === 'string') sub = JSON.parse(sub);
                        
                        const payload = {
                            title: 'Teste Bot Finanças 🤖',
                            body: `Sua conta "${conta.name || conta.category}" de R$ ${conta.value} vence amanhã!`,
                            url: '/'
                        };
                        
                        await enviarNotificacao(sub, payload);
                        console.log('Push enviado com SUCESSO pelo script de teste!');
                    } catch (e) {
                        console.error('Erro ao enviar push manual:', e);
                    }
                } else {
                    console.log(`-> ALERTA: O usuário NÃO tem pushSubscription salva!`);
                }
            }
        }
    }
}

runTest().catch(console.error);
