/* ========================================
   Controle Financeiro - Application Logic
   ======================================== */

(function () {
    'use strict';

    // ---- Firebase Configuration ----
    const firebaseConfig = {
        apiKey: "AIzaSyBA8_KkccBytTyO60Yxy7R7NWCn3VumP50",
        authDomain: "financas-pro-26f5a.firebaseapp.com",
        projectId: "financas-pro-26f5a",
        storageBucket: "financas-pro-26f5a.appspot.com",
        messagingSenderId: "352868256693",
        appId: "1:352868256693:web:657b2f5413e7163c6c67fc"
    };

    if (!firebase.apps.length) {
        firebase.initializeApp(firebaseConfig);
    }
    
    const auth = firebase.auth();
    const db = firebase.firestore();

    // Cache local (IndexedDB) para carregamento instantâneo ao recarregar ou trocar de mês
    db.enablePersistence({ synchronizeTabs: true }).catch(() => {
        // Ignora se múltiplas abas sem suporte ou navegação privada
    });

    // ---- Application State ----
    const state = {
        userId: null,
        chart: null,
        unsubIncome: null,
        unsubBills: null,
        unsubExtras: null,
        lastIncome: 0,
        currentBills: [],
        currentExtras: [],
        accumulatedBalance: 0,
        accumulatedCache: new Map(),
        renderFrameId: null,
        showExpenseForm: false,
        fixedBillsSyncPromise: null,
        devicePushActive: false,
        currentMonth: getCurrentMonthKey()
    };

    function invalidateAccumulatedCache() {
        state.accumulatedCache.clear();
    }

    // ---- Category Configuration ----
    const CATEGORY_COLORS = {
        'Moradia': '#06b6d4',
        'Alimentação': '#10b981',
        'Transporte': '#f59e0b',
        'Lazer': '#a855f7',
        'Fatura': '#ef4444',
        'Boleto': '#3b82f6',
        'Empréstimos': '#ec4899',
        'Compras Online': '#6366f1',
        'Outros': '#64748b'
    };

    function getCategoryColor(category) {
        if (!category) return CATEGORY_COLORS['Outros'];
        if (CATEGORY_COLORS[category]) return CATEGORY_COLORS[category];
        
        const lower = category.trim().toLowerCase();
        const aliases = {
            'compras onlines': 'Compras Online',
            'compra online': 'Compras Online',
            'emprestimo': 'Empréstimos',
            'emprestimos': 'Empréstimos',
            'alimentacao': 'Alimentação',
            'outros': 'Outros'
        };
        if (aliases[lower]) return CATEGORY_COLORS[aliases[lower]];

        for (const key in CATEGORY_COLORS) {
            if (key.toLowerCase() === lower || key.toLowerCase() + 's' === lower) {
                return CATEGORY_COLORS[key];
            }
        }
        
        // Fallback: Gerar cor vibrante única determinística para qualquer nova categoria
        let hash = 0;
        for (let i = 0; i < lower.length; i++) {
            hash = lower.charCodeAt(i) + ((hash << 5) - hash);
        }
        return `hsl(${Math.abs(hash) % 360}, 75%, 60%)`;
    }

    // ---- DOM References (cached) ----
    const $ = (id) => document.getElementById(id);

    // ==========================================
    //  UTILITY FUNCTIONS
    // ==========================================

    function getCurrentMonthKey() {
        const now = new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }

    function isValidDateString(value) {
        return /^\d{4}-\d{2}-\d{2}$/.test(value || '');
    }

    function getMonthKeyFromDate(date) {
        return date.slice(0, 7);
    }

    function getDayFromDate(date) {
        return Number(date.slice(8, 10));
    }

    function parseMonthKey(monthKey) {
        const [year, month] = monthKey.split('-').map(Number);
        return { year, month };
    }

    function formatMonthKey(year, month) {
        return `${year}-${String(month).padStart(2, '0')}`;
    }

    function addMonthsToMonthKey(monthKey, amount) {
        let { year, month } = parseMonthKey(monthKey);
        month += amount;
        while (month > 12) { month -= 12; year++; }
        while (month < 1) { month += 12; year--; }
        return formatMonthKey(year, month);
    }

    function listMonthKeysBetween(startMonth, endMonth) {
        const months = [];
        let { year, month } = parseMonthKey(startMonth);
        const end = parseMonthKey(endMonth);
        while (year < end.year || (year === end.year && month <= end.month)) {
            months.push(formatMonthKey(year, month));
            month++;
            if (month > 12) { month = 1; year++; }
        }
        return months;
    }

    function buildDateForMonth(monthKey, day) {
        const { year, month } = parseMonthKey(monthKey);
        const maxDay = new Date(year, month, 0).getDate();
        return `${monthKey}-${String(Math.min(day, maxDay)).padStart(2, '0')}`;
    }

    function listInstallments(startDate, endDate, seedMonth) {
        seedMonth = seedMonth || getMonthKeyFromDate(startDate);
        const day = getDayFromDate(startDate);
        const lastMonth = getMonthKeyFromDate(endDate);
        return listMonthKeysBetween(seedMonth, lastMonth).map((monthKey) => ({
            month: monthKey,
            date: buildDateForMonth(monthKey, day)
        }));
    }

    function buildFixedBillDocId(originalGroupId, monthKey) {
        return `${originalGroupId}_${monthKey}`;
    }

    function createBillPayload({ name, value, category, paid = false, isFixed = false, originalGroupId = null, month, date, endDate = null }) {
        return { name, value, category, paid, isFixed, originalGroupId, month, date, endDate };
    }

    function normalizeBillDoc(doc) {
        const data = doc.data();
        const fallbackMonth = isValidDateString(data.date) ? getMonthKeyFromDate(data.date) : state.currentMonth;
        const month = data.month || fallbackMonth;
        return {
            id: doc.id,
            name: data.name || '',
            value: Number(data.value) || 0,
            category: data.category || 'Outros',
            paid: Boolean(data.paid),
            isFixed: Boolean(data.isFixed),
            originalGroupId: data.originalGroupId || null,
            month,
            date: isValidDateString(data.date) ? data.date : `${month}-01`,
            endDate: data.endDate || null
        };
    }

    function escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function isPositiveFinite(value) {
        return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1000000000;
    }

    const MAX_FIXED_MONTHS = 120;
    const MAX_TEXT_LENGTH = 120;

    function formatCurrency(value) {
        return 'R$ ' + value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function formatDate(dateStr) {
        if (!isValidDateString(dateStr)) return '';
        const [y, m, d] = dateStr.split('-');
        return `${d}/${m}/${y}`;
    }

    // ==========================================
    //  UI HELPERS
    // ==========================================

    function showToast(message, type = 'info') {
        const container = $('toast-container');
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;

        const icons = {
            success: '<i data-lucide="check-circle"></i>',
            error: '<i data-lucide="alert-circle"></i>',
            info: '<i data-lucide="info"></i>',
            warning: '<i data-lucide="alert-triangle"></i>'
        };

        toast.innerHTML = `${icons[type] || icons.info}<span>${escapeHtml(message)}</span>`;
        container.appendChild(toast);
        lucide.createIcons({ root: toast });

        requestAnimationFrame(() => {
            requestAnimationFrame(() => toast.classList.add('show'));
        });

        setTimeout(() => {
            toast.classList.remove('show');
            setTimeout(() => toast.remove(), 300);
        }, 3500);
    }

    function showLoading() {
        const overlay = $('loading-overlay');
        if(overlay) overlay.classList.add('active');
    }

    function hideLoading() {
        const overlay = $('loading-overlay');
        if(overlay) overlay.classList.remove('active');
    }

    function showConfirm(message) {
        return new Promise((resolve) => {
            $('confirmMessage').textContent = message;
            const modal = $('confirmModal');
            modal.classList.add('active');

            const cleanup = () => modal.classList.remove('active');

            $('confirmYes').onclick = () => { cleanup(); resolve(true); };
            $('confirmNo').onclick = () => { cleanup(); resolve(false); };
        });
    }

    function askFixedScopeChoice({ title, message, options }) {
        return new Promise((resolve) => {
            const modal = $('fixedScopeModal');
            const titleEl = $('fixedScopeTitle');
            const msgEl = $('fixedScopeMessage');
            const optionsEl = $('fixedScopeOptions');
            const cancelBtn = $('fixedScopeCancel');

            if (!modal || !optionsEl || !cancelBtn) {
                resolve(null);
                return;
            }

            if (titleEl) {
                titleEl.innerHTML = `<i data-lucide="repeat"></i> ${escapeHtml(title || 'Conta Fixa')}`;
            }
            if (msgEl) {
                msgEl.textContent = message || 'Como deseja aplicar esta ação?';
            }

            optionsEl.innerHTML = '';
            let settled = false;

            const finish = (choice) => {
                if (settled) return;
                settled = true;
                modal.classList.remove('active');
                resolve(choice);
            };

            options.forEach((opt) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `btn-scope-option scope-${opt.variant || 'secondary'}`;
                btn.innerHTML = `<i data-lucide="${escapeHtml(opt.icon || 'check')}"></i><span>${escapeHtml(opt.label)}</span>`;
                btn.onclick = () => finish(opt.value);
                optionsEl.appendChild(btn);
            });

            cancelBtn.onclick = () => finish(null);
            modal.onclick = (e) => {
                if (e.target === modal) finish(null);
            };

            modal.classList.add('active');
            lucide.createIcons({ root: modal });
        });
    }

    function showModal(id) {
        $(id).classList.add('active');
    }

    function hideModal(id) {
        $(id).classList.remove('active');
    }

    // ==========================================
    //  FIREBASE HELPERS
    // ==========================================

    function getUserRef() {
        return db.collection('users').doc(state.userId);
    }

    function getBillsCollection() {
        return getUserRef().collection('bills');
    }

    async function commitBatchOperations(operations) {
        if (!operations.length) return;
        for (let i = 0; i < operations.length; i += 400) {
            const batch = db.batch();
            operations.slice(i, i + 400).forEach((op) => {
                if (op.type === 'delete') {
                    batch.delete(op.ref);
                } else if (op.type === 'update') {
                    batch.update(op.ref, op.data);
                } else {
                    batch.set(op.ref, op.data, op.options || {});
                }
            });
            await batch.commit();
        }
    }

    function refreshAccumulatedBalance() {
        invalidateAccumulatedCache();
        loadAccumulatedForMonth(state.currentMonth);
    }

    async function calculateAccumulatedBalance() {
        if (!state.userId) return 0;
        try {
            const [billsSnap, extrasSnap, incomeSnap] = await Promise.all([
                getBillsCollection().where('month', '<', state.currentMonth).get(),
                getUserRef().collection('extras').where('month', '<', state.currentMonth).get(),
                getUserRef().collection('income').where(firebase.firestore.FieldPath.documentId(), '<', state.currentMonth).get()
            ]);

            const billsSum = billsSnap.docs.reduce((sum, doc) => sum + (Number(doc.data().value) || 0), 0);
            const extrasSum = extrasSnap.docs.reduce((sum, doc) => sum + (Number(doc.data().value) || 0), 0);
            const incomeSum = incomeSnap.docs.reduce((sum, doc) => sum + (Number(doc.data().value) || 0), 0);

            return incomeSum + extrasSum - billsSum;
        } catch (err) {
            console.error('Erro ao calcular saldo acumulado:', err);
            return 0;
        }
    }

    // ==========================================
    //  NOTIFICATIONS (MULTI-DEVICE & MOBILE PWA)
    // ==========================================

    const VAPID_PUBLIC_KEY = 'BJ1sWtHHRQdhp7CxYcy6C-k8Kbzsz6rhXMJyUF_E20cA3qD-Rb51xAwNPdIJ0T_Fad3_eDgpriRhAZsA7vWPplg';
    const PUSH_OPTOUT_PREFIX = 'financas_push_optout_';

    function urlB64ToUint8Array(base64String) {
        const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
        const base64 = (base64String + padding)
            .replace(/-/g, '+')
            .replace(/_/g, '/');
        const rawData = window.atob(base64);
        const outputArray = new Uint8Array(rawData.length);
        for (let i = 0; i < rawData.length; ++i) {
            outputArray[i] = rawData.charCodeAt(i);
        }
        return outputArray;
    }

    function isIOSDevice() {
        const ua = navigator.userAgent || '';
        return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    }

    function isStandalonePWA() {
        return Boolean(
            (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
            window.navigator.standalone === true
        );
    }

    function detectPlatformLabel() {
        const ua = navigator.userAgent || '';
        const mode = isStandalonePWA() ? 'PWA' : 'Browser';
        if (isIOSDevice()) return `iOS ${mode}`;
        if (/Android/i.test(ua)) return `Android ${mode}`;
        if (/Mobile/i.test(ua)) return `Mobile ${mode}`;
        return `Desktop ${mode}`;
    }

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

    async function computeEndpointSubId(endpoint) {
        const text = String(endpoint || '');
        if (window.crypto && window.crypto.subtle && window.TextEncoder) {
            const bytes = new TextEncoder().encode(text);
            const digest = await window.crypto.subtle.digest('SHA-256', bytes);
            return Array.from(new Uint8Array(digest))
                .map((b) => b.toString(16).padStart(2, '0'))
                .join('')
                .slice(0, 40);
        }
        let h1 = 0xdeadbeef ^ text.length;
        let h2 = 0x41c6ce57 ^ text.length;
        for (let i = 0; i < text.length; i++) {
            const ch = text.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return `sub_${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
    }

    async function getActiveServiceWorkerRegistration() {
        const reg = await navigator.serviceWorker.register('/sw.js');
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

        // Atualiza metadados de consentimento no documento raiz sem bloquear a ativação caso haja campos antigos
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

    async function removeDeviceSubscriptionFromFirestore(uid, endpoint) {
        if (!uid || !endpoint) return;
        const userRef = db.collection('users').doc(uid);
        const subId = await computeEndpointSubId(endpoint);
        await userRef.collection('pushSubscriptions').doc(subId).delete().catch(() => {});

        // Se o campo legado pushSubscription pertencer a este mesmo aparelho, limpa também sem afetar outros aparelhos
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

    function updatePushButtonsUI(active) {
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
            lucide.createIcons({ root: headerBtn });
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
            const subDoc = await getUserRef().collection('pushSubscriptions').doc(subId).get();
            return Boolean(subDoc.exists);
        } catch {
            return false;
        }
    }

    async function syncDevicePushSubscriptionSilently() {
        if (!state.userId) {
            updatePushButtonsUI(false);
            return;
        }
        if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
            updatePushButtonsUI(false);
            return;
        }
        if (Notification.permission !== 'granted' || isPushOptedOutLocally(state.userId)) {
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
            } catch (subErr) {
                // Caso exista uma inscrição antiga corrompida ou com chave diferente, refaz do zero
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

        // Exibe uma notificação imediata no aparelho para confirmar que o PWA está autorizado pelo sistema
        try {
            await swRegistration.showNotification('🔔 Alertas Ativados!', {
                body: 'Este aparelho agora receberá lembretes de contas a vencer.',
                icon: '/logo.png',
                badge: '/logo.png',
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

    async function togglePushConsent() {
        if (!state.userId) return;

        if (isIOSDevice() && !isStandalonePWA()) {
            showToast('No iPhone/iPad, toque em Compartilhar > "Adicionar à Tela de Início" e abra pelo atalho para ativar notificações.', 'warning');
            return;
        }

        if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
            showToast('Seu navegador atual não suporta notificações Push. Instale/abra pelo atalho no Chrome ou Safari.', 'warning');
            return;
        }

        // Se está desativado neste aparelho, solicita permissão IMEDIATAMENTE no clique do usuário
        // (sem await de rede antes, preservando o user-gesture exigido pelo iOS e Android)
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

        // Se já está ativo neste aparelho, confirma antes de revogar
        const confirmDisable = await showConfirm('Deseja desativar os alertas de vencimento neste aparelho? Seus outros dispositivos conectados continuarão recebendo normalmente.');
        if (!confirmDisable) return;

        showLoading();
        try {
            await disableNotificationsOnThisDevice();
        } finally {
            hideLoading();
        }
    }

    async function sendLocalTestNotification() {
        if (!('serviceWorker' in navigator) || !('Notification' in window)) return;
        if (Notification.permission !== 'granted') {
            showToast('Ative as notificações neste aparelho primeiro.', 'warning');
            return;
        }
        try {
            const reg = await getActiveServiceWorkerRegistration();
            await reg.showNotification('✅ Teste de Notificação', {
                body: 'Tudo certo! Seu aparelho está recebendo alertas do Controle Financeiro.',
                icon: '/logo.png',
                badge: '/logo.png',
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

    async function openPrivacyModal() {
        const controls = $('privacyUserControls');
        if (controls) {
            controls.style.display = state.userId ? 'flex' : 'none';
        }
        if (state.userId) {
            await syncPushStatusUI();
        }
        showModal('privacyModal');
        lucide.createIcons({ root: $('privacyModal') });
    }

    async function exportUserData() {
        if (!state.userId) return;
        showLoading();
        try {
            const [userDoc, profileDoc, billsSnap, incomeSnap, extrasSnap, pushSubsSnap] = await Promise.all([
                getUserRef().get(),
                getUserRef().collection('settings').doc('profile').get(),
                getBillsCollection().get(),
                getUserRef().collection('income').get(),
                getUserRef().collection('extras').get(),
                getUserRef().collection('pushSubscriptions').get()
            ]);

            const exportPayload = {
                exportedAt: new Date().toISOString(),
                lgpdNotice: 'Portabilidade de dados pessoais (Lei 13.709/2018, Art. 18)',
                account: {
                    email: auth.currentUser ? auth.currentUser.email : null,
                    appTitle: profileDoc.exists ? (profileDoc.data().appTitle || null) : null,
                    pushEnabled: pushSubsSnap.size > 0 || Boolean(userDoc.exists && userDoc.data().pushSubscription),
                    registeredPushDevices: pushSubsSnap.docs.map(d => ({
                        id: d.id,
                        platform: d.data().platform || null,
                        updatedAt: d.data().updatedAt || null
                    })),
                    lgpdConsentAt: userDoc.exists ? (userDoc.data().lgpdConsentAt || null) : null
                },
                income: incomeSnap.docs.map(d => ({ month: d.id, ...d.data() })),
                extras: extrasSnap.docs.map(d => ({ id: d.id, ...d.data() })),
                bills: billsSnap.docs.map(d => ({ id: d.id, ...d.data() }))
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

    async function deleteCollectionInBatches(collectionRef) {
        const snap = await collectionRef.get();
        for (let i = 0; i < snap.docs.length; i += 400) {
            const batch = db.batch();
            snap.docs.slice(i, i + 400).forEach((doc) => batch.delete(doc.ref));
            await batch.commit();
        }
    }

    async function deleteAllUserData() {
        if (!state.userId) return;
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
            hideModal('privacyModal');
            showToast('Todos os seus dados financeiros foram eliminados.', 'success');
        } catch (err) {
            console.error('Erro ao apagar dados:', err);
            showToast('Erro ao apagar dados. Tente novamente.', 'error');
        } finally {
            hideLoading();
        }
    }

    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
            if (event.data && event.data.type === 'PUSH_SUBSCRIPTION_CHANGED' && state.userId) {
                syncDevicePushSubscriptionSilently();
            }
        });
    }

    // ==========================================
    //  FRAME SCREEN LOADING (SPLASH ANIMATION)
    // ==========================================

    const FRAME_TOTAL = 150;
    const FRAME_FPS = 28; // 150 frames @ 28 FPS ≈ 5,3s suaves e sem aceleração
    const preloadedFrames = [];
    let preloadedFramesCount = 0;
    let framesPreloadStarted = false;

    let animacaoLoadingConcluida = false;
    let callbackAoConcluirAnimacao = null;
    let loadingRunId = 0;
    let hideLoadingTimer = null;
    let isLoginTransitionPending = false;

    function preloadLoadingFrames() {
        if (framesPreloadStarted) return;
        framesPreloadStarted = true;
        for (let i = 1; i <= FRAME_TOTAL; i++) {
            const img = new Image();
            img.src = `frames/frame_${String(i).padStart(3, '0')}.jpg`;
            img.onload = () => { preloadedFramesCount++; };
            img.onerror = () => { preloadedFramesCount++; };
            preloadedFrames.push(img);
        }
    }

    function esconderLoadingScreen() {
        const loadingSection = $('view-loading');
        if (!loadingSection) return;
        if (hideLoadingTimer) {
            clearTimeout(hideLoadingTimer);
            hideLoadingTimer = null;
        }
        loadingSection.style.opacity = '0';
        loadingSection.style.visibility = 'hidden';
        loadingSection.style.pointerEvents = 'none';
        hideLoadingTimer = setTimeout(() => {
            loadingSection.classList.add('view-loading-hidden');
            loadingSection.style.setProperty('display', 'none', 'important');
        }, 500);
    }

    function iniciarAnimacaoLoading() {
        const loadingSection = $('view-loading');
        const animImg = $('loading-animation');

        if (!loadingSection || !animImg) {
            animacaoLoadingConcluida = true;
            if (callbackAoConcluirAnimacao) {
                const cb = callbackAoConcluirAnimacao;
                callbackAoConcluirAnimacao = null;
                cb();
            }
            return;
        }

        if (hideLoadingTimer) {
            clearTimeout(hideLoadingTimer);
            hideLoadingTimer = null;
        }

        loadingRunId++;
        const thisRun = loadingRunId;
        animacaoLoadingConcluida = false;

        // Garante visibilidade da tela de carregamento (tanto no boot quanto pós-login)
        loadingSection.classList.remove('view-loading-hidden');
        loadingSection.style.removeProperty('display');
        loadingSection.style.display = 'flex';
        loadingSection.style.visibility = 'visible';
        loadingSection.style.pointerEvents = 'auto';
        loadingSection.style.opacity = '1';

        preloadLoadingFrames();

        const interval = 1000 / FRAME_FPS;
        let currentFrame = 1;
        let lastTime = 0;
        let finalizado = false;

        const concluir = () => {
            if (finalizado || thisRun !== loadingRunId) return;
            finalizado = true;
            animacaoLoadingConcluida = true;
            if (callbackAoConcluirAnimacao) {
                const cb = callbackAoConcluirAnimacao;
                callbackAoConcluirAnimacao = null;
                cb();
            }
        };

        const animate = (timestamp) => {
            if (finalizado || thisRun !== loadingRunId) return;
            if (!lastTime) lastTime = timestamp;
            const delta = timestamp - lastTime;

            if (delta >= interval) {
                lastTime = timestamp - (delta % interval);
                currentFrame++;

                if (currentFrame > FRAME_TOTAL) {
                    if (preloadedFrames[FRAME_TOTAL - 1]) {
                        animImg.src = preloadedFrames[FRAME_TOTAL - 1].src;
                    }
                    // Segura por 400ms no frame final antes do fade-out
                    setTimeout(concluir, 400);
                    return;
                }

                if (preloadedFrames[currentFrame - 1]) {
                    animImg.src = preloadedFrames[currentFrame - 1].src;
                }
            }
            requestAnimationFrame(animate);
        };

        const checkAndStart = () => {
            if (finalizado || thisRun !== loadingRunId) return;
            if (preloadedFramesCount >= 5 || (preloadedFrames[0] && preloadedFrames[0].complete)) {
                if (preloadedFrames[0]) {
                    animImg.src = preloadedFrames[0].src;
                }
                requestAnimationFrame(animate);
            } else {
                setTimeout(checkAndStart, 40);
            }
        };
        checkAndStart();

        // Fallback de segurança contra travamento de rede
        setTimeout(concluir, 10000);
    }

    function executarAposLoading(fn) {
        if (animacaoLoadingConcluida) {
            fn();
        } else {
            callbackAoConcluirAnimacao = fn;
        }
    }

    // Inicia imediatamente ao abrir o link/sistema
    iniciarAnimacaoLoading();

    // ==========================================
    //  AUTH
    // ==========================================

    function clearSensitiveUI() {
        state.lastIncome = 0;
        state.currentBills = [];
        state.currentExtras = [];
        state.accumulatedBalance = 0;
        invalidateAccumulatedCache();

        if ($('list')) $('list').innerHTML = '';
        if ($('extrasList')) $('extrasList').innerHTML = '';
        if ($('chartLegend')) $('chartLegend').innerHTML = '';
        if (state.chart) {
            state.chart.destroy();
            state.chart = null;
        }
        if ($('balance')) $('balance').textContent = 'R$ 0,00';
        if ($('incomeDisplay')) $('incomeDisplay').textContent = 'R$ 0,00';
        if ($('expenseDisplay')) $('expenseDisplay').textContent = 'R$ 0,00';
        if ($('accumulatedDisplay')) $('accumulatedDisplay').textContent = 'R$ 0,00';
        if ($('titleText')) $('titleText').textContent = 'SEU NOME';
        if ($('loginPass')) $('loginPass').value = '';
    }

    function showLoginScreen() {
        stopRealtime();
        clearSensitiveUI();
        executarAposLoading(() => {
            $('app').style.display = 'none';
            $('login-screen').style.display = 'flex';
            esconderLoadingScreen();
        });
    }

    function showAppScreen() {
        // Prepara e carrega dados do dashboard em paralelo enquanto a animação de frames roda
        $('login-screen').style.display = 'none';
        $('app').style.display = 'block';
        loadTitle();
        startRealtime();
        syncDevicePushSubscriptionSilently();

        executarAposLoading(() => {
            esconderLoadingScreen();
        });
    }

    async function handleLogin() {
        const email = $('loginEmail').value.trim();
        const pass = $('loginPass').value;

        if (!email || !pass) {
            showToast('Preencha e-mail e senha.', 'warning');
            return;
        }

        showLoading();
        isLoginTransitionPending = true;
        try {
            await auth.signInWithEmailAndPassword(email, pass);
            $('loginPass').value = '';
            showToast('Login realizado com sucesso!', 'success');
        } catch (err) {
            isLoginTransitionPending = false;
            // Mensagem unificada para evitar enumeração de contas cadastradas
            const messages = {
                'auth/user-not-found': 'E-mail ou senha incorretos.',
                'auth/wrong-password': 'E-mail ou senha incorretos.',
                'auth/invalid-credential': 'E-mail ou senha incorretos.',
                'auth/invalid-email': 'E-mail inválido.',
                'auth/too-many-requests': 'Muitas tentativas. Tente novamente mais tarde.'
            };
            showToast(messages[err.code] || 'Erro ao fazer login.', 'error');
        } finally {
            hideLoading();
        }
    }

    async function handleForgotPassword() {
        const email = $('loginEmail').value.trim();
        if (!email) {
            showToast('Digite seu e-mail no campo acima para recuperar a senha.', 'warning');
            $('loginEmail').focus();
            return;
        }

        showLoading();
        try {
            await auth.sendPasswordResetEmail(email);
            showToast('Se o e-mail estiver cadastrado, enviamos um link de redefinição.', 'success');
        } catch (err) {
            if (err.code === 'auth/invalid-email') {
                showToast('Informe um e-mail válido.', 'warning');
            } else if (err.code === 'auth/too-many-requests') {
                showToast('Muitas tentativas. Tente novamente mais tarde.', 'error');
            } else {
                // Mensagem neutra para não revelar se o e-mail existe (anti-enumeração)
                showToast('Se o e-mail estiver cadastrado, enviamos um link de redefinição.', 'success');
            }
        } finally {
            hideLoading();
        }
    }

    async function logout() {
        const previousUid = state.userId;
        try {
            if (previousUid && 'serviceWorker' in navigator) {
                const reg = await navigator.serviceWorker.getRegistration('/sw.js') || await navigator.serviceWorker.getRegistration();
                const sub = reg ? await reg.pushManager.getSubscription() : null;
                if (sub && sub.endpoint) {
                    // Desvincula este aparelho da conta ao sair, garantindo que outro usuário no mesmo aparelho nunca receba alertas alheios
                    await removeDeviceSubscriptionFromFirestore(previousUid, sub.endpoint);
                }
            }
        } catch {
            // Prossegue com logout mesmo offline
        }
        await auth.signOut();
        showToast('Você saiu da conta.', 'info');
    }

    auth.onAuthStateChanged((user) => {
        stopRealtime();
        state.fixedBillsSyncPromise = null;

        if (user) {
            state.userId = user.uid;
            if (isLoginTransitionPending) {
                isLoginTransitionPending = false;
                iniciarAnimacaoLoading();
            }
            showAppScreen();
        } else {
            state.userId = null;
            isLoginTransitionPending = false;
            showLoginScreen();
        }
    });

    // ==========================================
    //  REALTIME LISTENERS
    // ==========================================

    function stopRealtime() {
        if (state.renderFrameId) {
            cancelAnimationFrame(state.renderFrameId);
            state.renderFrameId = null;
        }
        if (state.unsubIncome) { state.unsubIncome(); state.unsubIncome = null; }
        if (state.unsubBills) { state.unsubBills(); state.unsubBills = null; }
        if (state.unsubExtras) { state.unsubExtras(); state.unsubExtras = null; }
    }

    async function loadAccumulatedForMonth(requestedMonth) {
        if (state.accumulatedCache.has(requestedMonth)) {
            state.accumulatedBalance = state.accumulatedCache.get(requestedMonth);
            if ($('accumulatedDisplay')) {
                $('accumulatedDisplay').textContent = formatCurrency(state.accumulatedBalance);
            }
            return;
        }

        if ($('accumulatedDisplay')) {
            $('accumulatedDisplay').textContent = '...';
        }

        const value = await calculateAccumulatedBalance();
        if (state.currentMonth !== requestedMonth) return;
        state.accumulatedCache.set(requestedMonth, value);
        state.accumulatedBalance = value;
        if ($('accumulatedDisplay')) {
            $('accumulatedDisplay').textContent = formatCurrency(value);
        }
    }

    async function startRealtime() {
        if (!state.userId) return;

        stopRealtime();
        state.lastIncome = 0;
        state.currentBills = [];
        state.currentExtras = [];

        const requestedMonth = state.currentMonth;

        // Materialização de contas fixas legadas em segundo plano (sem travar a tela inicial)
        ensureFixedBillsMaterialized().catch(() => {});

        // Carrega saldo acumulado em paralelo usando cache por mês
        loadAccumulatedForMonth(requestedMonth);

        const scheduleRender = () => {
            if (state.currentMonth !== requestedMonth) return;
            if (state.renderFrameId) return;
            state.renderFrameId = requestAnimationFrame(() => {
                state.renderFrameId = null;
                if (state.currentMonth !== requestedMonth) return;
                renderUI(state.currentBills, state.lastIncome, state.currentExtras);
            });
        };

        state.unsubIncome = getUserRef().collection('income').doc(requestedMonth)
            .onSnapshot((doc) => {
                if (state.currentMonth !== requestedMonth) return;
                state.lastIncome = doc.exists ? (Number(doc.data().value) || 0) : 0;
                scheduleRender();
            }, (err) => console.error('Erro listener income:', err));

        state.unsubExtras = getUserRef().collection('extras')
            .where('month', '==', requestedMonth)
            .onSnapshot((snapshot) => {
                if (state.currentMonth !== requestedMonth) return;
                state.currentExtras = snapshot.docs.map(doc => ({
                    id: doc.id,
                    name: doc.data().name || 'Renda Extra',
                    value: Number(doc.data().value) || 0,
                    date: doc.data().date,
                    month: doc.data().month
                }));
                scheduleRender();
            }, (err) => console.error('Erro listener extras:', err));

        state.unsubBills = getBillsCollection()
            .where('month', '==', requestedMonth)
            .onSnapshot((snapshot) => {
                if (state.currentMonth !== requestedMonth) return;
                state.currentBills = snapshot.docs.map(normalizeBillDoc);
                scheduleRender();
            }, (err) => console.error('Erro listener bills:', err));
    }

    // ==========================================
    //  FIXED BILLS MATERIALIZATION
    // ==========================================

    async function materializeLegacyFixedBills() {
        const billsRef = getBillsCollection();
        const snap = await billsRef.where('isFixed', '==', true).get();
        const legacyDocs = snap.docs.filter((doc) => !doc.data().originalGroupId);

        if (!legacyDocs.length) return;

        const operations = [];

        legacyDocs.forEach((doc) => {
            const data = doc.data();
            const fallbackStartDate = isValidDateString(data.date) ? data.date : `${state.currentMonth}-01`;
            const seedMonth = data.month || getMonthKeyFromDate(fallbackStartDate);
            const normalizedStartDate = buildDateForMonth(seedMonth, getDayFromDate(fallbackStartDate) || 1);
            const endDate = isValidDateString(data.endDate) ? data.endDate : normalizedStartDate;

            const basePayload = createBillPayload({
                name: data.name || '',
                value: Number(data.value) || 0,
                category: data.category || 'Outros',
                paid: Boolean(data.paid),
                isFixed: true,
                originalGroupId: doc.id,
                month: seedMonth,
                date: normalizedStartDate,
                endDate
            });

            operations.push({ type: 'set', ref: doc.ref, data: basePayload, options: { merge: true } });

            if (endDate < normalizedStartDate) return;

            listInstallments(normalizedStartDate, endDate, seedMonth).forEach((installment) => {
                if (installment.month === seedMonth) return;
                operations.push({
                    type: 'set',
                    ref: billsRef.doc(buildFixedBillDocId(doc.id, installment.month)),
                    data: createBillPayload({ ...basePayload, paid: false, month: installment.month, date: installment.date })
                });
            });
        });

        for (let i = 0; i < operations.length; i += 400) {
            const batch = db.batch();
            operations.slice(i, i + 400).forEach((op) => {
                batch.set(op.ref, op.data, op.options || {});
            });
            await batch.commit();
        }
    }

    function ensureFixedBillsMaterialized() {
        if (!state.fixedBillsSyncPromise) {
            state.fixedBillsSyncPromise = materializeLegacyFixedBills().catch((err) => {
                state.fixedBillsSyncPromise = null;
                console.error('Erro ao materializar contas fixas:', err);
                throw err;
            });
        }
        return state.fixedBillsSyncPromise;
    }

    // ==========================================
    //  RENDER UI
    // ==========================================

    function renderUI(bills, income, extras = []) {
        const list = $('list');
        const fragment = document.createDocumentFragment();
        let spent = 0;
        const categories = {};

        const sorted = bills.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));

        sorted.forEach((bill, index) => {
            spent += bill.value;
            categories[bill.category] = (categories[bill.category] || 0) + bill.value;

            const card = document.createElement('div');
            card.className = `card${bill.paid ? ' paga' : ''}`;
            card.style.animationDelay = `${index * 0.04}s`;

            const catColor = getCategoryColor(bill.category);

            card.innerHTML = `
                <div class="card-header">
                    <span class="card-name">${escapeHtml(bill.name)}</span>
                    <span class="card-category">
                        <span class="category-dot" style="background:${catColor}"></span>
                        ${escapeHtml(bill.category)}
                    </span>
                </div>
                <div class="card-value">${formatCurrency(bill.value)}</div>
                <div class="card-date">${formatDate(bill.date)}${bill.isFixed ? ' · Fixa' : ''}</div>
                <div class="card-actions">
                    <button class="btn-act ${bill.paid ? 'btn-reopen' : 'btn-pay'}" data-action="toggle" data-id="${escapeHtml(bill.id)}" data-paid="${bill.paid}">
                        ${bill.paid ? 'Reabrir' : 'Pagar'}
                    </button>
                    <button class="btn-act btn-edit" data-action="edit" data-id="${escapeHtml(bill.id)}" data-name="${escapeHtml(bill.name)}" data-value="${bill.value}" data-date="${escapeHtml(bill.date)}" data-category="${escapeHtml(bill.category)}" data-isfixed="${bill.isFixed}" data-enddate="${escapeHtml(bill.endDate || '')}" data-original="${escapeHtml(bill.originalGroupId || '')}">
                        <i data-lucide="edit-3"></i>
                    </button>
                    <button class="btn-act btn-delete" data-action="remove" data-id="${escapeHtml(bill.id)}">
                        <i data-lucide="trash-2"></i>
                    </button>
                </div>
            `;

            fragment.appendChild(card);
        });

        list.innerHTML = '';
        list.appendChild(fragment);

        // Bind events via delegation
        list.querySelectorAll('[data-action="toggle"]').forEach((btn) => {
            btn.onclick = () => toggleBill(btn.dataset.id, btn.dataset.paid === 'true');
        });
        list.querySelectorAll('[data-action="edit"]').forEach((btn) => {
            btn.onclick = () => openEditModal(btn.dataset.id, btn.dataset.name, Number(btn.dataset.value), btn.dataset.date, btn.dataset.category, btn.dataset.isfixed === 'true', btn.dataset.enddate, btn.dataset.original);
        });
        list.querySelectorAll('[data-action="remove"]').forEach((btn) => {
            btn.onclick = () => removeBill(btn.dataset.id);
        });

        // Extra Income Calculation
        const totalExtras = extras.reduce((sum, e) => sum + e.value, 0);
        const totalEarnings = income + totalExtras;
        const accumulated = state.accumulatedBalance;
        const balance = totalEarnings - spent;

        // Balance
        const balanceEl = $('balance');
        balanceEl.textContent = formatCurrency(balance);
        balanceEl.classList.toggle('negative', balance < 0);

        // Summary
        $('incomeDisplay').textContent = formatCurrency(totalEarnings);
        $('incomeDisplay').parentElement.title = `Renda Regular: ${formatCurrency(income)} | Extra: ${formatCurrency(totalExtras)}`;
        $('expenseDisplay').textContent = formatCurrency(spent);
        $('accumulatedDisplay').textContent = state.accumulatedCache.has(state.currentMonth)
            ? formatCurrency(accumulated)
            : '...';

        // Regular Income Form/Display State
        if (income > 0) {
            $('incomeDisplayContainer').style.display = 'flex';
            $('incomeFormContainer').style.display = 'none';
            $('btnEditIncome').querySelector('span').textContent = `Renda Regular: ${formatCurrency(income)}`;
            $('incomeInput').value = income;
        } else {
            $('incomeDisplayContainer').style.display = 'none';
            $('incomeFormContainer').style.display = 'flex';
            $('incomeInput').value = '';
        }

        // Extras List
        const extrasList = $('extrasList');
        extrasList.innerHTML = '';
        if (extras.length > 0) {
            extras.forEach((extra) => {
                const div = document.createElement('div');
                div.className = 'extra-item';
                div.innerHTML = `
                    <div class="extra-info">
                        <span class="extra-name">${escapeHtml(extra.name)}</span>
                        <span class="extra-value">+ ${formatCurrency(extra.value)}</span>
                    </div>
                    <div class="extra-actions">
                        <button class="btn-edit-extra" data-id="${escapeHtml(extra.id)}" data-name="${escapeHtml(extra.name)}" data-value="${extra.value}" data-date="${escapeHtml(extra.date || '')}" title="Editar Entrada">
                            <i data-lucide="edit-3"></i>
                        </button>
                        <button class="btn-delete-extra" data-id="${escapeHtml(extra.id)}" title="Excluir Entrada">
                            <i data-lucide="trash-2"></i>
                        </button>
                    </div>
                `;
                extrasList.appendChild(div);
            });

            extrasList.querySelectorAll('.btn-edit-extra').forEach((btn) => {
                btn.onclick = () => openExtraModal({
                    id: btn.dataset.id,
                    name: btn.dataset.name,
                    value: Number(btn.dataset.value),
                    date: btn.dataset.date
                });
            });
            extrasList.querySelectorAll('.btn-delete-extra').forEach((btn) => {
                btn.onclick = () => removeExtra(btn.dataset.id);
            });
        }

        // Bill count
        $('billCount').textContent = `${sorted.length} ${sorted.length === 1 ? 'item' : 'itens'}`;

        // Empty state
        $('emptyState').style.display = sorted.length === 0 ? 'block' : 'none';

        // Chart
        updateChart(categories);
        lucide.createIcons({ root: list });
        lucide.createIcons({ root: extrasList });
    }

    // ==========================================
    //  CHART
    // ==========================================

    function updateChart(data) {
        const ctx = $('chart').getContext('2d');
        const labels = Object.keys(data);
        const values = Object.values(data);
        const colors = labels.map((l) => getCategoryColor(l));

        // Update legend
        const legendEl = $('chartLegend');
        if (labels.length === 0) {
            legendEl.innerHTML = '';
            if (state.chart) { state.chart.destroy(); state.chart = null; }
            return;
        }

        legendEl.innerHTML = labels.map((label, i) =>
            `<span class="legend-item"><span class="legend-dot" style="background:${colors[i]}"></span>${escapeHtml(label)} (${formatCurrency(values[i])})</span>`
        ).join('');

        if (state.chart) {
            state.chart.data.labels = labels;
            state.chart.data.datasets[0].data = values;
            state.chart.data.datasets[0].backgroundColor = colors;
            state.chart.update('none');
        } else {
            state.chart = new Chart(ctx, {
                type: 'doughnut',
                data: {
                    labels,
                    datasets: [{
                        data: values,
                        backgroundColor: colors,
                        borderWidth: 0,
                        hoverOffset: 6
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: true,
                    plugins: { legend: { display: false } },
                    cutout: '72%',
                    animation: { duration: 600 }
                }
            });
        }
    }

    // ==========================================
    //  BILL CRUD
    // ==========================================

    async function addBill() {
        const name = $('nameInput').value.trim();
        const value = Number($('valueInput').value);
        const date = $('dateInput').value;
        const category = $('categoryInput').value;
        const isFixed = $('isFixed').checked;
        const endDate = $('endDateInput').value;

        if (!name || !isPositiveFinite(value) || !isValidDateString(date)) {
            showToast('Preencha todos os campos obrigatórios com valores válidos.', 'warning');
            return;
        }
        if (name.length > MAX_TEXT_LENGTH) {
            showToast(`A descrição deve ter no máximo ${MAX_TEXT_LENGTH} caracteres.`, 'warning');
            return;
        }
        if (isFixed && !isValidDateString(endDate)) {
            showToast('Informe a data final da conta fixa.', 'warning');
            return;
        }
        if (isFixed && endDate < date) {
            showToast('A data final precisa ser maior ou igual à data inicial.', 'warning');
            return;
        }

        showLoading();
        try {
            if (isFixed) {
                const billsRef = getBillsCollection();
                const originalGroupId = billsRef.doc().id;
                const installments = listInstallments(date, endDate);
                if (installments.length > MAX_FIXED_MONTHS) {
                    showToast(`Limite máximo de ${MAX_FIXED_MONTHS} meses por conta fixa.`, 'warning');
                    hideLoading();
                    return;
                }
                const batch = db.batch();
                const createdMonths = new Set();

                installments.forEach((inst) => {
                    if (createdMonths.has(inst.month)) return;
                    createdMonths.add(inst.month);
                    batch.set(
                        billsRef.doc(buildFixedBillDocId(originalGroupId, inst.month)),
                        createBillPayload({ name, value, category, paid: false, isFixed: true, originalGroupId, month: inst.month, date: inst.date, endDate })
                    );
                });

                await batch.commit();
                showToast(`Conta fixa criada (${installments.length} parcelas).`, 'success');
            } else {
                await getBillsCollection().add(
                    createBillPayload({ name, value, category, paid: false, isFixed: false, originalGroupId: null, month: getMonthKeyFromDate(date), date, endDate: null })
                );
                showToast('Despesa adicionada!', 'success');
            }
            invalidateAccumulatedCache();
            clearBillForm();
            toggleExpenseForm(false);
        } catch (err) {
            console.error('Erro ao adicionar:', err);
            showToast('Erro ao adicionar despesa.', 'error');
        } finally {
            hideLoading();
        }
    }

    async function toggleBill(id, currentPaid) {
        try {
            await getBillsCollection().doc(id).update({ paid: !currentPaid });
            showToast(currentPaid ? 'Conta reaberta.' : 'Conta marcada como paga!', 'success');
        } catch (err) {
            console.error('Erro ao atualizar:', err);
            showToast('Erro ao atualizar status.', 'error');
        }
    }

    async function removeBill(id) {
        const billsRef = getBillsCollection();
        let billDoc;
        try {
            billDoc = await billsRef.doc(id).get();
        } catch (err) {
            console.error('Erro ao consultar despesa:', err);
            showToast('Erro ao consultar despesa.', 'error');
            return;
        }

        if (!billDoc.exists) {
            showToast('Despesa não encontrada.', 'warning');
            return;
        }

        const currentBill = normalizeBillDoc(billDoc);

        if (currentBill.isFixed) {
            const groupId = currentBill.originalGroupId || currentBill.id;
            let groupItems = [];
            try {
                const groupSnap = await billsRef.where('originalGroupId', '==', groupId).get();
                const mapById = new Map();
                groupSnap.docs.forEach((d) => mapById.set(d.id, { id: d.id, ref: d.ref, bill: normalizeBillDoc(d) }));
                if (!mapById.has(billDoc.id)) {
                    mapById.set(billDoc.id, { id: billDoc.id, ref: billDoc.ref, bill: currentBill });
                }
                groupItems = Array.from(mapById.values());
            } catch (err) {
                console.error('Erro ao buscar parcelas da conta fixa:', err);
                showToast('Erro ao carregar parcelas da conta fixa.', 'error');
                return;
            }

            if (groupItems.length > 1) {
                const hasFuture = groupItems.some((x) => x.id !== currentBill.id && x.bill.month > currentBill.month);
                const hasPast = groupItems.some((x) => x.id !== currentBill.id && x.bill.month < currentBill.month);

                const scopeOptions = [
                    { value: 'only_this', label: 'Somente este mês', icon: 'calendar', variant: 'primary' }
                ];
                if (hasFuture) {
                    scopeOptions.push({
                        value: 'this_and_future',
                        label: 'Este mês e os próximos',
                        icon: 'fast-forward',
                        variant: 'warning'
                    });
                }
                if (hasPast || !hasFuture) {
                    scopeOptions.push({
                        value: 'all',
                        label: 'Todas as parcelas',
                        icon: 'trash-2',
                        variant: 'danger'
                    });
                }

                const choice = await askFixedScopeChoice({
                    title: 'Excluir Conta Fixa',
                    message: 'Quais parcelas desta conta fixa deseja excluir?',
                    options: scopeOptions
                });
                if (!choice) return;

                showLoading();
                try {
                    const ops = [];
                    let deletedCount = 0;

                    if (choice === 'only_this') {
                        ops.push({ type: 'delete', ref: billDoc.ref });
                        deletedCount = 1;

                        const remaining = groupItems
                            .filter((x) => x.id !== currentBill.id)
                            .sort((a, b) => a.bill.date.localeCompare(b.bill.date));

                        if (remaining.length > 0) {
                            const newEndDate = remaining[remaining.length - 1].bill.date;
                            remaining.forEach((x) => {
                                if (x.bill.endDate !== newEndDate) {
                                    ops.push({
                                        type: 'set',
                                        ref: x.ref,
                                        data: createBillPayload({ ...x.bill, endDate: newEndDate })
                                    });
                                }
                            });
                        }
                    } else if (choice === 'this_and_future') {
                        const toDelete = groupItems.filter((x) => x.bill.month >= currentBill.month);
                        const remainingPast = groupItems
                            .filter((x) => x.bill.month < currentBill.month)
                            .sort((a, b) => a.bill.date.localeCompare(b.bill.date));

                        toDelete.forEach((x) => ops.push({ type: 'delete', ref: x.ref }));
                        deletedCount = toDelete.length;

                        if (remainingPast.length > 0) {
                            const newEndDate = remainingPast[remainingPast.length - 1].bill.date;
                            remainingPast.forEach((x) => {
                                if (x.bill.endDate !== newEndDate) {
                                    ops.push({
                                        type: 'set',
                                        ref: x.ref,
                                        data: createBillPayload({ ...x.bill, endDate: newEndDate })
                                    });
                                }
                            });
                        }
                    } else if (choice === 'all') {
                        groupItems.forEach((x) => ops.push({ type: 'delete', ref: x.ref }));
                        deletedCount = groupItems.length;
                    }

                    await commitBatchOperations(ops);
                    refreshAccumulatedBalance();
                    showToast(
                        deletedCount === 1 ? 'Parcela excluída.' : `${deletedCount} parcelas excluídas.`,
                        'success'
                    );
                } catch (err) {
                    console.error('Erro ao excluir parcelas:', err);
                    showToast('Erro ao excluir conta fixa.', 'error');
                } finally {
                    hideLoading();
                }
                return;
            }
        }

        const confirmed = await showConfirm('Tem certeza que deseja excluir esta despesa?');
        if (!confirmed) return;

        showLoading();
        try {
            await billsRef.doc(id).delete();
            refreshAccumulatedBalance();
            showToast('Despesa excluída.', 'success');
        } catch (err) {
            console.error('Erro ao excluir:', err);
            showToast('Erro ao excluir despesa.', 'error');
        } finally {
            hideLoading();
        }
    }

    function clearBillForm() {
        $('nameInput').value = '';
        $('valueInput').value = '';
        $('dateInput').value = '';
        $('isFixed').checked = false;
        $('endDateInput').value = '';
        $('endDateWrap').style.display = 'none';
    }

    // ==========================================
    //  INCOME
    // ==========================================

    function showIncomeConfirm() {
        const value = Number($('incomeInput').value);
        if (!isPositiveFinite(value)) {
            showToast('Informe um valor de renda válido.', 'warning');
            return;
        }
        showModal('incomeModal');
    }

    async function processIncome(isFixed) {
        const value = Number($('incomeInput').value);
        hideModal('incomeModal');

        if (!isPositiveFinite(value)) return;

        showLoading();
        try {
            if (isFixed) {
                const incomeRef = getUserRef().collection('income');
                const batch = db.batch();
                const lastMonth = addMonthsToMonthKey(state.currentMonth, 11);
                const months = listMonthKeysBetween(state.currentMonth, lastMonth);

                months.forEach((monthKey) => {
                    batch.set(incomeRef.doc(monthKey), { value });
                });

                await batch.commit();
                invalidateAccumulatedCache();
                showToast(`Renda definida para ${months.length} meses.`, 'success');
            } else {
                await getUserRef().collection('income').doc(state.currentMonth).set({ value });
                invalidateAccumulatedCache();
                showToast('Renda do mês definida!', 'success');
            }
        } catch (err) {
            console.error('Erro ao definir renda:', err);
            showToast('Erro ao definir renda.', 'error');
        } finally {
            hideLoading();
        }
    }

    // ==========================================
    //  EXTRA INCOME AND TOGGLES
    // ==========================================

    function toggleExpenseForm(forceShow) {
        const show = forceShow !== undefined ? forceShow : !state.showExpenseForm;
        state.showExpenseForm = show;
        const formSection = $('expenseFormSection');
        const btn = $('btnToggleExpenseForm');
        if (show) {
            formSection.style.display = 'block';
            btn.innerHTML = '<i data-lucide="minus-circle"></i> Recolher Formulário';
            btn.style.background = 'var(--card-border)';
            btn.style.color = 'var(--text-dim)';
            btn.style.borderColor = 'var(--card-border)';
        } else {
            formSection.style.display = 'none';
            btn.innerHTML = '<i data-lucide="plus-circle"></i> Adicionar Saída';
            btn.style.background = '';
            btn.style.color = '';
            btn.style.borderColor = '';
        }
        lucide.createIcons({ root: btn });
    }

    function openExtraModal(extra = null) {
        const isEdit = Boolean(extra && extra.id);
        $('extraEditId').value = isEdit ? extra.id : '';
        $('extraNameInput').value = isEdit ? (extra.name || '') : '';
        $('extraValueInput').value = isEdit ? (extra.value || '') : '';

        if (isEdit && isValidDateString(extra.date)) {
            $('extraDateInput').value = extra.date;
        } else {
            const now = new Date();
            const y = now.getFullYear();
            const m = String(now.getMonth() + 1).padStart(2, '0');
            const d = String(now.getDate()).padStart(2, '0');
            $('extraDateInput').value = `${y}-${m}-${d}`;
        }

        const titleEl = $('extraModalTitle');
        if (titleEl) {
            titleEl.innerHTML = isEdit
                ? '<i data-lucide="edit-3"></i> Editar Renda Extra'
                : '<i data-lucide="trending-up"></i> Adicionar Renda Extra';
            lucide.createIcons({ root: titleEl });
        }
        if ($('extraSaveLabel')) {
            $('extraSaveLabel').textContent = isEdit ? 'SALVAR' : 'ADICIONAR';
        }

        showModal('extraIncomeModal');
    }

    async function addExtraIncome() {
        const editId = $('extraEditId').value.trim();
        const name = $('extraNameInput').value.trim();
        const value = Number($('extraValueInput').value);
        const date = $('extraDateInput').value;

        if (!isPositiveFinite(value) || !isValidDateString(date)) {
            showToast('Preencha um valor positivo e uma data válida.', 'warning');
            return;
        }
        if (name.length > MAX_TEXT_LENGTH) {
            showToast(`A descrição deve ter no máximo ${MAX_TEXT_LENGTH} caracteres.`, 'warning');
            return;
        }

        const payload = {
            name: name || 'Renda Extra',
            value: value,
            date: date,
            month: getMonthKeyFromDate(date)
        };

        showLoading();
        try {
            if (editId) {
                await getUserRef().collection('extras').doc(editId).update(payload);
                showToast('Renda extra atualizada!', 'success');
            } else {
                await getUserRef().collection('extras').add(payload);
                showToast('Entrada adicionada com sucesso!', 'success');
            }
            invalidateAccumulatedCache();
            hideModal('extraIncomeModal');
        } catch (err) {
            console.error('Erro ao salvar renda extra:', err);
            showToast('Erro ao salvar renda extra.', 'error');
        } finally {
            hideLoading();
        }
    }

    async function removeExtra(id) {
        const confirmed = await showConfirm('Deseja excluir esta renda extra?');
        if (!confirmed) return;

        showLoading();
        try {
            await getUserRef().collection('extras').doc(id).delete();
            invalidateAccumulatedCache();
            showToast('Entrada excluída.', 'success');
        } catch (err) {
            console.error('Erro ao excluir renda extra:', err);
            showToast('Erro ao excluir entrada.', 'error');
        } finally {
            hideLoading();
        }
    }

    // ==========================================
    //  EDIT MODAL
    // ==========================================

    function openEditModal(id, name, value, date, category, isFixed, endDate, originalGroupId) {
        $('editId').value = id;
        $('editName').value = name;
        $('editValue').value = value;
        $('editDate').value = date;
        $('editCategory').value = category || 'Outros';
        $('editIsFixed').checked = isFixed;
        $('editEndDateInput').value = endDate || '';
        $('editOriginalGroupId').value = originalGroupId || '';
        $('editEndDateWrap').style.display = isFixed ? 'block' : 'none';
        showModal('editModal');
    }

    function closeEditModal() {
        hideModal('editModal');
    }

    async function saveEdit() {
        const billId = $('editId').value;
        const name = $('editName').value.trim();
        const value = Number($('editValue').value);
        const date = $('editDate').value;
        const category = $('editCategory').value;
        const isFixed = $('editIsFixed').checked;
        const endDate = $('editEndDateInput').value;
        const originalGroupId = $('editOriginalGroupId').value || null;

        if (!name || !isPositiveFinite(value) || !isValidDateString(date)) {
            showToast('Preencha todos os campos obrigatórios com valores válidos.', 'warning');
            return;
        }
        if (name.length > MAX_TEXT_LENGTH) {
            showToast(`A descrição deve ter no máximo ${MAX_TEXT_LENGTH} caracteres.`, 'warning');
            return;
        }

        if (isFixed && !isValidDateString(endDate)) {
            showToast('Informe a data final da conta fixa.', 'warning');
            return;
        }
        if (isFixed && endDate < date) {
            showToast('A data final precisa ser maior ou igual à data inicial.', 'warning');
            return;
        }

        const billsRef = getBillsCollection();
        showLoading();
        try {
            const billRef = billsRef.doc(billId);
            const billDoc = await billRef.get();

            if (!billDoc.exists) {
                closeEditModal();
                showToast('Despesa não encontrada.', 'error');
                return;
            }

            const currentBill = normalizeBillDoc(billDoc);
            const nextMonth = getMonthKeyFromDate(date);
            const newDay = getDayFromDate(date);

            // 1. Despesa avulsa continua avulsa
            if (!currentBill.isFixed && !isFixed) {
                await billRef.set(
                    createBillPayload({
                        name,
                        value,
                        category,
                        paid: currentBill.paid,
                        isFixed: false,
                        originalGroupId: null,
                        month: nextMonth,
                        date,
                        endDate: null
                    })
                );
                refreshAccumulatedBalance();
                closeEditModal();
                showToast('Despesa atualizada!', 'success');
                return;
            }

            // 2. Despesa avulsa convertida em Conta Fixa
            if (!currentBill.isFixed && isFixed) {
                const newGroupId = billId;
                const installments = listInstallments(date, endDate);
                if (installments.length > MAX_FIXED_MONTHS) {
                    showToast(`Limite máximo de ${MAX_FIXED_MONTHS} meses por conta fixa.`, 'warning');
                    return;
                }

                const ops = [
                    {
                        type: 'set',
                        ref: billRef,
                        data: createBillPayload({
                            name,
                            value,
                            category,
                            paid: currentBill.paid,
                            isFixed: true,
                            originalGroupId: newGroupId,
                            month: nextMonth,
                            date,
                            endDate
                        })
                    }
                ];

                const createdMonths = new Set([nextMonth]);
                installments.forEach((inst) => {
                    if (createdMonths.has(inst.month)) return;
                    createdMonths.add(inst.month);
                    ops.push({
                        type: 'set',
                        ref: billsRef.doc(buildFixedBillDocId(newGroupId, inst.month)),
                        data: createBillPayload({
                            name,
                            value,
                            category,
                            paid: false,
                            isFixed: true,
                            originalGroupId: newGroupId,
                            month: inst.month,
                            date: inst.date,
                            endDate
                        })
                    });
                });

                await commitBatchOperations(ops);
                refreshAccumulatedBalance();
                closeEditModal();
                showToast(`Conta fixa configurada (${installments.length} parcelas).`, 'success');
                return;
            }

            // Carrega todas as parcelas pertencentes ao mesmo grupo da Conta Fixa
            const groupId = currentBill.originalGroupId || originalGroupId || billId;
            const groupSnap = await billsRef.where('originalGroupId', '==', groupId).get();
            const mapById = new Map();
            groupSnap.docs.forEach((d) => mapById.set(d.id, { id: d.id, ref: d.ref, bill: normalizeBillDoc(d) }));
            if (!mapById.has(billId)) {
                mapById.set(billId, { id: billId, ref: billRef, bill: currentBill });
            }
            const allGroupItems = Array.from(mapById.values());
            const otherItems = allGroupItems.filter((x) => x.id !== billId);

            // 3. Conta Fixa desmarcada (convertida em avulsa)
            if (currentBill.isFixed && !isFixed) {
                const futureItems = otherItems.filter((x) => x.bill.month > currentBill.month);
                const pastItems = otherItems
                    .filter((x) => x.bill.month < currentBill.month)
                    .sort((a, b) => a.bill.date.localeCompare(b.bill.date));

                let unfixChoice = 'keep_future';
                if (futureItems.length > 0) {
                    hideLoading();
                    const selected = await askFixedScopeChoice({
                        title: 'Desativar Conta Fixa',
                        message: `Existem ${futureItems.length} parcela(s) nos meses seguintes. O que deseja fazer?`,
                        options: [
                            {
                                value: 'remove_future',
                                label: 'Excluir parcelas seguintes e tornar avulsa',
                                icon: 'trash-2',
                                variant: 'danger'
                            },
                            {
                                value: 'keep_future',
                                label: 'Manter seguintes e desvincular só este mês',
                                icon: 'calendar',
                                variant: 'secondary'
                            }
                        ]
                    });
                    if (!selected) return;
                    unfixChoice = selected;
                    showLoading();
                }

                const ops = [
                    {
                        type: 'set',
                        ref: billRef,
                        data: createBillPayload({
                            name,
                            value,
                            category,
                            paid: currentBill.paid,
                            isFixed: false,
                            originalGroupId: null,
                            month: nextMonth,
                            date,
                            endDate: null
                        })
                    }
                ];

                if (unfixChoice === 'remove_future') {
                    futureItems.forEach((x) => ops.push({ type: 'delete', ref: x.ref }));
                    if (pastItems.length > 0) {
                        const newPastEndDate = pastItems[pastItems.length - 1].bill.date;
                        pastItems.forEach((x) => {
                            if (x.bill.endDate !== newPastEndDate) {
                                ops.push({
                                    type: 'set',
                                    ref: x.ref,
                                    data: createBillPayload({ ...x.bill, endDate: newPastEndDate })
                                });
                            }
                        });
                    }
                }

                await commitBatchOperations(ops);
                refreshAccumulatedBalance();
                closeEditModal();
                showToast(
                    unfixChoice === 'remove_future' && futureItems.length > 0
                        ? `Conta convertida em avulsa e ${futureItems.length} parcela(s) futura(s) removida(s).`
                        : 'Despesa desvinculada como avulsa!',
                    'success'
                );
                return;
            }

            // 4. Conta Fixa continua Fixa (sincroniza parcelas, valores, datas e data final)
            if (nextMonth !== currentBill.month && otherItems.some((x) => x.bill.month === nextMonth)) {
                showToast('Já existe uma parcela desta conta fixa no mês informado.', 'warning');
                return;
            }

            const lastTargetMonth = getMonthKeyFromDate(endDate);
            const targetMonthsFromCurrent = listMonthKeysBetween(nextMonth, lastTargetMonth);
            if (targetMonthsFromCurrent.length > MAX_FIXED_MONTHS) {
                showToast(`Limite máximo de ${MAX_FIXED_MONTHS} meses por conta fixa.`, 'warning');
                return;
            }

            const pastItems = otherItems.filter((x) => x.bill.month < currentBill.month && x.bill.month <= lastTargetMonth);
            const futureItemsWithinRange = otherItems
                .filter((x) => x.bill.month > currentBill.month && x.bill.month <= lastTargetMonth)
                .sort((a, b) => a.bill.month.localeCompare(b.bill.month));
            const orphanItemsBeyondEnd = otherItems.filter((x) => x.bill.month > lastTargetMonth);

            const oldDay = getDayFromDate(currentBill.date);
            const fieldsChanged =
                name !== currentBill.name ||
                value !== currentBill.value ||
                category !== currentBill.category ||
                newDay !== oldDay;

            let scope = 'this_and_future';
            if (fieldsChanged && (futureItemsWithinRange.length > 0 || pastItems.length > 0)) {
                hideLoading();
                const scopeOptions = [];
                if (futureItemsWithinRange.length > 0) {
                    scopeOptions.push({
                        value: 'this_and_future',
                        label: 'Este mês e os próximos',
                        icon: 'fast-forward',
                        variant: 'primary'
                    });
                }
                scopeOptions.push({
                    value: 'only_this',
                    label: 'Somente este mês',
                    icon: 'calendar',
                    variant: futureItemsWithinRange.length > 0 ? 'secondary' : 'primary'
                });
                if (pastItems.length > 0) {
                    scopeOptions.push({
                        value: 'all',
                        label: 'Todas as parcelas (inclui anteriores)',
                        icon: 'layers',
                        variant: 'secondary'
                    });
                }

                const chosen = await askFixedScopeChoice({
                    title: 'Editar Conta Fixa',
                    message: 'Aplicar as alterações em quais parcelas?',
                    options: scopeOptions
                });
                if (!chosen) return;
                scope = chosen;
                showLoading();
            }

            const ops = [];

            // Atualiza a parcela que está sendo editada
            ops.push({
                type: 'set',
                ref: billRef,
                data: createBillPayload({
                    name,
                    value,
                    category,
                    paid: currentBill.paid,
                    isFixed: true,
                    originalGroupId: groupId,
                    month: nextMonth,
                    date,
                    endDate
                })
            });

            // Remove parcelas órfãs caso a data final tenha sido encurtada
            orphanItemsBeyondEnd.forEach((x) => {
                ops.push({ type: 'delete', ref: x.ref });
            });

            // Atualiza parcelas futuras já existentes dentro do intervalo
            futureItemsWithinRange.forEach((x) => {
                if (scope === 'this_and_future' || scope === 'all') {
                    ops.push({
                        type: 'set',
                        ref: x.ref,
                        data: createBillPayload({
                            name,
                            value,
                            category,
                            paid: x.bill.paid,
                            isFixed: true,
                            originalGroupId: groupId,
                            month: x.bill.month,
                            date: buildDateForMonth(x.bill.month, newDay),
                            endDate
                        })
                    });
                } else if (x.bill.endDate !== endDate || !x.bill.originalGroupId) {
                    ops.push({
                        type: 'set',
                        ref: x.ref,
                        data: createBillPayload({
                            ...x.bill,
                            isFixed: true,
                            originalGroupId: groupId,
                            endDate
                        })
                    });
                }
            });

            // Atualiza parcelas anteriores (somente tudo se 'all', ou apenas sincroniza endDate)
            pastItems.forEach((x) => {
                if (scope === 'all') {
                    ops.push({
                        type: 'set',
                        ref: x.ref,
                        data: createBillPayload({
                            name,
                            value,
                            category,
                            paid: x.bill.paid,
                            isFixed: true,
                            originalGroupId: groupId,
                            month: x.bill.month,
                            date: buildDateForMonth(x.bill.month, newDay),
                            endDate
                        })
                    });
                } else if (x.bill.endDate !== endDate || !x.bill.originalGroupId) {
                    ops.push({
                        type: 'set',
                        ref: x.ref,
                        data: createBillPayload({
                            ...x.bill,
                            isFixed: true,
                            originalGroupId: groupId,
                            endDate
                        })
                    });
                }
            });

            // Cria novas parcelas caso a data final tenha sido estendida
            const existingMonths = new Set(
                allGroupItems
                    .filter((x) => x.id !== billId)
                    .map((x) => x.bill.month)
            );
            existingMonths.add(nextMonth);

            const templateBill =
                scope === 'only_this' && futureItemsWithinRange.length > 0
                    ? futureItemsWithinRange[futureItemsWithinRange.length - 1].bill
                    : { name, value, category, date };
            const templateDay = getDayFromDate(templateBill.date);

            let createdNewCount = 0;
            targetMonthsFromCurrent.forEach((monthKey) => {
                if (existingMonths.has(monthKey)) return;
                existingMonths.add(monthKey);
                createdNewCount++;
                ops.push({
                    type: 'set',
                    ref: billsRef.doc(buildFixedBillDocId(groupId, monthKey)),
                    data: createBillPayload({
                        name: templateBill.name,
                        value: templateBill.value,
                        category: templateBill.category,
                        paid: false,
                        isFixed: true,
                        originalGroupId: groupId,
                        month: monthKey,
                        date: buildDateForMonth(monthKey, templateDay),
                        endDate
                    })
                });
            });

            await commitBatchOperations(ops);
            refreshAccumulatedBalance();
            closeEditModal();

            if (orphanItemsBeyondEnd.length > 0) {
                showToast(`Conta fixa atualizada (${orphanItemsBeyondEnd.length} parcela(s) excedente(s) removida(s)).`, 'success');
            } else if (createdNewCount > 0) {
                showToast(`Conta fixa atualizada (+${createdNewCount} nova(s) parcela(s)).`, 'success');
            } else {
                showToast('Conta fixa atualizada!', 'success');
            }
        } catch (err) {
            console.error('Erro ao editar:', err);
            showToast('Erro ao salvar alterações.', 'error');
        } finally {
            hideLoading();
        }
    }

    // ==========================================
    //  TITLE
    // ==========================================

    async function loadTitle() {
        try {
            const doc = await getUserRef().collection('settings').doc('profile').get();
            if (doc.exists && doc.data().appTitle) {
                $('titleText').textContent = doc.data().appTitle;
            }
        } catch (err) {
            console.warn('Erro ao carregar título:', err);
        }
    }

    function editTitle() {
        const title = prompt('Digite o seu nome:');
        if (!title || !title.trim()) return;

        const trimmed = title.trim().slice(0, 60);
        getUserRef().collection('settings').doc('profile').set({ appTitle: trimmed }, { merge: true })
            .then(() => {
                $('titleText').textContent = trimmed;
                showToast('Nome atualizado!', 'success');
            })
            .catch(() => showToast('Erro ao salvar nome.', 'error'));
    }

    // ==========================================
    //  MONTH / YEAR NAVIGATOR
    // ==========================================

    function ensureYearOption(year) {
        const yearSelect = $('yearSelect');
        if (!yearSelect) return;
        const yearStr = String(year);
        if (!Array.from(yearSelect.options).some((opt) => opt.value === yearStr)) {
            const opt = document.createElement('option');
            opt.value = yearStr;
            opt.textContent = yearStr;
            yearSelect.appendChild(opt);
            const sorted = Array.from(yearSelect.options).sort((a, b) => Number(a.value) - Number(b.value));
            yearSelect.innerHTML = '';
            sorted.forEach((o) => yearSelect.appendChild(o));
        }
    }

    function syncMonthNavigatorUI() {
        const monthSelect = $('monthSelect');
        const yearSelect = $('yearSelect');
        if (!monthSelect || !yearSelect) return;
        const { year, month } = parseMonthKey(state.currentMonth);
        ensureYearOption(year);
        monthSelect.value = String(month).padStart(2, '0');
        yearSelect.value = String(year);
    }

    function setCurrentMonth(newMonthKey) {
        if (!/^\d{4}-\d{2}$/.test(newMonthKey) || newMonthKey === state.currentMonth) return;
        state.currentMonth = newMonthKey;
        syncMonthNavigatorUI();
        startRealtime();
    }

    function initMonthNavigator() {
        const yearSelect = $('yearSelect');
        const monthSelect = $('monthSelect');
        const btnPrev = $('btnPrevMonth');
        const btnNext = $('btnNextMonth');
        if (!yearSelect || !monthSelect) return;

        const baseYear = new Date().getFullYear();
        yearSelect.innerHTML = '';
        for (let y = baseYear - 5; y <= baseYear + 10; y++) {
            const opt = document.createElement('option');
            opt.value = String(y);
            opt.textContent = String(y);
            yearSelect.appendChild(opt);
        }

        syncMonthNavigatorUI();

        const onSelectChange = () => {
            setCurrentMonth(`${yearSelect.value}-${monthSelect.value}`);
        };
        monthSelect.addEventListener('change', onSelectChange);
        yearSelect.addEventListener('change', onSelectChange);

        if (btnPrev) {
            btnPrev.addEventListener('click', () => {
                setCurrentMonth(addMonthsToMonthKey(state.currentMonth, -1));
            });
        }
        if (btnNext) {
            btnNext.addEventListener('click', () => {
                setCurrentMonth(addMonthsToMonthKey(state.currentMonth, 1));
            });
        }
    }

    // ==========================================
    //  PRIVACY VISUAL MODE & SHORTCUTS
    // ==========================================

    const HIDE_VALUES_KEY = 'financas_hide_values';

    function applyHideValues(hidden) {
        document.body.classList.toggle('hide-values', hidden);
        const btn = $('btnToggleHideValues');
        if (btn) {
            btn.classList.toggle('active', hidden);
            btn.innerHTML = hidden ? '<i data-lucide="eye-off"></i>' : '<i data-lucide="eye"></i>';
            btn.title = hidden ? 'Mostrar valores (Alt+P)' : 'Ocultar valores (Alt+P)';
            lucide.createIcons({ root: btn });
        }
    }

    function toggleHideValues() {
        const next = !document.body.classList.contains('hide-values');
        applyHideValues(next);
        try {
            localStorage.setItem(HIDE_VALUES_KEY, next ? '1' : '0');
        } catch {
            // Ignora indisponibilidade de localStorage
        }
    }

    function initPrivacyVisualMode() {
        let hidden = false;
        try {
            hidden = localStorage.getItem(HIDE_VALUES_KEY) === '1';
        } catch {
            hidden = false;
        }
        applyHideValues(hidden);
    }

    function bindKeyboardShortcuts() {
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                const scopeModal = $('fixedScopeModal');
                if (scopeModal && scopeModal.classList.contains('active')) {
                    const cancelBtn = $('fixedScopeCancel');
                    if (cancelBtn) cancelBtn.click();
                    return;
                }
                document.querySelectorAll('.modal-overlay.active').forEach((m) => m.classList.remove('active'));
                return;
            }
            if (!state.userId || !e.altKey) return;

            const key = e.key.toLowerCase();
            if (key === 'p') {
                e.preventDefault();
                toggleHideValues();
            } else if (key === 'n') {
                e.preventDefault();
                toggleExpenseForm(true);
                if ($('nameInput')) $('nameInput').focus();
            } else if (key === 'e') {
                e.preventDefault();
                openExtraModal();
            } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                setCurrentMonth(addMonthsToMonthKey(state.currentMonth, -1));
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                setCurrentMonth(addMonthsToMonthKey(state.currentMonth, 1));
            }
        });
    }

    function registerOfflineServiceWorker() {
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.register('/sw.js').catch(() => {
                // Ignora se SW não estiver disponível no ambiente atual
            });
        }
    }

    // ==========================================
    //  EVENT BINDINGS
    // ==========================================

    function bindEvents() {
        // Month / Year navigator
        initMonthNavigator();

        // Login
        $('btnLogin').addEventListener('click', handleLogin);
        if ($('btnForgotPassword')) $('btnForgotPassword').addEventListener('click', handleForgotPassword);
        $('loginPass').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') handleLogin();
        });

        // Logout
        $('btnLogout').addEventListener('click', logout);

        // Privacy / LGPD, Push & Hide Values
        if ($('btnPushHeader')) $('btnPushHeader').addEventListener('click', togglePushConsent);
        if ($('btnToggleHideValues')) $('btnToggleHideValues').addEventListener('click', toggleHideValues);
        if ($('btnPrivacy')) $('btnPrivacy').addEventListener('click', openPrivacyModal);
        if ($('btnLoginPrivacy')) $('btnLoginPrivacy').addEventListener('click', openPrivacyModal);
        if ($('btnClosePrivacy')) $('btnClosePrivacy').addEventListener('click', () => hideModal('privacyModal'));
        if ($('btnTogglePush')) $('btnTogglePush').addEventListener('click', togglePushConsent);
        if ($('btnTestPush')) $('btnTestPush').addEventListener('click', sendLocalTestNotification);
        if ($('btnExportData')) $('btnExportData').addEventListener('click', exportUserData);
        if ($('btnDeleteAllData')) $('btnDeleteAllData').addEventListener('click', deleteAllUserData);

        // Re-sincroniza token Push quando o PWA mobile volta ao primeiro plano
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && state.userId) {
                syncDevicePushSubscriptionSilently();
            }
        });

        // PC mode
        $('pcModeToggle').addEventListener('change', function () {
            document.body.classList.toggle('pc-layout', this.checked);
        });

        // Title edit
        $('appTitle').addEventListener('click', editTitle);

        // Income
        $('btnSetIncome').addEventListener('click', showIncomeConfirm);
        $('confirmIncomeBtn').addEventListener('click', () => processIncome(true));
        $('cancelIncomeBtn').addEventListener('click', () => processIncome(false));

        // Edit income action
        $('btnEditIncome').addEventListener('click', () => {
            $('incomeDisplayContainer').style.display = 'none';
            $('incomeFormContainer').style.display = 'flex';
        });

        // Extra Income Modals/Actions
        $('btnShowAddExtra').addEventListener('click', () => openExtraModal());
        $('btnSaveExtra').addEventListener('click', addExtraIncome);
        $('btnCloseExtra').addEventListener('click', () => hideModal('extraIncomeModal'));

        // Toggle expense form
        $('btnToggleExpenseForm').addEventListener('click', () => toggleExpenseForm());

        // Add bill
        $('btnAddBill').addEventListener('click', addBill);

        // Fixed bill toggle
        $('isFixed').addEventListener('change', function () {
            $('endDateWrap').style.display = this.checked ? 'block' : 'none';
        });
        $('editIsFixed').addEventListener('change', function () {
            $('editEndDateWrap').style.display = this.checked ? 'block' : 'none';
        });

        // Edit modal
        $('btnSaveEdit').addEventListener('click', saveEdit);
        $('btnCloseEdit').addEventListener('click', closeEditModal);

        // Close modals on overlay click
        document.querySelectorAll('.modal-overlay').forEach((modal) => {
            modal.addEventListener('click', (e) => {
                if (e.target === modal) modal.classList.remove('active');
            });
        });
    }

    // ==========================================
    //  INIT
    // ==========================================

    function init() {
        bindEvents();
        bindKeyboardShortcuts();
        initPrivacyVisualMode();
        registerOfflineServiceWorker();
        lucide.createIcons();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
