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

    let messaging = null;
    try {
        if (firebase.messaging && firebase.messaging.isSupported && firebase.messaging.isSupported()) {
            messaging = firebase.messaging();
        }
    } catch {
        messaging = null;
    }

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
    //  NOTIFICATIONS
    // ==========================================

    function urlB64ToUint8Array(base64String) {
        const padding = '='.repeat((4 - base64String.length % 4) % 4);
        const base64 = (base64String + padding)
            .replace(/\-/g, '+')
            .replace(/_/g, '/');
        const rawData = window.atob(base64);
        const outputArray = new Uint8Array(rawData.length);
        for (let i = 0; i < rawData.length; ++i) {
            outputArray[i] = rawData.charCodeAt(i);
        }
        return outputArray;
    }

    async function setupNotifications() {
        try {
            if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
                return;
            }

            const permission = await Notification.requestPermission();
            if (permission !== 'granted') return;

            const swRegistration = await navigator.serviceWorker.register('/sw.js');
            
            let subscription = await swRegistration.pushManager.getSubscription();
            if (!subscription) {
                const vapidPublicKey = 'BJ1sWtHHRQdhp7CxYcy6C-k8Kbzsz6rhXMJyUF_E20cA3qD-Rb51xAwNPdIJ0T_Fad3_eDgpriRhAZsA7vWPplg';
                const convertedVapidKey = urlB64ToUint8Array(vapidPublicKey);
                
                subscription = await swRegistration.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: convertedVapidKey
                });
            }

            await getUserRef().set({
                pushSubscription: JSON.stringify(subscription),
                pushEnabled: true,
                lgpdConsentAt: new Date().toISOString()
            }, { merge: true });
            showToast('Notificações Push ativadas!', 'success');
            return true;
        } catch (err) {
            console.warn('Erro ao configurar notificações Push:', err.message);
            showToast('Não foi possível ativar as notificações.', 'error');
            return false;
        }
    }

    async function disableNotifications() {
        try {
            if ('serviceWorker' in navigator) {
                const reg = await navigator.serviceWorker.getRegistration('/sw.js');
                const sub = reg ? await reg.pushManager.getSubscription() : null;
                if (sub) await sub.unsubscribe();
            }
            if (state.userId) {
                await getUserRef().set({
                    pushSubscription: firebase.firestore.FieldValue.delete(),
                    pushEnabled: false
                }, { merge: true });
            }
            showToast('Notificações Push desativadas e assinatura removida.', 'info');
            return true;
        } catch (err) {
            console.warn('Erro ao desativar notificações Push:', err.message);
            showToast('Erro ao desativar notificações.', 'error');
            return false;
        }
    }

    async function isPushActiveForUser() {
        if (!state.userId) return false;
        try {
            const doc = await getUserRef().get();
            return Boolean(doc.exists && doc.data().pushSubscription);
        } catch {
            return false;
        }
    }

    async function syncPushStatusUI() {
        const label = $('pushStatusLabel');
        if (!label) return;
        const active = await isPushActiveForUser();
        label.textContent = active ? 'Desativar Notificações Push (Revogar)' : 'Ativar Notificações Push (Consentir)';
    }

    async function togglePushConsent() {
        if (!state.userId) return;
        showLoading();
        try {
            const active = await isPushActiveForUser();
            if (active) {
                await disableNotifications();
            } else {
                if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
                    showToast('Seu navegador não suporta notificações Push.', 'warning');
                    return;
                }
                await setupNotifications();
            }
            await syncPushStatusUI();
        } finally {
            hideLoading();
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
            const [userDoc, profileDoc, billsSnap, incomeSnap, extrasSnap] = await Promise.all([
                getUserRef().get(),
                getUserRef().collection('settings').doc('profile').get(),
                getBillsCollection().get(),
                getUserRef().collection('income').get(),
                getUserRef().collection('extras').get()
            ]);

            const exportPayload = {
                exportedAt: new Date().toISOString(),
                lgpdNotice: 'Portabilidade de dados pessoais (Lei 13.709/2018, Art. 18)',
                account: {
                    email: auth.currentUser ? auth.currentUser.email : null,
                    appTitle: profileDoc.exists ? (profileDoc.data().appTitle || null) : null,
                    pushEnabled: Boolean(userDoc.exists && userDoc.data().pushSubscription),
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
        const firstConfirm = await showConfirm('Tem certeza que deseja apagar TODAS as suas rendas, despesas, configurações e assinatura de notificações? Esta ação é irreversível.');
        if (!firstConfirm) return;
        const secondConfirm = await showConfirm('Confirmação final (LGPD Art. 18): deseja realmente eliminar todos os seus dados armazenados agora?');
        if (!secondConfirm) return;

        showLoading();
        try {
            await disableNotifications();
            await deleteCollectionInBatches(getBillsCollection());
            await deleteCollectionInBatches(getUserRef().collection('income'));
            await deleteCollectionInBatches(getUserRef().collection('extras'));
            await deleteCollectionInBatches(getUserRef().collection('settings'));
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

    if (messaging) {
        messaging.onMessage((payload) => {
            if (payload.notification) {
                showToast(`${payload.notification.title}: ${payload.notification.body}`, 'info');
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
        syncPushStatusUI();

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

    function logout() {
        auth.signOut();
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
        const confirmed = await showConfirm('Tem certeza que deseja excluir esta despesa?');
        if (!confirmed) return;

        try {
            await getBillsCollection().doc(id).delete();
            invalidateAccumulatedCache();
            showToast('Despesa excluída.', 'success');
        } catch (err) {
            console.error('Erro ao excluir:', err);
            showToast('Erro ao excluir despesa.', 'error');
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

        showLoading();
        try {
            const billRef = getBillsCollection().doc(billId);
            const billDoc = await billRef.get();

            if (!billDoc.exists) {
                closeEditModal();
                showToast('Despesa não encontrada.', 'error');
                return;
            }

            const currentBill = normalizeBillDoc(billDoc);
            const nextMonth = getMonthKeyFromDate(date);

            if (currentBill.isFixed && currentBill.originalGroupId && nextMonth !== currentBill.month) {
                const dup = await getBillsCollection()
                    .where('originalGroupId', '==', currentBill.originalGroupId)
                    .where('month', '==', nextMonth)
                    .get();

                if (dup.docs.some((doc) => doc.id !== billId)) {
                    showToast('Já existe uma parcela desta conta fixa no mês informado.', 'warning');
                    hideLoading();
                    return;
                }
            }

            let newGroupId = originalGroupId;
            if (isFixed && !currentBill.isFixed) {
                newGroupId = billId;
                const installments = listInstallments(date, endDate);
                if (installments.length > MAX_FIXED_MONTHS) {
                    showToast(`Limite máximo de ${MAX_FIXED_MONTHS} meses por conta fixa.`, 'warning');
                    hideLoading();
                    return;
                }
                const batch = db.batch();
                const createdMonths = new Set([nextMonth]);
                
                installments.forEach((inst) => {
                    if (createdMonths.has(inst.month)) return;
                    createdMonths.add(inst.month);
                    batch.set(
                        getBillsCollection().doc(buildFixedBillDocId(newGroupId, inst.month)),
                        createBillPayload({ name, value, category, paid: false, isFixed: true, originalGroupId: newGroupId, month: inst.month, date: inst.date, endDate })
                    );
                });
                await batch.commit();
            }

            await billRef.update({ name, value, date, category, isFixed, endDate: isFixed ? endDate : null, originalGroupId: isFixed ? newGroupId : null, month: nextMonth });
            invalidateAccumulatedCache();
            closeEditModal();
            showToast('Despesa atualizada!', 'success');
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

        // Privacy / LGPD & Hide Values
        if ($('btnToggleHideValues')) $('btnToggleHideValues').addEventListener('click', toggleHideValues);
        if ($('btnPrivacy')) $('btnPrivacy').addEventListener('click', openPrivacyModal);
        if ($('btnLoginPrivacy')) $('btnLoginPrivacy').addEventListener('click', openPrivacyModal);
        if ($('btnClosePrivacy')) $('btnClosePrivacy').addEventListener('click', () => hideModal('privacyModal'));
        if ($('btnTogglePush')) $('btnTogglePush').addEventListener('click', togglePushConsent);
        if ($('btnExportData')) $('btnExportData').addEventListener('click', exportUserData);
        if ($('btnDeleteAllData')) $('btnDeleteAllData').addEventListener('click', deleteAllUserData);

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
