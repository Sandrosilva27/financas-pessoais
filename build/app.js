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
    const messaging = firebase.messaging();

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
        showExpenseForm: false,
        fixedBillsSyncPromise: null,
        currentMonth: getCurrentMonthKey()
    };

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
        const div = document.createElement('div');
        div.textContent = String(value ?? '');
        return div.innerHTML;
    }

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

            await getUserRef().set({ pushSubscription: JSON.stringify(subscription) }, { merge: true });
        } catch (err) {
            console.warn('Erro ao configurar notificações Push:', err.message);
        }
    }

    messaging.onMessage((payload) => {
        if (payload.notification) {
            showToast(`${payload.notification.title}: ${payload.notification.body}`, 'info');
        }
    });

    // ==========================================
    //  AUTH
    // ==========================================

    function showLoginScreen() {
        stopRealtime();
        $('login-screen').style.display = 'flex';
        $('app').style.display = 'none';
    }

    function showAppScreen() {
        $('login-screen').style.display = 'none';
        $('app').style.display = 'block';
        loadTitle();
        startRealtime();
        setupNotifications();
    }

    async function handleLogin() {
        const email = $('loginEmail').value.trim();
        const pass = $('loginPass').value;

        if (!email || !pass) {
            showToast('Preencha e-mail e senha.', 'warning');
            return;
        }

        showLoading();
        try {
            await auth.signInWithEmailAndPassword(email, pass);
            showToast('Login realizado com sucesso!', 'success');
        } catch (err) {
            const messages = {
                'auth/user-not-found': 'Usuário não encontrado. O acesso é restrito.',
                'auth/wrong-password': 'Senha incorreta.',
                'auth/invalid-email': 'E-mail inválido.',
                'auth/too-many-requests': 'Muitas tentativas. Tente novamente mais tarde.',
                'auth/invalid-credential': 'Credenciais inválidas.'
            };
            showToast(messages[err.code] || 'Erro ao fazer login.', 'error');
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
            showAppScreen();
        } else {
            state.userId = null;
            showLoginScreen();
        }
    });

    // ==========================================
    //  REALTIME LISTENERS
    // ==========================================

    function stopRealtime() {
        if (state.unsubIncome) { state.unsubIncome(); state.unsubIncome = null; }
        if (state.unsubBills) { state.unsubBills(); state.unsubBills = null; }
        if (state.unsubExtras) { state.unsubExtras(); state.unsubExtras = null; }
    }

    async function startRealtime() {
        if (!state.userId) return;

        stopRealtime();
        state.lastIncome = 0;
        state.currentBills = [];
        state.currentExtras = [];

        const requestedMonth = state.currentMonth;

        let incomeLoaded = false;
        let billsLoaded = false;
        let extrasLoaded = false;

        const triggerRender = async () => {
            if (incomeLoaded && billsLoaded && extrasLoaded) {
                state.accumulatedBalance = await calculateAccumulatedBalance();
                if (state.currentMonth !== requestedMonth) return;
                renderUI(state.currentBills, state.lastIncome, state.currentExtras);
            }
        };

        state.unsubIncome = getUserRef().collection('income').doc(requestedMonth)
            .onSnapshot((doc) => {
                if (state.currentMonth !== requestedMonth) return;
                state.lastIncome = doc.exists ? (Number(doc.data().value) || 0) : 0;
                incomeLoaded = true;
                triggerRender();
            });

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
                extrasLoaded = true;
                triggerRender();
            });

        state.unsubBills = getBillsCollection()
            .where('month', '==', requestedMonth)
            .onSnapshot(async (snapshot) => {
                if (state.currentMonth !== requestedMonth) return;
                await ensureFixedBillsMaterialized();
                if (state.currentMonth !== requestedMonth) return;
                state.currentBills = snapshot.docs.map(normalizeBillDoc);
                billsLoaded = true;
                triggerRender();
            });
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
                    <button class="btn-act btn-edit" data-action="edit" data-id="${escapeHtml(bill.id)}" data-name="${escapeHtml(bill.name)}" data-value="${bill.value}" data-date="${escapeHtml(bill.date)}" data-category="${escapeHtml(bill.category)}" data-isfixed="${bill.isFixed}" data-enddate="${bill.endDate || ''}" data-original="${bill.originalGroupId || ''}">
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
        $('accumulatedDisplay').textContent = formatCurrency(accumulated);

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
                    <button class="btn-delete-extra" data-id="${escapeHtml(extra.id)}" title="Excluir Entrada">
                        <i data-lucide="trash-2"></i>
                    </button>
                `;
                extrasList.appendChild(div);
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
        lucide.createIcons();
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

        if (!name || !value || !date) {
            showToast('Preencha todos os campos obrigatórios.', 'warning');
            return;
        }
        if (isFixed && !endDate) {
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
        if (!value || value <= 0) {
            showToast('Informe um valor de renda válido.', 'warning');
            return;
        }
        showModal('incomeModal');
    }

    async function processIncome(isFixed) {
        const value = Number($('incomeInput').value);
        hideModal('incomeModal');

        if (!value || value <= 0) return;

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
                showToast(`Renda definida para ${months.length} meses.`, 'success');
            } else {
                await getUserRef().collection('income').doc(state.currentMonth).set({ value });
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

    function openExtraModal() {
        $('extraNameInput').value = '';
        $('extraValueInput').value = '';
        
        // Define data padrão de hoje (fuso local YYYY-MM-DD)
        const now = new Date();
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const d = String(now.getDate()).padStart(2, '0');
        $('extraDateInput').value = `${y}-${m}-${d}`;
        
        showModal('extraIncomeModal');
    }

    async function addExtraIncome() {
        const name = $('extraNameInput').value.trim();
        const value = Number($('extraValueInput').value);
        const date = $('extraDateInput').value;

        if (!value || !date) {
            showToast('Preencha o valor e a data.', 'warning');
            return;
        }

        showLoading();
        try {
            await getUserRef().collection('extras').add({
                name: name || 'Renda Extra',
                value: value,
                date: date,
                month: getMonthKeyFromDate(date)
            });
            hideModal('extraIncomeModal');
            showToast('Entrada adicionada com sucesso!', 'success');
        } catch (err) {
            console.error('Erro ao adicionar renda extra:', err);
            showToast('Erro ao cadastrar renda extra.', 'error');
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

        if (!name || !value || !date) {
            showToast('Preencha todos os campos obrigatórios.', 'warning');
            return;
        }

        if (isFixed && !endDate) {
            showToast('Informe a data final da conta fixa.', 'warning');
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

        const trimmed = title.trim();
        getUserRef().collection('settings').doc('profile').set({ appTitle: trimmed }, { merge: true })
            .then(() => {
                $('titleText').textContent = trimmed;
                showToast('Nome atualizado!', 'success');
            })
            .catch(() => showToast('Erro ao salvar nome.', 'error'));
    }

    // ==========================================
    //  EVENT BINDINGS
    // ==========================================

    function bindEvents() {
        // Month picker
        const picker = $('monthPicker');
        picker.value = state.currentMonth;
        picker.addEventListener('change', (e) => {
            state.currentMonth = e.target.value;
            startRealtime();
        });

        // Login
        $('btnLogin').addEventListener('click', handleLogin);
        $('loginPass').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') handleLogin();
        });

        // Logout
        $('btnLogout').addEventListener('click', logout);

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
        $('btnShowAddExtra').addEventListener('click', openExtraModal);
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
        lucide.createIcons();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
