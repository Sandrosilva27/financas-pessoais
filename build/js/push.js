/* ========================================
   Controle Financeiro - Push Multi-Device & LGPD
   ======================================== */

import { auth, db, VAPID_PUBLIC_KEY, PUSH_OPTOUT_PREFIX, MAX_TEXT_LENGTH } from './config.js';
import {
    urlB64ToUint8Array,
    isIOSDevice,
    isStandalonePWA,
    detectPlatformLabel,
    computeEndpointSubId,
    isValidDateString,
    getMonthKeyFromDate,
    createBillPayload,
    isPositiveFinite,
    sanitizeFirestoreDocId
} from './utils.js';
import { $, state, getUserRef, getBillsCollection } from './state.js';
import { showToast, showLoading, hideLoading, showConfirm, showModal, hideModal } from './ui.js';
import {
    getDocSmart,
    getQuerySmart,
    runFirestoreWrite,
    commitBatchOperations,
    clearLedgerCacheLocally,
    hydrateLedgerAndWarmCache,
    syncAccumulatedDisplay
} from './offline.js';
import {
    mergeCustomCategoriesList,
    saveCustomCategoriesLocally,
    syncCategorySelects,
    applyProfileData
} from './categories.js';
import { renderUI } from './render.js';

function isPushOptedOutLocally(uid) {
    if (!uid) return false;
    try {
        return localStorage.getItem(`${PUSH_OPTOUT_PREFIX}${uid}`) === '1';
    } catch {
        return false;
    }
}

function setPushOptOutLocally(uid, optedOut) {
    if (!uid) return;
    try {
        if (optedOut) {
            localStorage.setItem(`${PUSH_OPTOUT_PREFIX}${uid}`, '1');
        } else {
            localStorage.removeItem(`${PUSH_OPTOUT_PREFIX}${uid}`);
        }
    } catch {
        // Ignora indisponibilidade de localStorage
    }
}

async function getActiveServiceWorkerRegistration() {
    const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
    reg.update().catch(() => {});
    if (reg.active) return reg;
    return await navigator.serviceWorker.ready;
}

async function saveDeviceSubscriptionToFirestore(uid, subscription, isNewConsent = false) {
    if (!uid || !subscription || !subscription.endpoint) return null;
    const subId = await computeEndpointSubId(subscription.endpoint);
    const nowIso = new Date().toISOString();
    const subRef = db.collection('users').doc(uid).collection('pushSubscriptions').doc(subId);

    const payload = {
        endpoint: String(subscription.endpoint).slice(0, 2048),
        subscription: JSON.stringify(subscription),
        platform: detectPlatformLabel(),
        userAgent: String(navigator.userAgent || '').slice(0, 280),
        updatedAt: nowIso
    };

    if (isNewConsent) {
        payload.createdAt = nowIso;
        payload.lgpdConsentAt = nowIso;
    }

    await subRef.set(payload, { merge: true });

    const userPatch = {
        pushEnabled: true,
        fcmToken: firebase.firestore.FieldValue.delete()
    };
    if (isNewConsent) {
        userPatch.lgpdConsentAt = nowIso;
    }
    await db.collection('users').doc(uid).set(userPatch, { merge: true }).catch(() => {});
    return subId;
}

export async function removeDeviceSubscriptionFromFirestore(uid, endpoint) {
    if (!uid || !endpoint) return;
    const userRef = db.collection('users').doc(uid);
    const subId = await computeEndpointSubId(endpoint);
    await userRef.collection('pushSubscriptions').doc(subId).delete().catch(() => {});

    try {
        const userDoc = await userRef.get();
        if (userDoc.exists && userDoc.data().pushSubscription) {
            const legacy = JSON.parse(userDoc.data().pushSubscription);
            if (legacy && legacy.endpoint === endpoint) {
                await userRef.update({ pushSubscription: firebase.firestore.FieldValue.delete() });
            }
        }
    } catch {
        // Ignora falha na limpeza do campo legado
    }
}

export function updatePushButtonsUI(active) {
    state.devicePushActive = Boolean(active);

    const label = $('pushStatusLabel');
    if (label) {
        label.textContent = active
            ? 'Desativar Notificações neste Aparelho (Revogar)'
            : 'Ativar Notificações neste Aparelho (Consentir)';
    }

    const testBtn = $('btnTestPush');
    if (testBtn) {
        testBtn.style.display = active ? 'flex' : 'none';
    }

    const headerBtn = $('btnPushHeader');
    if (headerBtn) {
        headerBtn.classList.toggle('push-on', active);
        headerBtn.classList.toggle('push-off', !active);
        headerBtn.innerHTML = active ? '<i data-lucide="bell-ring"></i>' : '<i data-lucide="bell-off"></i>';
        headerBtn.title = active
            ? 'Alertas ativos neste aparelho (clique para gerenciar)'
            : 'Alertas desativados neste aparelho — toque para ativar!';
        if (window.lucide) lucide.createIcons({ root: headerBtn });
    }
}

async function isPushActiveOnThisDevice() {
    if (!state.userId) return false;
    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        return false;
    }
    if (Notification.permission !== 'granted') return false;

    try {
        const reg = await navigator.serviceWorker.getRegistration('/sw.js') || await navigator.serviceWorker.getRegistration();
        if (!reg) return false;
        const sub = await reg.pushManager.getSubscription();
        if (!sub || !sub.endpoint) return false;

        const subId = await computeEndpointSubId(sub.endpoint);
        if (!navigator.onLine) {
            const cachedSubDoc = await getDocSmart(getUserRef().collection('pushSubscriptions').doc(subId));
            return cachedSubDoc.exists || !isPushOptedOutLocally(state.userId);
        }
        const subDoc = await getUserRef().collection('pushSubscriptions').doc(subId).get();
        return Boolean(subDoc.exists);
    } catch {
        return false;
    }
}

export async function syncDevicePushSubscriptionSilently() {
    if (!state.userId) {
        updatePushButtonsUI(false);
        return;
    }
    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        updatePushButtonsUI(false);
        return;
    }
    if (!navigator.onLine || Notification.permission !== 'granted' || isPushOptedOutLocally(state.userId)) {
        const active = await isPushActiveOnThisDevice();
        updatePushButtonsUI(active);
        return;
    }

    try {
        const currentUid = state.userId;
        const swRegistration = await getActiveServiceWorkerRegistration();
        let subscription = await swRegistration.pushManager.getSubscription();

        if (!subscription) {
            subscription = await swRegistration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlB64ToUint8Array(VAPID_PUBLIC_KEY)
            });
        }

        if (state.userId === currentUid && subscription) {
            await saveDeviceSubscriptionToFirestore(currentUid, subscription, false);
            updatePushButtonsUI(true);
        }
    } catch (err) {
        console.warn('Falha ao sincronizar Push silenciosamente:', err.message);
        const active = await isPushActiveOnThisDevice();
        updatePushButtonsUI(active);
    }
}

async function syncPushStatusUI() {
    const active = await isPushActiveOnThisDevice();
    updatePushButtonsUI(active);
}

async function subscribeThisDeviceWithPermissionGranted() {
    const swRegistration = await getActiveServiceWorkerRegistration();
    let subscription = await swRegistration.pushManager.getSubscription();

    if (!subscription) {
        try {
            subscription = await swRegistration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlB64ToUint8Array(VAPID_PUBLIC_KEY)
            });
        } catch {
            const stale = await swRegistration.pushManager.getSubscription();
            if (stale) await stale.unsubscribe().catch(() => {});
            subscription = await swRegistration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlB64ToUint8Array(VAPID_PUBLIC_KEY)
            });
        }
    }

    setPushOptOutLocally(state.userId, false);
    await saveDeviceSubscriptionToFirestore(state.userId, subscription, true);
    updatePushButtonsUI(true);

    try {
        await swRegistration.showNotification('🔔 Alertas Ativados!', {
            body: 'Este aparelho agora receberá lembretes de contas a vencer e em atraso.',
            icon: '/icon-192.png',
            badge: '/icon-192.png',
            tag: 'financas-push-activated',
            vibrate: [150, 80, 150],
            data: { url: '/' }
        });
    } catch {
        // Ignora se o SO silenciar notificações com o app em primeiro plano
    }

    showToast('Notificações ativadas neste aparelho!', 'success');
    return true;
}

async function disableNotificationsOnThisDevice() {
    try {
        let endpoint = null;
        if ('serviceWorker' in navigator) {
            const reg = await navigator.serviceWorker.getRegistration('/sw.js') || await navigator.serviceWorker.getRegistration();
            const sub = reg ? await reg.pushManager.getSubscription() : null;
            if (sub) {
                endpoint = sub.endpoint;
                await sub.unsubscribe().catch(() => {});
            }
        }

        if (state.userId) {
            setPushOptOutLocally(state.userId, true);
            if (endpoint) {
                await removeDeviceSubscriptionFromFirestore(state.userId, endpoint);
            }
        }

        updatePushButtonsUI(false);
        showToast('Notificações desativadas neste aparelho.', 'info');
        return true;
    } catch (err) {
        console.warn('Erro ao desativar notificações Push:', err.message);
        showToast('Erro ao desativar notificações.', 'error');
        return false;
    }
}

export async function togglePushConsent() {
    if (!state.userId) return;

    if (!navigator.onLine) {
        showToast('Conecte-se à internet para ativar ou alterar os alertas de vencimento.', 'warning');
        return;
    }

    if (isIOSDevice() && !isStandalonePWA()) {
        showToast('No iPhone/iPad, toque em Compartilhar > "Adicionar à Tela de Início" e abra pelo atalho para ativar notificações.', 'warning');
        return;
    }

    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        showToast('Seu navegador atual não suporta notificações Push. Instale/abra pelo atalho no Chrome ou Safari.', 'warning');
        return;
    }

    if (!state.devicePushActive) {
        let permission = Notification.permission;
        if (permission === 'default') {
            permission = await Notification.requestPermission();
        }

        if (permission !== 'granted') {
            showToast('Permissão bloqueada no aparelho. Libere as notificações nas configurações do app/navegador.', 'warning');
            updatePushButtonsUI(false);
            return;
        }

        showLoading();
        try {
            await subscribeThisDeviceWithPermissionGranted();
        } catch (err) {
            console.warn('Erro ao ativar notificações Push:', err.message);
            showToast('Não foi possível concluir a ativação das notificações.', 'error');
        } finally {
            hideLoading();
        }
        return;
    }

    const confirmDisable = await showConfirm('Deseja desativar os alertas de vencimento neste aparelho? Seus outros dispositivos conectados continuarão recebendo normalmente.');
    if (!confirmDisable) return;

    showLoading();
    try {
        await disableNotificationsOnThisDevice();
    } finally {
        hideLoading();
    }
}

export async function sendLocalTestNotification() {
    if (!('serviceWorker' in navigator) || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') {
        showToast('Ative as notificações neste aparelho primeiro.', 'warning');
        return;
    }
    try {
        const reg = await getActiveServiceWorkerRegistration();
        await reg.showNotification('✅ Teste de Notificação', {
            body: 'Tudo certo! Seu aparelho está recebendo alertas do Controle Financeiro.',
            icon: '/icon-192.png',
            badge: '/icon-192.png',
            tag: `financas-test-${Date.now()}`,
            renotify: true,
            vibrate: [200, 100, 200],
            data: { url: '/' }
        });
        showToast('Notificação de teste enviada para o aparelho!', 'success');
    } catch (err) {
        console.warn('Erro no teste de notificação:', err.message);
        showToast('Não foi possível exibir a notificação de teste.', 'error');
    }
}

export async function openPrivacyModal() {
    const controls = $('privacyUserControls');
    if (controls) {
        controls.style.display = state.userId ? 'flex' : 'none';
    }
    if (state.userId) {
        await syncPushStatusUI();
    }
    showModal('privacyModal');
    if (window.lucide) lucide.createIcons({ root: $('privacyModal') });
}

export async function exportUserData() {
    if (!state.userId) return;
    showLoading();
    try {
        const [userDoc, profileDoc, billsSnap, incomeSnap, extrasSnap, pushSubsSnap] = await Promise.all([
            getDocSmart(getUserRef()),
            getDocSmart(getUserRef().collection('settings').doc('profile')),
            getQuerySmart(getBillsCollection()),
            getQuerySmart(getUserRef().collection('income')),
            getQuerySmart(getUserRef().collection('extras')),
            getQuerySmart(getUserRef().collection('pushSubscriptions'))
        ]);

        const exportPayload = {
            exportedAt: new Date().toISOString(),
            lgpdNotice: 'Portabilidade de dados pessoais (Lei 13.709/2018, Art. 18)',
            account: {
                email: auth.currentUser ? auth.currentUser.email : null,
                appTitle: profileDoc.exists ? (profileDoc.data().appTitle || null) : null,
                customCategories: state.customCategories.slice(),
                pushEnabled: pushSubsSnap.size > 0 || Boolean(userDoc.exists && userDoc.data().pushSubscription),
                registeredPushDevices: pushSubsSnap.docs.map((d) => ({
                    id: d.id,
                    platform: d.data().platform || null,
                    updatedAt: d.data().updatedAt || null
                })),
                lgpdConsentAt: userDoc.exists ? (userDoc.data().lgpdConsentAt || null) : null
            },
            income: incomeSnap.docs.map((d) => ({ month: d.id, ...d.data() })),
            extras: extrasSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
            bills: billsSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
        };

        const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `meus-dados-financas-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast('Dados exportados em JSON com sucesso!', 'success');
    } catch (err) {
        console.error('Erro ao exportar dados:', err);
        showToast('Erro ao exportar seus dados.', 'error');
    } finally {
        hideLoading();
    }
}

export async function importUserDataFromFile(file) {
    if (!state.userId || !file) return;
    if (file.size > 10 * 1024 * 1024) {
        showToast('Arquivo muito grande (limite de 10 MB).', 'warning');
        return;
    }

    let parsed;
    try {
        const rawText = await file.text();
        parsed = JSON.parse(rawText);
    } catch {
        showToast('Arquivo JSON inválido ou corrompido.', 'error');
        return;
    }

    if (!parsed || typeof parsed !== 'object') {
        showToast('Formato de backup não reconhecido.', 'error');
        return;
    }

    const rawIncome = Array.isArray(parsed.income) ? parsed.income : [];
    const rawExtras = Array.isArray(parsed.extras) ? parsed.extras : [];
    const rawBills = Array.isArray(parsed.bills) ? parsed.bills : [];
    const importedTitle = parsed.account && typeof parsed.account.appTitle === 'string'
        ? parsed.account.appTitle.trim().slice(0, 60)
        : '';
    const importedCats = parsed.account && Array.isArray(parsed.account.customCategories)
        ? parsed.account.customCategories
        : [];

    const userRef = getUserRef();
    const incomeRef = userRef.collection('income');
    const extrasRef = userRef.collection('extras');
    const billsRef = getBillsCollection();

    const ops = [];
    let validIncomeCount = 0;
    let validExtrasCount = 0;
    let validBillsCount = 0;
    const discoveredCategories = [...importedCats];

    rawIncome.forEach((item) => {
        if (!item || typeof item !== 'object') return;
        const month = String(item.month || item.id || '').trim();
        const val = Number(item.value);
        if (/^\d{4}-\d{2}$/.test(month) && isPositiveFinite(val)) {
            ops.push({ type: 'set', ref: incomeRef.doc(month), data: { value: val } });
            validIncomeCount++;
        }
    });

    rawExtras.forEach((item) => {
        if (!item || typeof item !== 'object') return;
        const val = Number(item.value);
        const date = String(item.date || '').trim();
        const month = /^\d{4}-\d{2}$/.test(item.month || '') ? item.month : (isValidDateString(date) ? getMonthKeyFromDate(date) : '');
        const name = String(item.name || 'Renda Extra').trim().slice(0, MAX_TEXT_LENGTH) || 'Renda Extra';
        if (isPositiveFinite(val) && isValidDateString(date) && /^\d{4}-\d{2}$/.test(month)) {
            const docId = sanitizeFirestoreDocId(item.id, extrasRef);
            ops.push({
                type: 'set',
                ref: extrasRef.doc(docId),
                data: { name, value: val, date, month }
            });
            validExtrasCount++;
        }
    });

    rawBills.forEach((item) => {
        if (!item || typeof item !== 'object') return;
        const name = String(item.name || '').trim().slice(0, MAX_TEXT_LENGTH);
        const val = Number(item.value);
        const date = String(item.date || '').trim();
        const month = /^\d{4}-\d{2}$/.test(item.month || '') ? item.month : (isValidDateString(date) ? getMonthKeyFromDate(date) : '');
        const category = String(item.category || 'Outros').trim().slice(0, 60) || 'Outros';
        const paid = Boolean(item.paid);
        const isFixed = Boolean(item.isFixed);
        const endDate = isValidDateString(item.endDate) ? item.endDate : null;
        const originalGroupId = item.originalGroupId ? String(item.originalGroupId).trim().slice(0, 128) : null;

        if (name && isPositiveFinite(val) && isValidDateString(date) && /^\d{4}-\d{2}$/.test(month)) {
            const docId = sanitizeFirestoreDocId(item.id, billsRef);
            discoveredCategories.push(category);
            ops.push({
                type: 'set',
                ref: billsRef.doc(docId),
                data: createBillPayload({
                    name,
                    value: val,
                    category,
                    paid,
                    isFixed,
                    originalGroupId,
                    month,
                    date,
                    endDate
                })
            });
            validBillsCount++;
        }
    });

    if (ops.length === 0 && !importedTitle && discoveredCategories.length === 0) {
        showToast('Nenhum lançamento válido encontrado neste arquivo JSON.', 'warning');
        return;
    }

    const confirmed = await showConfirm(
        `Restaurar backup com ${validBillsCount} despesa(s), ${validIncomeCount} renda(s) mensal(is) e ${validExtrasCount} renda(s) extra(s)? Os registros com mesmo ID serão atualizados.`
    );
    if (!confirmed) return;

    showLoading();
    try {
        if (ops.length > 0) {
            await commitBatchOperations(ops);
        }

        const mergedCats = mergeCustomCategoriesList([...state.customCategories, ...discoveredCategories]);
        state.customCategories = mergedCats;
        saveCustomCategoriesLocally(state.userId, mergedCats);
        syncCategorySelects();

        const profilePatch = {};
        if (importedTitle) {
            profilePatch.appTitle = importedTitle;
            $('titleText').textContent = importedTitle;
        }
        if (mergedCats.length > 0) {
            profilePatch.customCategories = mergedCats;
        }
        if (Object.keys(profilePatch).length > 0) {
            await runFirestoreWrite(() =>
                userRef.collection('settings').doc('profile').set(profilePatch, { merge: true })
            ).catch(() => {});
        }

        await hydrateLedgerAndWarmCache({
            force: true,
            onProfileDoc: applyProfileData,
            onFixedMap: () => renderUI(state.currentBills, state.lastIncome, state.currentExtras)
        });
        hideModal('privacyModal');
        showToast(
            `Backup restaurado (${validBillsCount} despesas, ${validIncomeCount} rendas, ${validExtrasCount} extras)!`,
            'success'
        );
    } catch (err) {
        console.error('Erro ao importar backup:', err);
        showToast('Erro ao restaurar dados do backup.', 'error');
    } finally {
        hideLoading();
    }
}

async function deleteCollectionInBatches(collectionRef) {
    const snap = await collectionRef.get();
    for (let i = 0; i < snap.docs.length; i += 400) {
        const batch = db.batch();
        snap.docs.slice(i, i + 400).forEach((doc) => batch.delete(doc.ref));
        await batch.commit();
    }
}

export async function deleteAllUserData() {
    if (!state.userId) return;
    if (!navigator.onLine) {
        showToast('Conecte-se à internet para eliminar permanentemente os dados na nuvem.', 'warning');
        return;
    }
    const firstConfirm = await showConfirm('Tem certeza que deseja apagar TODAS as suas rendas, despesas, configurações e assinaturas de notificações? Esta ação é irreversível.');
    if (!firstConfirm) return;
    const secondConfirm = await showConfirm('Confirmação final (LGPD Art. 18): deseja realmente eliminar todos os seus dados armazenados agora?');
    if (!secondConfirm) return;

    showLoading();
    try {
        await disableNotificationsOnThisDevice();
        await deleteCollectionInBatches(getBillsCollection());
        await deleteCollectionInBatches(getUserRef().collection('income'));
        await deleteCollectionInBatches(getUserRef().collection('extras'));
        await deleteCollectionInBatches(getUserRef().collection('settings'));
        await deleteCollectionInBatches(getUserRef().collection('pushSubscriptions'));
        await deleteCollectionInBatches(getUserRef().collection('pushDeliveryLog'));
        await getUserRef().delete();

        clearLedgerCacheLocally(state.userId);
        state.monthlyLedger.clear();
        state.ledgerHydratedForUid = null;
        syncAccumulatedDisplay();

        saveCustomCategoriesLocally(state.userId, []);
        state.customCategories = [];
        state.fixedInstallmentMeta.clear();
        syncCategorySelects();
        if ($('titleText')) $('titleText').textContent = 'SEU NOME';

        hideModal('privacyModal');
        showToast('Todos os seus dados financeiros foram eliminados.', 'success');
    } catch (err) {
        console.error('Erro ao apagar dados:', err);
        showToast('Erro ao apagar dados. Tente novamente.', 'error');
    } finally {
        hideLoading();
    }
}

export function bindPushServiceWorkerListener() {
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
            if (event.data && event.data.type === 'PUSH_SUBSCRIPTION_CHANGED' && state.userId) {
                syncDevicePushSubscriptionSilently();
            }
        });
    }
}
