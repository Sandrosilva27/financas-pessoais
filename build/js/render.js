/* ========================================
   Controle Financeiro - Rendering, Filters & Chart
   ======================================== */

import { persistenceState, getCategoryColor } from './config.js';
import {
    getTodayDateString,
    getBillDueStatus,
    getDaysOverdue,
    isValidDateString,
    getMonthKeyFromDate,
    listMonthKeysBetween,
    normalizeBillDoc,
    escapeHtml,
    formatCurrency,
    formatDate
} from './utils.js';
import { $, state, getBillsCollection } from './state.js';
import { getQuerySmart, computeAccumulatedFromLedger } from './offline.js';

export async function refreshFixedInstallmentIndex() {
    if (!state.userId) return;
    try {
        const query = getBillsCollection().where('isFixed', '==', true);
        let snap;
        if (persistenceState.enabled && state.ledgerHydratedForUid === state.userId) {
            snap = await query.get({ source: 'cache' }).catch(() => getQuerySmart(query));
        } else {
            snap = await getQuerySmart(query);
        }

        const map = new Map();
        snap.docs.forEach((doc) => {
            const bill = normalizeBillDoc(doc, state.currentMonth);
            const groupId = bill.originalGroupId || bill.id;
            if (!map.has(groupId)) map.set(groupId, new Set());
            map.get(groupId).add(bill.month);
        });

        const normalizedMap = new Map();
        for (const [groupId, monthsSet] of map.entries()) {
            normalizedMap.set(groupId, Array.from(monthsSet).sort());
        }
        state.fixedInstallmentMeta = normalizedMap;
        if (state.userId) {
            renderUI(state.currentBills, state.lastIncome, state.currentExtras);
        }
    } catch (err) {
        console.warn('Falha ao indexar parcelas fixas:', err);
    }
}

export function getInstallmentLabel(bill) {
    if (!bill.isFixed) return '';
    const groupId = bill.originalGroupId || bill.id;
    const months = state.fixedInstallmentMeta.get(groupId);
    if (months && months.length > 0) {
        const idx = months.indexOf(bill.month);
        if (idx !== -1) {
            return `Parcela ${idx + 1}/${months.length}`;
        }
    }
    if (isValidDateString(bill.endDate) && bill.endDate >= bill.date) {
        const remaining = listMonthKeysBetween(bill.month, getMonthKeyFromDate(bill.endDate)).length;
        if (remaining === 1 && !bill.originalGroupId) {
            return 'Parcela 1/1';
        }
    }
    return 'Fixa';
}

export function hasActiveBillFilters() {
    return (
        state.statusFilter !== 'all' ||
        state.categoryFilter !== 'all' ||
        state.searchQuery.trim().length > 0
    );
}

export function syncFilterPillsUI(counts = null) {
    const container = $('statusFilterPills');
    if (container) {
        container.querySelectorAll('.filter-pill').forEach((btn) => {
            const isActive = btn.dataset.statusFilter === state.statusFilter;
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        });
    }
    if (counts) {
        if ($('countAll')) $('countAll').textContent = String(counts.all);
        if ($('countPending')) $('countPending').textContent = String(counts.pending);
        if ($('countPaid')) $('countPaid').textContent = String(counts.paid);
        if ($('countOverdue')) {
            $('countOverdue').textContent = String(counts.overdue);
            const overduePill = container ? container.querySelector('[data-status-filter="overdue"]') : null;
            if (overduePill) overduePill.classList.toggle('has-items', counts.overdue > 0);
        }
    }
}

export function resetBillFilters() {
    state.statusFilter = 'all';
    state.categoryFilter = 'all';
    state.searchQuery = '';
    if ($('billSearchInput')) $('billSearchInput').value = '';
    if ($('btnClearSearch')) $('btnClearSearch').style.display = 'none';
    if ($('filterCategorySelect')) $('filterCategorySelect').value = 'all';
    syncFilterPillsUI();
    renderUI(state.currentBills, state.lastIncome, state.currentExtras);
}

export function renderUI(bills, income, extras = []) {
    const list = $('list');
    if (!list) return;
    const fragment = document.createDocumentFragment();
    const todayStr = getTodayDateString();

    let spent = 0;
    let paidTotal = 0;
    let unpaidTotal = 0;
    let paidCount = 0;
    let pendingCount = 0;
    let overdueCount = 0;
    let dueTodayCount = 0;
    const categories = {};

    const sortedAll = [...bills].sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));

    sortedAll.forEach((bill) => {
        spent += bill.value;
        categories[bill.category] = (categories[bill.category] || 0) + bill.value;
        const dueStatus = getBillDueStatus(bill, todayStr);
        if (dueStatus === 'paid') {
            paidTotal += bill.value;
            paidCount++;
        } else {
            unpaidTotal += bill.value;
            pendingCount++;
            if (dueStatus === 'overdue') overdueCount++;
            if (dueStatus === 'due_today') dueTodayCount++;
        }
    });

    syncFilterPillsUI({
        all: sortedAll.length,
        pending: pendingCount,
        paid: paidCount,
        overdue: overdueCount
    });

    const normalizedQuery = state.searchQuery.trim().toLowerCase();
    const filteredBills = sortedAll.filter((bill) => {
        const dueStatus = getBillDueStatus(bill, todayStr);
        if (state.statusFilter === 'pending' && bill.paid) return false;
        if (state.statusFilter === 'paid' && !bill.paid) return false;
        if (state.statusFilter === 'overdue' && dueStatus !== 'overdue') return false;
        if (state.categoryFilter !== 'all' && bill.category !== state.categoryFilter) return false;
        if (normalizedQuery) {
            const haystack = `${bill.name} ${bill.category} ${formatDate(bill.date)}`.toLowerCase();
            if (!haystack.includes(normalizedQuery)) return false;
        }
        return true;
    });

    filteredBills.forEach((bill, index) => {
        const dueStatus = getBillDueStatus(bill, todayStr);
        const cardClasses = ['card'];
        if (dueStatus === 'paid') cardClasses.push('paga');
        else if (dueStatus === 'overdue') cardClasses.push('vencida');
        else if (dueStatus === 'due_today') cardClasses.push('vence-hoje');

        const card = document.createElement('div');
        card.className = cardClasses.join(' ');
        card.style.animationDelay = `${Math.min(index, 12) * 0.035}s`;

        const catColor = getCategoryColor(bill.category);

        let statusBadgeHtml = '';
        if (dueStatus === 'overdue') {
            const daysLate = getDaysOverdue(bill.date, todayStr);
            const lateLabel = daysLate === 1 ? 'Vencida ontem' : `Vencida há ${daysLate}d`;
            statusBadgeHtml = `<span class="status-badge badge-overdue"><i data-lucide="alert-circle"></i>${lateLabel}</span>`;
        } else if (dueStatus === 'due_today') {
            statusBadgeHtml = `<span class="status-badge badge-due-today"><i data-lucide="clock"></i>Vence hoje</span>`;
        } else if (dueStatus === 'paid') {
            statusBadgeHtml = `<span class="status-badge badge-paid"><i data-lucide="check"></i>Paga</span>`;
        }

        let installmentBadgeHtml = '';
        if (bill.isFixed) {
            const instLabel = getInstallmentLabel(bill);
            installmentBadgeHtml = `<span class="status-badge badge-installment"><i data-lucide="repeat"></i>${escapeHtml(instLabel)}</span>`;
        }

        card.innerHTML = `
            <div class="card-header">
                <span class="card-name">${escapeHtml(bill.name)}</span>
                <span class="card-category">
                    <span class="category-dot" style="background:${catColor}"></span>
                    ${escapeHtml(bill.category)}
                </span>
            </div>
            <div class="card-value">${formatCurrency(bill.value)}</div>
            <div class="card-meta-row">
                <span class="card-date">${formatDate(bill.date)}${bill.pendingSync ? ' <span class="pending-sync-tag">· Aguardando sync</span>' : ''}</span>
                ${statusBadgeHtml}
                ${installmentBadgeHtml}
            </div>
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

    // Extra Income & Balance Calculation
    const totalExtras = extras.reduce((sum, e) => sum + e.value, 0);
    const totalEarnings = income + totalExtras;
    const balance = totalEarnings - spent;

    const balanceEl = $('balance');
    balanceEl.textContent = formatCurrency(balance);
    balanceEl.classList.toggle('negative', balance < 0);

    $('incomeDisplay').textContent = formatCurrency(totalEarnings);
    $('incomeDisplay').parentElement.title = `Renda Regular: ${formatCurrency(income)} | Extra: ${formatCurrency(totalExtras)}`;
    $('expenseDisplay').textContent = formatCurrency(spent);

    if (state.ledgerReady) {
        state.accumulatedBalance = computeAccumulatedFromLedger(state.currentMonth);
        $('accumulatedDisplay').textContent = formatCurrency(state.accumulatedBalance);
    } else {
        $('accumulatedDisplay').textContent = '...';
    }

    // Payment Breakdown (Pago vs. Falta Pagar)
    if ($('paidDisplay')) $('paidDisplay').textContent = formatCurrency(paidTotal);
    if ($('unpaidDisplay')) $('unpaidDisplay').textContent = formatCurrency(unpaidTotal);
    if ($('unpaidStatWrap')) {
        $('unpaidStatWrap').classList.toggle('has-overdue', overdueCount > 0);
    }

    const pctPaid = spent > 0
        ? Math.min(100, Math.round((paidTotal / spent) * 100))
        : (sortedAll.length > 0 ? Math.round((paidCount / sortedAll.length) * 100) : 0);

    if ($('paidProgressBar')) {
        $('paidProgressBar').style.width = `${pctPaid}%`;
    }
    if ($('paidProgressLabel')) {
        if (sortedAll.length === 0) {
            $('paidProgressLabel').textContent = 'Nenhuma despesa lançada neste mês';
        } else if (paidCount === sortedAll.length) {
            $('paidProgressLabel').textContent = 'Todas as despesas do mês estão quitadas!';
        } else {
            $('paidProgressLabel').textContent = `${paidCount} de ${sortedAll.length} paga(s) · ${pctPaid}% quitado`;
        }
    }

    const overdueSummaryEl = $('overdueAlertSummary');
    if (overdueSummaryEl) {
        if (overdueCount > 0) {
            overdueSummaryEl.style.display = 'inline-flex';
            overdueSummaryEl.textContent = `${overdueCount} ${overdueCount === 1 ? 'vencida' : 'vencidas'}`;
            overdueSummaryEl.title = 'Clique para filtrar apenas as contas vencidas';
        } else if (dueTodayCount > 0) {
            overdueSummaryEl.style.display = 'inline-flex';
            overdueSummaryEl.textContent = `${dueTodayCount} ${dueTodayCount === 1 ? 'vence hoje' : 'vencem hoje'}`;
            overdueSummaryEl.title = 'Clique para filtrar contas pendentes';
        } else {
            overdueSummaryEl.style.display = 'none';
        }
    }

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
                    <span class="extra-name">${escapeHtml(extra.name)}${extra.pendingSync ? ' <span class="pending-sync-tag" style="font-size:0.7rem;">· Aguardando sync</span>' : ''}</span>
                    <span class="extra-value">+ ${formatCurrency(extra.value)}</span>
                </div>
                <div class="extra-actions">
                    <button class="btn-edit-extra" data-extra-action="edit" data-id="${escapeHtml(extra.id)}" data-name="${escapeHtml(extra.name)}" data-value="${extra.value}" data-date="${escapeHtml(extra.date || '')}" title="Editar Entrada">
                        <i data-lucide="edit-3"></i>
                    </button>
                    <button class="btn-delete-extra" data-extra-action="remove" data-id="${escapeHtml(extra.id)}" data-month="${escapeHtml(extra.month || '')}" title="Excluir Entrada">
                        <i data-lucide="trash-2"></i>
                    </button>
                </div>
            `;
            extrasList.appendChild(div);
        });
    }

    // Bill count & Toolbar visibility
    const filtering = hasActiveBillFilters();
    if ($('listToolbar')) {
        $('listToolbar').style.display = sortedAll.length > 0 || filtering ? 'flex' : 'none';
    }
    $('billCount').textContent = filtering
        ? `Exibindo ${filteredBills.length} de ${sortedAll.length}`
        : `${sortedAll.length} ${sortedAll.length === 1 ? 'item' : 'itens'}`;

    // Empty state
    const emptyStateEl = $('emptyState');
    const emptyTextEl = $('emptyStateText');
    const resetBtn = $('btnResetFilters');
    if (filteredBills.length === 0) {
        emptyStateEl.style.display = 'block';
        if (sortedAll.length > 0 && filtering) {
            if (emptyTextEl) emptyTextEl.textContent = 'Nenhuma despesa encontrada para este filtro';
            if (resetBtn) resetBtn.style.display = 'inline-block';
        } else {
            if (emptyTextEl) emptyTextEl.textContent = 'Nenhuma despesa neste mês';
            if (resetBtn) resetBtn.style.display = 'none';
        }
    } else {
        emptyStateEl.style.display = 'none';
    }

    updateChart(categories);
    if (window.lucide) {
        lucide.createIcons({ root: list });
        lucide.createIcons({ root: extrasList });
    }
}

export function updateChart(data) {
    const canvas = $('chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const labels = Object.keys(data);
    const values = Object.values(data);
    const colors = labels.map((l) => getCategoryColor(l));

    const legendEl = $('chartLegend');
    if (labels.length === 0) {
        legendEl.innerHTML = '';
        if (state.chart) {
            state.chart.destroy();
            state.chart = null;
        }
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
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            title: (items) => {
                                if (!items || !items.length) return '';
                                return items[0].label || '';
                            },
                            label: (context) => {
                                if (document.body.classList.contains('hide-values')) {
                                    return ' Valor oculto (Alt+P)';
                                }
                                return ` ${formatCurrency(Number(context.raw) || 0)}`;
                            }
                        }
                    }
                },
                cutout: '72%',
                animation: { duration: 600 }
            }
        });
    }
}
