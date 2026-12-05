/* ========================================
   Controle Financeiro - Main ES Module Entrypoint
   ======================================== */

import { auth, PC_MODE_KEY, persistenceReady } from './js/config.js';
import {
    getTodayDateString,
    getBillDueStatus,
    isValidDateString,
    getMonthKeyFromDate,
    getDayFromDate,
    buildDateForMonth,
    parseMonthKey,
    addMonthsToMonthKey,
    normalizeBillDoc
} from './js/utils.js';
import { $, state, getUserRef, getBillsCollection } from './js/state.js';
import {
    showToast,
    showLoading,
    hideLoading,
    showConfirm,
    hideModal,
    iniciarAnimacaoLoading,
    esconderLoadingScreen,
    executarAposLoading,
    applyPcMode,
    initPcMode,
    toggleHideValues,
    initPrivacyVisualMode
} from './js/ui.js';
import {
    hasUnsyncedChanges,
    updateSyncBannerUI,
    showSyncedBannerBriefly,
    flushPendingWritesWhenOnline,
    syncAccumulatedDisplay,
    setLedgerMonthSlice,
    hydrateLedgerAndWarmCache
} from './js/offline.js';
import {
    loadCustomCategoriesLocally,
    syncCategorySelects,
    applyProfileData,
    loadProfileSettings,
    openTitleModal,
    saveTitleFromModal,
    openCategoryModal,
    addCustomCategory
} from './js/categories.js';
import {
    syncFilterPillsUI,
    resetBillFilters,
    renderUI
} from './js/render.js';
import {
    ensureFixedBillsMaterialized,
    mergeOptimisticBillsWithSnapshot,
    addBill,
    toggleBill,
    removeBill,
    openEditModal,
    closeEditModal,
    saveEdit,
    showIncomeConfirm,
    processIncome,
    toggleExpenseForm,
    openExtraModal,
    addExtraIncome,
    removeExtra
} from './js/finance.js';
import {
    removeDeviceSubscriptionFromFirestore,
    syncDevicePushSubscriptionSilently,
    togglePushConsent,
    sendLocalTestNotification,
    openPrivacyModal,
    exportUserData,
    importUserDataFromFile,
    deleteAllUserData,
    bindPushServiceWorkerListener
} from './js/push.js';

// Inicia a tela de carregamento imediatamente na abertura da sessão
iniciarAnimacaoLoading();
bindPushServiceWorkerListener();

// ==========================================
//  AUTHENTICATION & SESSION LIFECYCLE
// ==========================================

function clearSensitiveUI() {
    state.lastIncome = 0;
    state.currentBills = [];
    state.currentExtras = [];
    state.accumulatedBalance = 0;
    state.monthlyLedger.clear();
    state.ledgerReady = false;
    state.ledgerHydratedForUid = null;
    state.ledgerHydrationPromise = null;
    state.fixedInstallmentMeta.clear();
    state.optimisticBillOps.clear();
    state.incomeFromCache = false;
    state.extrasFromCache = false;
    state.billsFromCache = false;
    state.isSyncingFromServer = false;
    state.lastServerSyncAt = 0;
    if (cacheFallbackTimer) {
        clearTimeout(cacheFallbackTimer);
        cacheFallbackTimer = null;
    }
    state.customCategories = [];
    state.statusFilter = 'all';
    state.categoryFilter = 'all';
    state.searchQuery = '';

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
    if ($('paidDisplay')) $('paidDisplay').textContent = 'R$ 0,00';
    if ($('unpaidDisplay')) $('unpaidDisplay').textContent = 'R$ 0,00';
    if ($('paidProgressBar')) $('paidProgressBar').style.width = '0%';
    if ($('paidProgressLabel')) $('paidProgressLabel').textContent = 'Nenhuma despesa lançada neste mês';
    if ($('overdueAlertSummary')) $('overdueAlertSummary').style.display = 'none';
    if ($('billSearchInput')) $('billSearchInput').value = '';
    if ($('btnClearSearch')) $('btnClearSearch').style.display = 'none';
    if ($('titleText')) $('titleText').textContent = 'SEU NOME';
    if ($('loginPass')) $('loginPass').value = '';
    syncCategorySelects();
    syncFilterPillsUI();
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

async function showAppScreen() {
    $('login-screen').style.display = 'none';
    $('app').style.display = 'block';
    updateSyncBannerUI();
    state.customCategories = loadCustomCategoriesLocally(state.userId);
    syncCategorySelects();

    const targetUid = state.userId;
    await Promise.race([
        persistenceReady,
        new Promise((resolve) => setTimeout(resolve, 1500))
    ]);
    if (state.userId !== targetUid) return;

    loadProfileSettings();
    startRealtime();
    hydrateLedgerAndWarmCache({
        preferServer: true,
        onProfileDoc: applyProfileData,
        onFixedMap: () => renderUI(state.currentBills, state.lastIncome, state.currentExtras),
        onServerMonthData: (data) => applyServerMonthDocs(state.currentMonth, data)
    });
    syncDevicePushSubscriptionSilently();
    if (navigator.onLine) {
        flushPendingWritesWhenOnline();
    }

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
    if (!navigator.onLine) {
        showToast('Sem conexão no momento. Conecte-se à internet para entrar na conta.', 'warning');
        return;
    }

    showLoading();
    try {
        await auth.signInWithEmailAndPassword(email, pass);
        $('loginPass').value = '';
        showToast('Login realizado com sucesso!', 'success');
    } catch (err) {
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
    if (!navigator.onLine) {
        showToast('Conecte-se à internet para solicitar o link de redefinição de senha.', 'warning');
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
            showToast('Se o e-mail estiver cadastrado, enviamos um link de redefinição.', 'success');
        }
    } finally {
        hideLoading();
    }
}

async function logout() {
    if (!navigator.onLine && hasUnsyncedChanges()) {
        const confirmOfflineLogout = await showConfirm(
            'Você possui alterações feitas offline que ainda não foram enviadas para a nuvem. Se sair agora, elas poderão ser perdidas. Deseja realmente sair?'
        );
        if (!confirmOfflineLogout) return;
    }

    const previousUid = state.userId;
    try {
        if (navigator.onLine && previousUid && 'serviceWorker' in navigator) {
            const reg = await navigator.serviceWorker.getRegistration('/sw.js') || await navigator.serviceWorker.getRegistration();
            const sub = reg ? await reg.pushManager.getSubscription() : null;
            if (sub && sub.endpoint) {
                await removeDeviceSubscriptionFromFirestore(previousUid, sub.endpoint);
            }
        }
    } catch {
        // Prossegue com logout mesmo offline
    }
    await auth.signOut();
    updateSyncBannerUI();
    showToast('Você saiu da conta.', 'info');
}

auth.onAuthStateChanged((user) => {
    stopRealtime();
    state.fixedBillsSyncPromise = null;

    if (user) {
        state.userId = user.uid;
        showAppScreen();
    } else {
        state.userId = null;
        showLoginScreen();
    }
});

// ==========================================
//  REALTIME LISTENERS & SERVER RECONCILIATION
// ==========================================

let cacheFallbackTimer = null;
let serverSyncPromise = null;

function applyServerMonthDocs(monthKey, { billsSnap, incomeSnap, extrasSnap }) {
    if (!state.userId || state.currentMonth !== monthKey) return;

    if (incomeSnap && !state.hasPendingIncome) {
        const incDoc = incomeSnap.docs.find((d) => d.id === monthKey);
        state.lastIncome = incDoc ? (Number(incDoc.data().value) || 0) : 0;
        state.incomeFromCache = false;
        setLedgerMonthSlice(monthKey, { income: state.lastIncome });
    }

    if (extrasSnap && !state.hasPendingExtras) {
        state.currentExtras = extrasSnap.docs
            .filter((doc) => {
                const data = doc.data();
                const m = /^\d{4}-\d{2}$/.test(data.month || '')
                    ? data.month
                    : (isValidDateString(data.date) ? getMonthKeyFromDate(data.date) : '');
                return m === monthKey;
            })
            .map((doc) => ({
                id: doc.id,
                name: doc.data().name || 'Renda Extra',
                value: Number(doc.data().value) || 0,
                date: doc.data().date,
                month: doc.data().month || monthKey,
                pendingSync: false
            }));
        state.extrasFromCache = false;
        setLedgerMonthSlice(monthKey, { extras: state.currentExtras.reduce((s, e) => s + e.value, 0) });
    }

    if (billsSnap) {
        const monthBills = billsSnap.docs
            .map((doc) => normalizeBillDoc(doc, monthKey))
            .filter((b) => b.month === monthKey);
        state.currentBills = mergeOptimisticBillsWithSnapshot(monthBills, monthKey);
        state.billsFromCache = false;
        setLedgerMonthSlice(monthKey, { bills: state.currentBills.reduce((s, b) => s + b.value, 0) });
        syncCategorySelects();
    }

    state.lastServerSyncAt = Date.now();
    renderUI(state.currentBills, state.lastIncome, state.currentExtras);
    updateSyncBannerUI();
}

async function syncCurrentMonthFromServer({ force = false, silent = true } = {}) {
    if (!state.userId) return false;
    if (!navigator.onLine) {
        if (!silent) showToast('Sem conexão com a internet no momento.', 'warning');
        return false;
    }
    if (!force && Date.now() - state.lastServerSyncAt < 15000) {
        return false;
    }
    if (serverSyncPromise) {
        return serverSyncPromise;
    }

    const targetUid = state.userId;
    const requestedMonth = state.currentMonth;
    const syncBtn = $('btnManualSync');

    state.isSyncingFromServer = true;
    if (syncBtn) syncBtn.classList.add('is-spinning');
    updateSyncBannerUI();

    serverSyncPromise = (async () => {
        try {
            const timeoutPromise = new Promise((_, reject) =>
                setTimeout(() => reject(new Error('server-sync-timeout')), 10000)
            );
            const [incomeDoc, extrasSnap, billsSnap] = await Promise.race([
                Promise.all([
                    getUserRef().collection('income').doc(requestedMonth).get({ source: 'server' }),
                    getUserRef().collection('extras').where('month', '==', requestedMonth).get({ source: 'server' }),
                    getBillsCollection().where('month', '==', requestedMonth).get({ source: 'server' })
                ]),
                timeoutPromise
            ]);

            if (state.userId !== targetUid || state.currentMonth !== requestedMonth) {
                return false;
            }

            if (!state.hasPendingIncome) {
                state.lastIncome = incomeDoc.exists ? (Number(incomeDoc.data().value) || 0) : 0;
                state.incomeFromCache = false;
                setLedgerMonthSlice(requestedMonth, { income: state.lastIncome });
            }

            if (!state.hasPendingExtras) {
                state.currentExtras = extrasSnap.docs.map((doc) => ({
                    id: doc.id,
                    name: doc.data().name || 'Renda Extra',
                    value: Number(doc.data().value) || 0,
                    date: doc.data().date,
                    month: doc.data().month || requestedMonth,
                    pendingSync: false
                }));
                state.extrasFromCache = false;
                setLedgerMonthSlice(requestedMonth, { extras: state.currentExtras.reduce((s, e) => s + e.value, 0) });
            }

            const serverBills = billsSnap.docs.map((doc) => normalizeBillDoc(doc, requestedMonth));
            state.currentBills = mergeOptimisticBillsWithSnapshot(serverBills, requestedMonth);
            state.billsFromCache = false;
            setLedgerMonthSlice(requestedMonth, { bills: state.currentBills.reduce((s, b) => s + b.value, 0) });
            syncCategorySelects();

            state.lastServerSyncAt = Date.now();
            renderUI(state.currentBills, state.lastIncome, state.currentExtras);
            return true;
        } catch (err) {
            console.warn('Falha ao sincronizar mês com o servidor:', err);
            if (!silent) {
                showToast('Não foi possível sincronizar com a nuvem agora.', 'warning');
            }
            return false;
        } finally {
            state.isSyncingFromServer = false;
            if (syncBtn) syncBtn.classList.remove('is-spinning');
            serverSyncPromise = null;
            updateSyncBannerUI();
        }
    })();

    return serverSyncPromise;
}

async function handleManualSync() {
    if (!state.userId) return;
    if (!navigator.onLine) {
        showToast('Sem conexão com a internet no momento.', 'warning');
        return;
    }

    const syncBtn = $('btnManualSync');
    if (syncBtn) syncBtn.classList.add('is-spinning');
    try {
        await flushPendingWritesWhenOnline();
        const [monthOk] = await Promise.all([
            syncCurrentMonthFromServer({ force: true, silent: false }),
            hydrateLedgerAndWarmCache({
                force: true,
                preferServer: true,
                onProfileDoc: applyProfileData,
                onFixedMap: () => renderUI(state.currentBills, state.lastIncome, state.currentExtras),
                onServerMonthData: (data) => applyServerMonthDocs(state.currentMonth, data)
            })
        ]);
        startRealtime({ keepCurrentData: true });
        if (monthOk) {
            showToast('Painel sincronizado com a nuvem!', 'success');
        }
    } finally {
        if (syncBtn && !state.isSyncingFromServer) {
            syncBtn.classList.remove('is-spinning');
        }
    }
}

function stopRealtime() {
    if (cacheFallbackTimer) {
        clearTimeout(cacheFallbackTimer);
        cacheFallbackTimer = null;
    }
    if (state.renderFrameId) {
        cancelAnimationFrame(state.renderFrameId);
        state.renderFrameId = null;
    }
    if (state.unsubIncome) { state.unsubIncome(); state.unsubIncome = null; }
    if (state.unsubBills) { state.unsubBills(); state.unsubBills = null; }
    if (state.unsubExtras) { state.unsubExtras(); state.unsubExtras = null; }
    state.hasPendingIncome = false;
    state.hasPendingExtras = false;
    state.hasPendingBills = false;
    state.incomeFromCache = false;
    state.extrasFromCache = false;
    state.billsFromCache = false;
}

function startRealtime({ keepCurrentData = false } = {}) {
    if (!state.userId) return;

    stopRealtime();
    if (!keepCurrentData) {
        state.lastIncome = 0;
        state.currentBills = [];
        state.currentExtras = [];
    }

    const requestedMonth = state.currentMonth;
    let receivedIncomeServer = false;
    let receivedExtrasServer = false;
    let receivedBillsServer = false;

    const markServerFreshness = () => {
        if (receivedIncomeServer && receivedExtrasServer && receivedBillsServer) {
            state.lastServerSyncAt = Date.now();
            if (cacheFallbackTimer) {
                clearTimeout(cacheFallbackTimer);
                cacheFallbackTimer = null;
            }
        }
    };

    if (navigator.onLine) {
        ensureFixedBillsMaterialized().catch(() => {});
        cacheFallbackTimer = setTimeout(() => {
            cacheFallbackTimer = null;
            if (!state.userId || state.currentMonth !== requestedMonth || !navigator.onLine) return;
            if (!receivedIncomeServer || !receivedExtrasServer || !receivedBillsServer || state.incomeFromCache || state.extrasFromCache || state.billsFromCache) {
                syncCurrentMonthFromServer({ force: true, silent: true });
            }
        }, 2000);
    }

    // Saldo acumulado instantâneo a partir do razão mensal em memória (zero releituras de histórico)
    syncAccumulatedDisplay();

    const scheduleRender = () => {
        if (state.currentMonth !== requestedMonth) return;
        if (state.renderFrameId) return;
        state.renderFrameId = requestAnimationFrame(() => {
            state.renderFrameId = null;
            if (state.currentMonth !== requestedMonth) return;
            renderUI(state.currentBills, state.lastIncome, state.currentExtras);
            updateSyncBannerUI();
        });
    };

    state.unsubIncome = getUserRef().collection('income').doc(requestedMonth)
        .onSnapshot({ includeMetadataChanges: true }, (doc) => {
            if (state.currentMonth !== requestedMonth) return;
            const hadPending = state.hasPendingIncome;
            state.hasPendingIncome = Boolean(doc.metadata && doc.metadata.hasPendingWrites);
            state.incomeFromCache = Boolean(doc.metadata && doc.metadata.fromCache);
            if (!state.incomeFromCache) {
                receivedIncomeServer = true;
                markServerFreshness();
            }
            if (state.hasPendingIncome) state.hadOfflineQueue = true;
            if (hadPending && !state.hasPendingIncome && navigator.onLine && !hasUnsyncedChanges()) {
                showSyncedBannerBriefly();
            }
            state.lastIncome = doc.exists ? (Number(doc.data().value) || 0) : 0;
            setLedgerMonthSlice(requestedMonth, { income: state.lastIncome });
            scheduleRender();
        }, (err) => console.error('Erro listener income:', err));

    state.unsubExtras = getUserRef().collection('extras')
        .where('month', '==', requestedMonth)
        .onSnapshot({ includeMetadataChanges: true }, (snapshot) => {
            if (state.currentMonth !== requestedMonth) return;
            const hadPending = state.hasPendingExtras;
            state.hasPendingExtras = Boolean(snapshot.metadata && snapshot.metadata.hasPendingWrites);
            state.extrasFromCache = Boolean(snapshot.metadata && snapshot.metadata.fromCache);
            if (!state.extrasFromCache) {
                receivedExtrasServer = true;
                markServerFreshness();
            }
            if (state.hasPendingExtras) state.hadOfflineQueue = true;
            if (hadPending && !state.hasPendingExtras && navigator.onLine && !hasUnsyncedChanges()) {
                showSyncedBannerBriefly();
            }
            state.currentExtras = snapshot.docs.map((doc) => ({
                id: doc.id,
                name: doc.data().name || 'Renda Extra',
                value: Number(doc.data().value) || 0,
                date: doc.data().date,
                month: doc.data().month,
                pendingSync: Boolean(doc.metadata && doc.metadata.hasPendingWrites)
            }));
            const extrasSum = state.currentExtras.reduce((s, e) => s + e.value, 0);
            setLedgerMonthSlice(requestedMonth, { extras: extrasSum });
            scheduleRender();
        }, (err) => console.error('Erro listener extras:', err));

    state.unsubBills = getBillsCollection()
        .where('month', '==', requestedMonth)
        .onSnapshot({ includeMetadataChanges: true }, (snapshot) => {
            if (state.currentMonth !== requestedMonth) return;
            const hadPending = state.hasPendingBills;
            state.hasPendingBills = Boolean(snapshot.metadata && snapshot.metadata.hasPendingWrites);
            state.billsFromCache = Boolean(snapshot.metadata && snapshot.metadata.fromCache);
            if (!state.billsFromCache) {
                receivedBillsServer = true;
                markServerFreshness();
            }
            if (state.hasPendingBills) state.hadOfflineQueue = true;
            if (hadPending && !state.hasPendingBills && navigator.onLine && !hasUnsyncedChanges()) {
                showSyncedBannerBriefly();
            }
            const snapshotBills = snapshot.docs.map((doc) => normalizeBillDoc(doc, requestedMonth));
            state.currentBills = mergeOptimisticBillsWithSnapshot(snapshotBills, requestedMonth);
            const billsSum = state.currentBills.reduce((s, b) => s + b.value, 0);
            setLedgerMonthSlice(requestedMonth, { bills: billsSum });
            syncCategorySelects();
            scheduleRender();
        }, (err) => console.error('Erro listener bills:', err));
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
//  SHORTCUTS, SERVICE WORKER & EVENT BINDINGS
// ==========================================

function bindKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const scopeModal = $('fixedScopeModal');
            if (scopeModal && scopeModal.classList.contains('active')) {
                const cancelBtn = $('fixedScopeCancel');
                if (cancelBtn) cancelBtn.click();
                return;
            }
            const catModal = $('categoryModal');
            if (catModal && catModal.classList.contains('active')) {
                catModal.classList.remove('active');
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
        } else if (key === 'f') {
            e.preventDefault();
            if ($('billSearchInput')) $('billSearchInput').focus();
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
        const hadController = Boolean(navigator.serviceWorker.controller);
        let refreshingBySw = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!hadController || refreshingBySw) return;
            refreshingBySw = true;
            window.location.reload();
        });
        navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then((reg) => {
            reg.update().catch(() => {});
        }).catch(() => {});
    }
}

function bindEvents() {
    initMonthNavigator();

    // Auth
    $('btnLogin').addEventListener('click', handleLogin);
    if ($('btnForgotPassword')) $('btnForgotPassword').addEventListener('click', handleForgotPassword);
    $('loginPass').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleLogin();
    });
    $('btnLogout').addEventListener('click', logout);

    // Event delegation p/ lista de despesas e rendas extras
    if ($('list')) {
        $('list').addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action]');
            if (!btn) return;
            const action = btn.dataset.action;
            if (action === 'toggle') {
                toggleBill(btn.dataset.id, btn.dataset.paid === 'true');
            } else if (action === 'edit') {
                openEditModal(
                    btn.dataset.id,
                    btn.dataset.name,
                    Number(btn.dataset.value),
                    btn.dataset.date,
                    btn.dataset.category,
                    btn.dataset.isfixed === 'true',
                    btn.dataset.enddate,
                    btn.dataset.original
                );
            } else if (action === 'remove') {
                removeBill(btn.dataset.id);
            }
        });
    }

    if ($('extrasList')) {
        $('extrasList').addEventListener('click', (e) => {
            const btn = e.target.closest('[data-extra-action]');
            if (!btn) return;
            if (btn.dataset.extraAction === 'edit') {
                openExtraModal({
                    id: btn.dataset.id,
                    name: btn.dataset.name,
                    value: Number(btn.dataset.value),
                    date: btn.dataset.date
                });
            } else if (btn.dataset.extraAction === 'remove') {
                removeExtra(btn.dataset.id, btn.dataset.month || '');
            }
        });
    }

    // Privacidade / LGPD, Push & Ocultar Valores
    if ($('btnManualSync')) $('btnManualSync').addEventListener('click', handleManualSync);
    if ($('btnPushHeader')) $('btnPushHeader').addEventListener('click', togglePushConsent);
    if ($('btnToggleHideValues')) $('btnToggleHideValues').addEventListener('click', toggleHideValues);
    if ($('btnPrivacy')) $('btnPrivacy').addEventListener('click', openPrivacyModal);
    if ($('btnLoginPrivacy')) $('btnLoginPrivacy').addEventListener('click', openPrivacyModal);
    if ($('btnClosePrivacy')) $('btnClosePrivacy').addEventListener('click', () => hideModal('privacyModal'));
    if ($('btnTogglePush')) $('btnTogglePush').addEventListener('click', togglePushConsent);
    if ($('btnTestPush')) $('btnTestPush').addEventListener('click', sendLocalTestNotification);
    if ($('btnExportData')) $('btnExportData').addEventListener('click', exportUserData);
    if ($('btnImportData') && $('importDataFileInput')) {
        $('btnImportData').addEventListener('click', () => $('importDataFileInput').click());
        $('importDataFileInput').addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            e.target.value = '';
            if (file) importUserDataFromFile(file);
        });
    }
    if ($('btnDeleteAllData')) $('btnDeleteAllData').addEventListener('click', deleteAllUserData);

    // Busca & Filtros Rápidos
    if ($('billSearchInput')) {
        $('billSearchInput').addEventListener('input', (e) => {
            state.searchQuery = e.target.value || '';
            if ($('btnClearSearch')) {
                $('btnClearSearch').style.display = state.searchQuery.length > 0 ? 'inline-flex' : 'none';
            }
            renderUI(state.currentBills, state.lastIncome, state.currentExtras);
        });
    }
    if ($('btnClearSearch')) {
        $('btnClearSearch').addEventListener('click', () => {
            state.searchQuery = '';
            if ($('billSearchInput')) {
                $('billSearchInput').value = '';
                $('billSearchInput').focus();
            }
            $('btnClearSearch').style.display = 'none';
            renderUI(state.currentBills, state.lastIncome, state.currentExtras);
        });
    }
    if ($('filterCategorySelect')) {
        $('filterCategorySelect').addEventListener('change', (e) => {
            state.categoryFilter = e.target.value || 'all';
            renderUI(state.currentBills, state.lastIncome, state.currentExtras);
        });
    }
    if ($('statusFilterPills')) {
        $('statusFilterPills').querySelectorAll('.filter-pill').forEach((btn) => {
            btn.addEventListener('click', () => {
                state.statusFilter = btn.dataset.statusFilter || 'all';
                syncFilterPillsUI();
                renderUI(state.currentBills, state.lastIncome, state.currentExtras);
            });
        });
    }
    if ($('btnResetFilters')) {
        $('btnResetFilters').addEventListener('click', resetBillFilters);
    }
    if ($('overdueAlertSummary')) {
        $('overdueAlertSummary').addEventListener('click', () => {
            const todayStr = getTodayDateString();
            const hasOverdue = state.currentBills.some((b) => getBillDueStatus(b, todayStr) === 'overdue');
            state.statusFilter = hasOverdue ? 'overdue' : 'pending';
            syncFilterPillsUI();
            renderUI(state.currentBills, state.lastIncome, state.currentExtras);
            const toolbar = $('listToolbar');
            if (toolbar && toolbar.scrollIntoView) {
                toolbar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        });
    }

    // Visibilidade & Conectividade
    let lastHiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            lastHiddenAt = Date.now();
            return;
        }
        if (document.visibilityState === 'visible' && state.userId) {
            updateSyncBannerUI();
            if (navigator.onLine) {
                flushPendingWritesWhenOnline();
                syncDevicePushSubscriptionSilently();
                syncCurrentMonthFromServer({ force: false, silent: true });
                if ('serviceWorker' in navigator) {
                    navigator.serviceWorker.getRegistration('/sw.js')
                        .then((reg) => { if (reg) return reg.update(); })
                        .catch(() => {});
                }
            }
            if (lastHiddenAt && Date.now() - lastHiddenAt > 30000) {
                lastHiddenAt = 0;
                startRealtime({ keepCurrentData: true });
                if (navigator.onLine) {
                    hydrateLedgerAndWarmCache({
                        force: true,
                        preferServer: true,
                        onProfileDoc: applyProfileData,
                        onFixedMap: () => renderUI(state.currentBills, state.lastIncome, state.currentExtras),
                        onServerMonthData: (data) => applyServerMonthDocs(state.currentMonth, data)
                    });
                }
            }
        }
    });

    window.addEventListener('focus', () => {
        if (state.userId && navigator.onLine) {
            syncCurrentMonthFromServer({ force: false, silent: true });
        }
    });

    window.addEventListener('pageshow', (e) => {
        if (e.persisted && state.userId) {
            startRealtime({ keepCurrentData: true });
            if (navigator.onLine) {
                syncCurrentMonthFromServer({ force: true, silent: true });
            }
            updateSyncBannerUI();
        }
    });

    window.addEventListener('offline', () => {
        updateSyncBannerUI();
    });

    window.addEventListener('online', () => {
        updateSyncBannerUI();
        if (state.userId) {
            flushPendingWritesWhenOnline();
            syncCurrentMonthFromServer({ force: true, silent: true });
            hydrateLedgerAndWarmCache({
                force: true,
                preferServer: true,
                onProfileDoc: applyProfileData,
                onFixedMap: () => renderUI(state.currentBills, state.lastIncome, state.currentExtras),
                onServerMonthData: (data) => applyServerMonthDocs(state.currentMonth, data)
            });
            ensureFixedBillsMaterialized().catch(() => {});
            syncDevicePushSubscriptionSilently();
        }
    });

    // Modo Desktop
    $('pcModeToggle').addEventListener('change', function () {
        applyPcMode(this.checked);
        try {
            localStorage.setItem(PC_MODE_KEY, this.checked ? '1' : '0');
        } catch {
            // Ignora indisponibilidade de localStorage
        }
    });

    // Modal de Título
    $('appTitle').addEventListener('click', openTitleModal);
    if ($('btnSaveTitle')) $('btnSaveTitle').addEventListener('click', saveTitleFromModal);
    if ($('btnCloseTitle')) $('btnCloseTitle').addEventListener('click', () => hideModal('titleModal'));
    if ($('titleModalInput')) {
        $('titleModalInput').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') saveTitleFromModal();
        });
    }

    // Modal de Categorias
    if ($('btnManageCategories')) {
        $('btnManageCategories').addEventListener('click', () => openCategoryModal('categoryInput'));
    }
    if ($('btnManageCategoriesEdit')) {
        $('btnManageCategoriesEdit').addEventListener('click', () => openCategoryModal('editCategory'));
    }
    if ($('btnAddCategory')) $('btnAddCategory').addEventListener('click', addCustomCategory);
    if ($('newCategoryInput')) {
        $('newCategoryInput').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') addCustomCategory();
        });
    }
    if ($('btnCloseCategories')) {
        $('btnCloseCategories').addEventListener('click', () => hideModal('categoryModal'));
    }

    // Renda Regular & Renda Extra
    $('btnSetIncome').addEventListener('click', showIncomeConfirm);
    $('confirmIncomeBtn').addEventListener('click', () => processIncome(true));
    $('cancelIncomeBtn').addEventListener('click', () => processIncome(false));
    $('btnEditIncome').addEventListener('click', () => {
        $('incomeDisplayContainer').style.display = 'none';
        $('incomeFormContainer').style.display = 'flex';
    });
    $('btnShowAddExtra').addEventListener('click', () => openExtraModal());
    $('btnSaveExtra').addEventListener('click', addExtraIncome);
    $('btnCloseExtra').addEventListener('click', () => hideModal('extraIncomeModal'));

    // Nova Despesa & Modal de Edição
    $('btnToggleExpenseForm').addEventListener('click', () => toggleExpenseForm());
    $('btnAddBill').addEventListener('click', addBill);

    const suggestEndDateFromStart = (startVal) => {
        if (!isValidDateString(startVal)) return '';
        const targetMonth = addMonthsToMonthKey(getMonthKeyFromDate(startVal), 11);
        return buildDateForMonth(targetMonth, getDayFromDate(startVal) || 1);
    };

    $('isFixed').addEventListener('change', function () {
        $('endDateWrap').style.display = this.checked ? 'flex' : 'none';
        if (this.checked) {
            const startVal = $('dateInput').value;
            if (isValidDateString(startVal) && (!$('endDateInput').value || $('endDateInput').value < startVal)) {
                $('endDateInput').value = suggestEndDateFromStart(startVal);
            }
        } else {
            $('endDateInput').value = '';
        }
    });

    $('dateInput').addEventListener('change', function () {
        if ($('isFixed').checked && isValidDateString(this.value)) {
            if (!$('endDateInput').value || $('endDateInput').value < this.value) {
                $('endDateInput').value = suggestEndDateFromStart(this.value);
            }
        }
    });

    $('editIsFixed').addEventListener('change', function () {
        $('editEndDateWrap').style.display = this.checked ? 'flex' : 'none';
        if (this.checked) {
            const startVal = $('editDate').value;
            if (isValidDateString(startVal) && (!$('editEndDateInput').value || $('editEndDateInput').value < startVal)) {
                $('editEndDateInput').value = suggestEndDateFromStart(startVal);
            }
        } else {
            $('editEndDateInput').value = '';
        }
    });

    $('editDate').addEventListener('change', function () {
        if ($('editIsFixed').checked && isValidDateString(this.value)) {
            if ($('editEndDateInput').value && $('editEndDateInput').value < this.value) {
                $('editEndDateInput').value = this.value;
            }
        }
    });

    $('btnSaveEdit').addEventListener('click', saveEdit);
    $('btnCloseEdit').addEventListener('click', closeEditModal);

    // Fechar modais ao clicar no fundo
    document.querySelectorAll('.modal-overlay').forEach((modal) => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) modal.classList.remove('active');
        });
    });
}

function init() {
    syncCategorySelects();
    initPcMode();
    bindEvents();
    bindKeyboardShortcuts();
    initPrivacyVisualMode();
    registerOfflineServiceWorker();
    if (window.lucide) lucide.createIcons();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
