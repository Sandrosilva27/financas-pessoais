/* ========================================
   Controle Financeiro - Bills, Income & Extras CRUD
   ======================================== */

import { db, MAX_FIXED_MONTHS, MAX_TEXT_LENGTH } from './config.js';
import {
    isValidDateString,
    getMonthKeyFromDate,
    getDayFromDate,
    addMonthsToMonthKey,
    listMonthKeysBetween,
    buildDateForMonth,
    listInstallments,
    buildFixedBillDocId,
    createBillPayload,
    normalizeBillDoc,
    isPositiveFinite
} from './utils.js';
import { $, state, getUserRef, getBillsCollection } from './state.js';
import {
    showToast,
    showLoading,
    hideLoading,
    showConfirm,
    askFixedScopeChoice,
    showModal,
    hideModal
} from './ui.js';
import {
    getDocSmart,
    getQuerySmart,
    runFirestoreWrite,
    commitBatchOperations,
    setLedgerMonthSlice,
    refreshLedgerForMonths,
    updateSyncBannerUI
} from './offline.js';
import { syncCategorySelects } from './categories.js';
import { refreshFixedInstallmentIndex, renderUI } from './render.js';

// ---- Immediate Optimistic UI State Sync ----

const toggleCooldownMap = new Map();

function applyLocalBillOperations(operations, { trackOptimistic = true } = {}) {
    if (!Array.isArray(operations) || operations.length === 0) return null;

    if (state.renderFrameId) {
        cancelAnimationFrame(state.renderFrameId);
        state.renderFrameId = null;
    }

    const billsMap = new Map(state.currentBills.map((b) => [b.id, { ...b }]));
    const token = ++state.optimisticOpSeq;
    const now = Date.now();

    operations.forEach((op) => {
        const docId = op.id || (op.ref && op.ref.id) || null;
        if (!docId) return;

        if (op.type === 'delete') {
            billsMap.delete(docId);
            if (trackOptimistic) {
                state.optimisticBillOps.set(docId, {
                    token,
                    type: 'delete',
                    data: null,
                    month: null,
                    updatedAt: now,
                    settledAt: null,
                    queuedOffline: false
                });
            }
            return;
        }

        if (op.type === 'update') {
            const existing = billsMap.get(docId);
            if (existing) {
                const updated = { ...existing, ...op.data, pendingSync: !navigator.onLine };
                if (updated.month && updated.month !== state.currentMonth) {
                    billsMap.delete(docId);
                } else {
                    billsMap.set(docId, updated);
                }
            }
            if (trackOptimistic) {
                const prevEntry = state.optimisticBillOps.get(docId);
                const mergedData = prevEntry && prevEntry.type !== 'delete'
                    ? { ...(prevEntry.data || {}), ...(op.data || {}) }
                    : { ...(op.data || {}) };
                const nextType = prevEntry && prevEntry.type === 'set' ? 'set' : 'update';
                const nextMonth = mergedData.month || (existing ? existing.month : (prevEntry ? prevEntry.month : state.currentMonth));
                state.optimisticBillOps.set(docId, {
                    token,
                    type: nextType,
                    data: mergedData,
                    month: nextMonth,
                    updatedAt: now,
                    settledAt: null,
                    queuedOffline: false
                });
            }
            return;
        }

        const d = op.data || {};
        const month = d.month || (isValidDateString(d.date) ? getMonthKeyFromDate(d.date) : state.currentMonth);
        const normalizedDate = isValidDateString(d.date) ? d.date : `${month}-01`;
        if (month !== state.currentMonth) {
            billsMap.delete(docId);
        } else {
            billsMap.set(docId, {
                id: docId,
                name: d.name || '',
                value: Number(d.value) || 0,
                category: d.category || 'Outros',
                paid: Boolean(d.paid),
                isFixed: Boolean(d.isFixed),
                originalGroupId: d.originalGroupId || null,
                month,
                date: normalizedDate,
                endDate: d.endDate || null,
                pendingSync: !navigator.onLine
            });
        }
        if (trackOptimistic) {
            state.optimisticBillOps.set(docId, {
                token,
                type: 'set',
                data: { ...d, month, date: normalizedDate },
                month,
                updatedAt: now,
                settledAt: null,
                queuedOffline: false
            });
        }
    });

    state.currentBills = Array.from(billsMap.values());
    const billsSum = state.currentBills.reduce((s, b) => s + b.value, 0);
    setLedgerMonthSlice(state.currentMonth, { bills: billsSum });
    syncCategorySelects();
    renderUI(state.currentBills, state.lastIncome, state.currentExtras);
    updateSyncBannerUI();
    return token;
}

function getOperationDocIds(operations) {
    return (operations || [])
        .map((op) => op.id || (op.ref && op.ref.id) || null)
        .filter(Boolean);
}

function markOptimisticBillsSettled(docIds, token, { queuedOffline = false } = {}) {
    if (!token || !Array.isArray(docIds) || docIds.length === 0) return;
    const settledAt = Date.now();
    docIds.forEach((docId) => {
        const entry = state.optimisticBillOps.get(docId);
        if (entry && entry.token === token) {
            entry.settledAt = settledAt;
            entry.queuedOffline = Boolean(queuedOffline);
        }
    });

    if (!queuedOffline) {
        const idSet = new Set(docIds);
        let clearedPendingInMemory = false;
        state.currentBills = state.currentBills.map((bill) => {
            if (idSet.has(bill.id) && bill.pendingSync) {
                clearedPendingInMemory = true;
                return { ...bill, pendingSync: false };
            }
            return bill;
        });
        if (clearedPendingInMemory) {
            renderUI(state.currentBills, state.lastIncome, state.currentExtras);
        }
        updateSyncBannerUI();
    }
}

function revertOptimisticBills(docIds, token) {
    if (!Array.isArray(docIds) || docIds.length === 0) return;
    docIds.forEach((docId) => {
        const entry = state.optimisticBillOps.get(docId);
        if (entry && (!token || entry.token === token)) {
            state.optimisticBillOps.delete(docId);
        }
    });
}

function snapshotSatisfiesOptimistic(snapshotBill, entry, monthKey) {
    if (entry.type === 'delete') {
        return !snapshotBill;
    }

    const d = entry.data || {};
    if (entry.type === 'update') {
        if (!snapshotBill) {
            return Boolean(d.month && d.month !== monthKey);
        }
        return Object.keys(d).every((key) => {
            if (key === 'paid' || key === 'isFixed') {
                return Boolean(snapshotBill[key]) === Boolean(d[key]);
            }
            if (key === 'value') {
                return Number(snapshotBill.value) === Number(d.value);
            }
            if (key === 'endDate' || key === 'originalGroupId') {
                return (snapshotBill[key] || null) === (d[key] || null);
            }
            return snapshotBill[key] === d[key];
        });
    }

    const targetMonth = entry.month || d.month || monthKey;
    if (targetMonth !== monthKey) {
        return !snapshotBill;
    }
    if (!snapshotBill) return false;
    return (
        snapshotBill.name === (d.name || '') &&
        Number(snapshotBill.value) === (Number(d.value) || 0) &&
        snapshotBill.category === (d.category || 'Outros') &&
        Boolean(snapshotBill.paid) === Boolean(d.paid) &&
        Boolean(snapshotBill.isFixed) === Boolean(d.isFixed) &&
        snapshotBill.month === targetMonth &&
        snapshotBill.date === (isValidDateString(d.date) ? d.date : `${targetMonth}-01`) &&
        (snapshotBill.endDate || null) === (d.endDate || null) &&
        (snapshotBill.originalGroupId || null) === (d.originalGroupId || null)
    );
}

export function mergeOptimisticBillsWithSnapshot(snapshotBills, monthKey) {
    const billsMap = new Map((snapshotBills || []).map((b) => [b.id, { ...b }]));
    const now = Date.now();

    for (const [docId, entry] of Array.from(state.optimisticBillOps.entries())) {
        const snapshotBill = billsMap.get(docId);

        if (snapshotSatisfiesOptimistic(snapshotBill, entry, monthKey)) {
            state.optimisticBillOps.delete(docId);
            continue;
        }

        const settledExpired = Boolean(entry.settledAt) && !entry.queuedOffline && (now - entry.settledAt > 12000);
        const unsettledExpired = !entry.settledAt && navigator.onLine && !entry.queuedOffline && (now - entry.updatedAt > 60000);
        if (settledExpired || unsettledExpired) {
            state.optimisticBillOps.delete(docId);
            continue;
        }

        if (entry.type === 'delete') {
            billsMap.delete(docId);
            continue;
        }

        if (entry.type === 'update') {
            if (snapshotBill) {
                const updated = {
                    ...snapshotBill,
                    ...(entry.data || {}),
                    pendingSync: snapshotBill.pendingSync || Boolean(entry.queuedOffline) || !entry.settledAt
                };
                if (updated.month && updated.month !== monthKey) {
                    billsMap.delete(docId);
                } else {
                    billsMap.set(docId, updated);
                }
            }
            continue;
        }

        const d = entry.data || {};
        const targetMonth = entry.month || d.month || monthKey;
        if (targetMonth !== monthKey) {
            billsMap.delete(docId);
        } else {
            billsMap.set(docId, {
                id: docId,
                name: d.name || '',
                value: Number(d.value) || 0,
                category: d.category || 'Outros',
                paid: Boolean(d.paid),
                isFixed: Boolean(d.isFixed),
                originalGroupId: d.originalGroupId || null,
                month: targetMonth,
                date: isValidDateString(d.date) ? d.date : `${targetMonth}-01`,
                endDate: d.endDate || null,
                pendingSync: Boolean(snapshotBill && snapshotBill.pendingSync) || Boolean(entry.queuedOffline) || !entry.settledAt
            });
        }
    }

    return Array.from(billsMap.values());
}

// ---- Legacy Fixed Bills Materialization ----

export async function materializeLegacyFixedBills() {
    const billsRef = getBillsCollection();
    const snap = await billsRef.where('isFixed', '==', true).get();
    const legacyDocs = snap.docs.filter((doc) => !doc.data().originalGroupId);

    if (!legacyDocs.length) return;

    const operations = [];
    const affectedMonths = new Set();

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
        affectedMonths.add(seedMonth);

        if (endDate < normalizedStartDate) return;

        listInstallments(normalizedStartDate, endDate, seedMonth).forEach((installment) => {
            if (installment.month === seedMonth) return;
            affectedMonths.add(installment.month);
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

    await refreshLedgerForMonths(affectedMonths);
}

export function ensureFixedBillsMaterialized() {
    if (!state.fixedBillsSyncPromise) {
        state.fixedBillsSyncPromise = materializeLegacyFixedBills()
            .then(() => refreshFixedInstallmentIndex())
            .catch((err) => {
                state.fixedBillsSyncPromise = null;
                console.error('Erro ao materializar contas fixas:', err);
                throw err;
            });
    }
    return state.fixedBillsSyncPromise;
}

// ---- Bill CRUD ----

export async function addBill() {
    const name = $('nameInput').value.trim();
    const value = Number($('valueInput').value);
    const date = $('dateInput').value;
    const category = $('categoryInput').value;
    const isFixed = $('isFixed').checked;
    let endDate = $('endDateInput').value;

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
        if (getMonthKeyFromDate(endDate) === getMonthKeyFromDate(date)) {
            endDate = date;
        } else {
            showToast('A data final precisa ser maior ou igual à data inicial.', 'warning');
            return;
        }
    }

    showLoading();
    let opToken = null;
    let opDocIds = [];
    try {
        const billsRef = getBillsCollection();
        const touchedMonths = new Set();

        if (isFixed) {
            const originalGroupId = billsRef.doc().id;
            const installments = listInstallments(date, endDate);
            if (installments.length > MAX_FIXED_MONTHS) {
                showToast(`Limite máximo de ${MAX_FIXED_MONTHS} meses por conta fixa.`, 'warning');
                return;
            }
            const ops = [];

            installments.forEach((inst) => {
                if (touchedMonths.has(inst.month)) return;
                touchedMonths.add(inst.month);
                ops.push({
                    type: 'set',
                    ref: billsRef.doc(buildFixedBillDocId(originalGroupId, inst.month)),
                    data: createBillPayload({ name, value, category, paid: false, isFixed: true, originalGroupId, month: inst.month, date: inst.date, endDate })
                });
            });

            state.fixedInstallmentMeta.set(originalGroupId, Array.from(touchedMonths).sort());
            opDocIds = getOperationDocIds(ops);
            opToken = applyLocalBillOperations(ops);

            const { queuedOffline } = await commitBatchOperations(ops);
            markOptimisticBillsSettled(opDocIds, opToken, { queuedOffline });
            refreshFixedInstallmentIndex();
            showToast(
                queuedOffline
                    ? `Conta fixa salva no aparelho (${installments.length} parcelas — sincronizará ao conectar)!`
                    : `Conta fixa criada (${installments.length} parcelas).`,
                'success'
            );
        } else {
            const newDocRef = billsRef.doc();
            const targetMonth = getMonthKeyFromDate(date);
            touchedMonths.add(targetMonth);
            const payload = createBillPayload({
                name,
                value,
                category,
                paid: false,
                isFixed: false,
                originalGroupId: null,
                month: targetMonth,
                date,
                endDate: null
            });

            const ops = [{ type: 'set', ref: newDocRef, data: payload }];
            opDocIds = getOperationDocIds(ops);
            opToken = applyLocalBillOperations(ops);

            const { queuedOffline } = await runFirestoreWrite(() => newDocRef.set(payload));
            markOptimisticBillsSettled(opDocIds, opToken, { queuedOffline });
            showToast(
                queuedOffline ? 'Despesa salva no aparelho (sincronizará ao conectar)!' : 'Despesa adicionada!',
                'success'
            );
        }

        await refreshLedgerForMonths(touchedMonths);
        clearBillForm();
        toggleExpenseForm(false);
    } catch (err) {
        revertOptimisticBills(opDocIds, opToken);
        console.error('Erro ao adicionar:', err);
        showToast('Erro ao adicionar despesa.', 'error');
    } finally {
        hideLoading();
    }
}

export async function toggleBill(id, fallbackCurrentPaid) {
    if (!id) return;

    const now = Date.now();
    const lastClick = toggleCooldownMap.get(id) || 0;
    if (now - lastClick < 350) return;
    toggleCooldownMap.set(id, now);

    const liveBill = state.currentBills.find((b) => b.id === id);
    const currentPaid = liveBill ? Boolean(liveBill.paid) : Boolean(fallbackCurrentPaid);
    const nextPaid = !currentPaid;
    const billRef = getBillsCollection().doc(id);

    // Atualização otimista instantânea na tela
    const opToken = applyLocalBillOperations([{ type: 'update', id, ref: billRef, data: { paid: nextPaid } }]);

    try {
        const { queuedOffline } = await runFirestoreWrite(async () => {
            try {
                return await billRef.update({ paid: nextPaid });
            } catch (writeErr) {
                if (
                    writeErr &&
                    writeErr.code === 'permission-denied' &&
                    liveBill &&
                    liveBill.name &&
                    isPositiveFinite(Number(liveBill.value)) &&
                    isValidDateString(liveBill.date)
                ) {
                    const fallbackPayload = createBillPayload({
                        name: liveBill.name,
                        value: Number(liveBill.value),
                        category: liveBill.category || 'Outros',
                        paid: nextPaid,
                        isFixed: Boolean(liveBill.isFixed),
                        originalGroupId: liveBill.originalGroupId || null,
                        month: liveBill.month || getMonthKeyFromDate(liveBill.date),
                        date: liveBill.date,
                        endDate: liveBill.endDate || null
                    });
                    return await billRef.set(fallbackPayload);
                }
                throw writeErr;
            }
        });
        markOptimisticBillsSettled([id], opToken, { queuedOffline });
        const baseMsg = currentPaid ? 'Conta reaberta' : 'Conta marcada como paga';
        showToast(queuedOffline ? `${baseMsg} no aparelho!` : `${baseMsg}!`, 'success');
    } catch (err) {
        const activeEntry = state.optimisticBillOps.get(id);
        if (!activeEntry || activeEntry.token === opToken) {
            revertOptimisticBills([id], opToken);
            applyLocalBillOperations([{ type: 'update', id, ref: billRef, data: { paid: currentPaid } }], { trackOptimistic: false });
        }
        console.error('Erro ao atualizar:', err);
        showToast('Erro ao atualizar status.', 'error');
    }
}

export async function removeBill(id) {
    const billsRef = getBillsCollection();
    const memoryBill = state.currentBills.find((b) => b.id === id);
    let currentBill = memoryBill || null;
    const billRef = billsRef.doc(id);

    if (!currentBill) {
        try {
            const billDoc = await getDocSmart(billRef);
            if (billDoc.exists) {
                currentBill = normalizeBillDoc(billDoc, state.currentMonth);
            }
        } catch (err) {
            console.error('Erro ao consultar despesa:', err);
            showToast('Erro ao consultar despesa.', 'error');
            return;
        }
    }

    if (!currentBill) {
        showToast('Despesa não encontrada.', 'warning');
        return;
    }

    if (currentBill.isFixed) {
        const groupId = currentBill.originalGroupId || currentBill.id;
        let groupItems = [];
        try {
            const groupSnap = await getQuerySmart(billsRef.where('originalGroupId', '==', groupId));
            const mapById = new Map();
            groupSnap.docs.forEach((d) => mapById.set(d.id, { id: d.id, ref: d.ref, bill: normalizeBillDoc(d, state.currentMonth) }));
            if (!mapById.has(id)) {
                mapById.set(id, { id, ref: billRef, bill: currentBill });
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
                const touchedMonths = new Set();
                let deletedCount = 0;

                if (choice === 'only_this') {
                    ops.push({ type: 'delete', ref: billRef });
                    touchedMonths.add(currentBill.month);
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
                        state.fixedInstallmentMeta.set(groupId, remaining.map((x) => x.bill.month).sort());
                    } else {
                        state.fixedInstallmentMeta.delete(groupId);
                    }
                } else if (choice === 'this_and_future') {
                    const toDelete = groupItems.filter((x) => x.bill.month >= currentBill.month);
                    const remainingPast = groupItems
                        .filter((x) => x.bill.month < currentBill.month)
                        .sort((a, b) => a.bill.date.localeCompare(b.bill.date));

                    toDelete.forEach((x) => {
                        ops.push({ type: 'delete', ref: x.ref });
                        touchedMonths.add(x.bill.month);
                    });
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
                        state.fixedInstallmentMeta.set(groupId, remainingPast.map((x) => x.bill.month).sort());
                    } else {
                        state.fixedInstallmentMeta.delete(groupId);
                    }
                } else if (choice === 'all') {
                    groupItems.forEach((x) => {
                        ops.push({ type: 'delete', ref: x.ref });
                        touchedMonths.add(x.bill.month);
                    });
                    deletedCount = groupItems.length;
                    state.fixedInstallmentMeta.delete(groupId);
                }

                let opToken = null;
                const opDocIds = getOperationDocIds(ops);
                try {
                    opToken = applyLocalBillOperations(ops);
                    const { queuedOffline } = await commitBatchOperations(ops);
                    markOptimisticBillsSettled(opDocIds, opToken, { queuedOffline });
                    refreshFixedInstallmentIndex();
                    await refreshLedgerForMonths(touchedMonths);
                    showToast(
                        deletedCount === 1 ? 'Parcela excluída.' : `${deletedCount} parcelas excluídas.`,
                        'success'
                    );
                } catch (batchErr) {
                    revertOptimisticBills(opDocIds, opToken);
                    throw batchErr;
                }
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
    const deleteOps = [{ type: 'delete', ref: billRef }];
    const deleteDocIds = getOperationDocIds(deleteOps);
    let deleteOpToken = null;
    try {
        deleteOpToken = applyLocalBillOperations(deleteOps);
        const { queuedOffline } = await runFirestoreWrite(() => billRef.delete());
        markOptimisticBillsSettled(deleteDocIds, deleteOpToken, { queuedOffline });
        if (currentBill.isFixed) refreshFixedInstallmentIndex();
        await refreshLedgerForMonths([currentBill.month]);
        showToast('Despesa excluída.', 'success');
    } catch (err) {
        revertOptimisticBills(deleteDocIds, deleteOpToken);
        console.error('Erro ao excluir:', err);
        showToast('Erro ao excluir despesa.', 'error');
    } finally {
        hideLoading();
    }
}

export function clearBillForm() {
    $('nameInput').value = '';
    $('valueInput').value = '';
    $('dateInput').value = '';
    $('isFixed').checked = false;
    $('endDateInput').value = '';
    $('endDateWrap').style.display = 'none';
}

// ---- Edit Bill Modal ----

export function openEditModal(id, fallbackName, fallbackValue, fallbackDate, fallbackCategory, fallbackIsFixed, fallbackEndDate, fallbackOriginalGroupId) {
    // Lê sempre do estado em memória mais recente para refletir edições anteriores sem precisar recarregar o app
    const liveBill = state.currentBills.find((b) => b.id === id);
    const name = liveBill ? liveBill.name : fallbackName;
    const value = liveBill ? liveBill.value : fallbackValue;
    const date = liveBill ? liveBill.date : fallbackDate;
    const category = (liveBill ? liveBill.category : fallbackCategory) || 'Outros';
    const rawIsFixed = liveBill ? Boolean(liveBill.isFixed) : Boolean(fallbackIsFixed);
    const rawEndDate = liveBill ? (liveBill.endDate || '') : (fallbackEndDate || '');
    const originalGroupId = liveBill ? (liveBill.originalGroupId || '') : (fallbackOriginalGroupId || '');

    // Se for uma conta de parcela única (1/1 no mesmo mês sem repetições em outros meses),
    // abre como despesa simples (1 única data) para não exigir duas datas do usuário.
    const groupKey = originalGroupId || id;
    const knownMonths = state.fixedInstallmentMeta.get(groupKey) || [];
    const isSingleInstallmentSameMonth =
        rawIsFixed &&
        knownMonths.length <= 1 &&
        (!rawEndDate || (isValidDateString(date) && getMonthKeyFromDate(rawEndDate) === getMonthKeyFromDate(date)));

    const effectiveIsFixed = rawIsFixed && !isSingleInstallmentSameMonth;

    syncCategorySelects(null, category);
    $('editId').value = id;
    $('editName').value = name;
    $('editValue').value = value;
    $('editDate').value = date;
    $('editCategory').value = category;
    $('editIsFixed').checked = effectiveIsFixed;
    $('editEndDateInput').value = effectiveIsFixed ? rawEndDate : '';
    $('editOriginalGroupId').value = originalGroupId;
    $('editEndDateWrap').style.display = effectiveIsFixed ? 'flex' : 'none';
    showModal('editModal');
}

export function closeEditModal() {
    hideModal('editModal');
}

export async function saveEdit() {
    const billId = $('editId').value;
    const name = $('editName').value.trim();
    const value = Number($('editValue').value);
    const date = $('editDate').value;
    const category = $('editCategory').value;
    const isFixed = $('editIsFixed').checked;
    let endDate = $('editEndDateInput').value;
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
        showToast('Informe a data final da repetição mensal.', 'warning');
        return;
    }
    if (isFixed && endDate < date) {
        if (getMonthKeyFromDate(endDate) === getMonthKeyFromDate(date)) {
            endDate = date;
        } else {
            showToast('A data final precisa ser maior ou igual à data de vencimento.', 'warning');
            return;
        }
    }

    const billsRef = getBillsCollection();
    showLoading();
    try {
        const billRef = billsRef.doc(billId);
        const memoryBill = state.currentBills.find((b) => b.id === billId);
        let currentBill = memoryBill || null;

        if (!currentBill) {
            const billDoc = await getDocSmart(billRef);
            if (!billDoc.exists) {
                closeEditModal();
                showToast('Despesa não encontrada.', 'error');
                return;
            }
            currentBill = normalizeBillDoc(billDoc, state.currentMonth);
        }

        const nextMonth = getMonthKeyFromDate(date);
        const newDay = getDayFromDate(date);
        const touchedMonths = new Set([currentBill.month, nextMonth]);

        // 1. Despesa avulsa continua avulsa
        if (!currentBill.isFixed && !isFixed) {
            const payload = createBillPayload({
                name,
                value,
                category,
                paid: currentBill.paid,
                isFixed: false,
                originalGroupId: null,
                month: nextMonth,
                date,
                endDate: null
            });

            const ops = [{ type: 'set', ref: billRef, data: payload }];
            const opDocIds = getOperationDocIds(ops);
            const opToken = applyLocalBillOperations(ops);
            closeEditModal();

            try {
                const { queuedOffline } = await runFirestoreWrite(() => billRef.set(payload));
                markOptimisticBillsSettled(opDocIds, opToken, { queuedOffline });
                await refreshLedgerForMonths(touchedMonths);
                showToast(queuedOffline ? 'Alteração salva no aparelho!' : 'Despesa atualizada!', 'success');
                return;
            } catch (writeErr) {
                revertOptimisticBills(opDocIds, opToken);
                throw writeErr;
            }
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
                touchedMonths.add(inst.month);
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

            state.fixedInstallmentMeta.set(newGroupId, Array.from(createdMonths).sort());
            const opDocIds = getOperationDocIds(ops);
            const opToken = applyLocalBillOperations(ops);
            closeEditModal();

            try {
                const { queuedOffline } = await commitBatchOperations(ops);
                markOptimisticBillsSettled(opDocIds, opToken, { queuedOffline });
                refreshFixedInstallmentIndex();
                await refreshLedgerForMonths(touchedMonths);
                showToast(`Conta fixa configurada (${installments.length} parcelas).`, 'success');
                return;
            } catch (writeErr) {
                revertOptimisticBills(opDocIds, opToken);
                throw writeErr;
            }
        }

        // Carrega todas as parcelas pertencentes ao mesmo grupo da Conta Fixa
        const groupId = currentBill.originalGroupId || originalGroupId || billId;
        const groupSnap = await getQuerySmart(billsRef.where('originalGroupId', '==', groupId));
        const mapById = new Map();
        groupSnap.docs.forEach((d) => mapById.set(d.id, { id: d.id, ref: d.ref, bill: normalizeBillDoc(d, state.currentMonth) }));
        if (!mapById.has(billId)) {
            mapById.set(billId, { id: billId, ref: billRef, bill: currentBill });
        }
        const allGroupItems = Array.from(mapById.values());
        const otherItems = allGroupItems.filter((x) => x.id !== billId);

        // 3. Conta Fixa desmarcada (convertida em avulsa — inclusive contas legadas de parcela única 1/1)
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
                futureItems.forEach((x) => {
                    ops.push({ type: 'delete', ref: x.ref });
                    touchedMonths.add(x.bill.month);
                });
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
                    state.fixedInstallmentMeta.set(groupId, pastItems.map((x) => x.bill.month).sort());
                } else {
                    state.fixedInstallmentMeta.delete(groupId);
                }
            } else if (otherItems.length === 0) {
                state.fixedInstallmentMeta.delete(groupId);
            }

            const opDocIds = getOperationDocIds(ops);
            const opToken = applyLocalBillOperations(ops);
            closeEditModal();

            try {
                const { queuedOffline } = await commitBatchOperations(ops);
                markOptimisticBillsSettled(opDocIds, opToken, { queuedOffline });
                refreshFixedInstallmentIndex();
                await refreshLedgerForMonths(touchedMonths);
                showToast(
                    unfixChoice === 'remove_future' && futureItems.length > 0
                        ? `Conta convertida em avulsa e ${futureItems.length} parcela(s) futura(s) removida(s).`
                        : (otherItems.length === 0 ? 'Despesa atualizada!' : 'Despesa desvinculada como avulsa!'),
                    'success'
                );
                return;
            } catch (writeErr) {
                revertOptimisticBills(opDocIds, opToken);
                throw writeErr;
            }
        }

        // 4. Conta Fixa continua Fixa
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

        orphanItemsBeyondEnd.forEach((x) => {
            ops.push({ type: 'delete', ref: x.ref });
            touchedMonths.add(x.bill.month);
        });

        futureItemsWithinRange.forEach((x) => {
            if (scope === 'this_and_future' || scope === 'all') {
                touchedMonths.add(x.bill.month);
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

        pastItems.forEach((x) => {
            if (scope === 'all') {
                touchedMonths.add(x.bill.month);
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

        const existingMonths = new Set(
            allGroupItems
                .filter((x) => x.id !== billId && x.bill.month <= lastTargetMonth)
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
            touchedMonths.add(monthKey);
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

        state.fixedInstallmentMeta.set(groupId, Array.from(existingMonths).sort());
        const opDocIds = getOperationDocIds(ops);
        const opToken = applyLocalBillOperations(ops);
        closeEditModal();

        try {
            const { queuedOffline } = await commitBatchOperations(ops);
            markOptimisticBillsSettled(opDocIds, opToken, { queuedOffline });
            refreshFixedInstallmentIndex();
            await refreshLedgerForMonths(touchedMonths);
        } catch (writeErr) {
            revertOptimisticBills(opDocIds, opToken);
            throw writeErr;
        }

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

// ---- Regular Income ----

export function showIncomeConfirm() {
    const value = Number($('incomeInput').value);
    if (!isPositiveFinite(value)) {
        showToast('Informe um valor de renda válido.', 'warning');
        return;
    }
    showModal('incomeModal');
}

export async function processIncome(isFixed) {
    const value = Number($('incomeInput').value);
    hideModal('incomeModal');

    if (!isPositiveFinite(value)) return;

    showLoading();
    try {
        state.lastIncome = value;
        setLedgerMonthSlice(state.currentMonth, { income: value });
        renderUI(state.currentBills, state.lastIncome, state.currentExtras);

        if (isFixed) {
            const incomeRef = getUserRef().collection('income');
            const lastMonth = addMonthsToMonthKey(state.currentMonth, 11);
            const months = listMonthKeysBetween(state.currentMonth, lastMonth);
            const ops = months.map((monthKey) => ({
                type: 'set',
                ref: incomeRef.doc(monthKey),
                data: { value }
            }));

            const { queuedOffline } = await commitBatchOperations(ops);
            await refreshLedgerForMonths(months);
            showToast(
                queuedOffline
                    ? `Renda salva no aparelho para ${months.length} meses!`
                    : `Renda definida para ${months.length} meses.`,
                'success'
            );
        } else {
            const { queuedOffline } = await runFirestoreWrite(() =>
                getUserRef().collection('income').doc(state.currentMonth).set({ value })
            );
            await refreshLedgerForMonths([state.currentMonth]);
            showToast(
                queuedOffline ? 'Renda salva no aparelho (sincronizará ao conectar)!' : 'Renda do mês definida!',
                'success'
            );
        }
    } catch (err) {
        console.error('Erro ao definir renda:', err);
        showToast('Erro ao definir renda.', 'error');
    } finally {
        hideLoading();
    }
}

// ---- Extra Income & Expense Form Toggle ----

export function toggleExpenseForm(forceShow) {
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
    if (window.lucide) lucide.createIcons({ root: btn });
}

export function openExtraModal(extra = null) {
    const isEdit = Boolean(extra && extra.id);
    const liveExtra = isEdit ? (state.currentExtras.find((e) => e.id === extra.id) || extra) : null;
    $('extraEditId').value = isEdit ? liveExtra.id : '';
    $('extraEditId').dataset.prevMonth = isEdit && liveExtra.date ? getMonthKeyFromDate(liveExtra.date) : '';
    $('extraNameInput').value = isEdit ? (liveExtra.name || '') : '';
    $('extraValueInput').value = isEdit ? (liveExtra.value || '') : '';

    if (isEdit && isValidDateString(liveExtra.date)) {
        $('extraDateInput').value = liveExtra.date;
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
        if (window.lucide) lucide.createIcons({ root: titleEl });
    }
    if ($('extraSaveLabel')) {
        $('extraSaveLabel').textContent = isEdit ? 'SALVAR' : 'ADICIONAR';
    }

    showModal('extraIncomeModal');
}

export async function addExtraIncome() {
    const editId = $('extraEditId').value.trim();
    const prevMonth = $('extraEditId').dataset.prevMonth || '';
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

    const targetMonth = getMonthKeyFromDate(date);
    const payload = {
        name: name || 'Renda Extra',
        value,
        date,
        month: targetMonth
    };

    showLoading();
    try {
        const extrasRef = getUserRef().collection('extras');
        const docRef = editId ? extrasRef.doc(editId) : extrasRef.doc();

        // Atualização otimista imediata na lista de entradas extras
        const mapExtras = new Map(state.currentExtras.map((e) => [e.id, { ...e }]));
        if (targetMonth === state.currentMonth) {
            mapExtras.set(docRef.id, { id: docRef.id, ...payload, pendingSync: !navigator.onLine });
        } else {
            mapExtras.delete(docRef.id);
        }
        state.currentExtras = Array.from(mapExtras.values());
        setLedgerMonthSlice(state.currentMonth, {
            extras: state.currentExtras.reduce((s, e) => s + e.value, 0)
        });
        renderUI(state.currentBills, state.lastIncome, state.currentExtras);
        hideModal('extraIncomeModal');

        if (editId) {
            const { queuedOffline } = await runFirestoreWrite(() => docRef.update(payload));
            showToast(
                queuedOffline ? 'Renda extra atualizada no aparelho!' : 'Renda extra atualizada!',
                'success'
            );
        } else {
            const { queuedOffline } = await runFirestoreWrite(() => docRef.set(payload));
            showToast(
                queuedOffline ? 'Entrada salva no aparelho (sincronizará ao conectar)!' : 'Entrada adicionada com sucesso!',
                'success'
            );
        }
        await refreshLedgerForMonths([targetMonth, ...(prevMonth ? [prevMonth] : [])]);
    } catch (err) {
        console.error('Erro ao salvar renda extra:', err);
        showToast('Erro ao salvar renda extra.', 'error');
    } finally {
        hideLoading();
    }
}

export async function removeExtra(id, extraMonth = '') {
    const confirmed = await showConfirm('Deseja excluir esta renda extra?');
    if (!confirmed) return;

    showLoading();
    try {
        state.currentExtras = state.currentExtras.filter((e) => e.id !== id);
        setLedgerMonthSlice(state.currentMonth, {
            extras: state.currentExtras.reduce((s, e) => s + e.value, 0)
        });
        renderUI(state.currentBills, state.lastIncome, state.currentExtras);

        await runFirestoreWrite(() => getUserRef().collection('extras').doc(id).delete());
        await refreshLedgerForMonths([extraMonth || state.currentMonth]);
        showToast('Entrada excluída.', 'success');
    } catch (err) {
        console.error('Erro ao excluir renda extra:', err);
        showToast('Erro ao excluir entrada.', 'error');
    } finally {
        hideLoading();
    }
}
