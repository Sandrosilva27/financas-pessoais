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
    refreshLedgerForMonths
} from './offline.js';
import { syncCategorySelects } from './categories.js';
import { refreshFixedInstallmentIndex } from './render.js';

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

            const { queuedOffline } = await commitBatchOperations(ops);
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
            const { queuedOffline } = await runFirestoreWrite(() => newDocRef.set(payload));
            showToast(
                queuedOffline ? 'Despesa salva no aparelho (sincronizará ao conectar)!' : 'Despesa adicionada!',
                'success'
            );
        }

        await refreshLedgerForMonths(touchedMonths);
        clearBillForm();
        toggleExpenseForm(false);
    } catch (err) {
        console.error('Erro ao adicionar:', err);
        showToast('Erro ao adicionar despesa.', 'error');
    } finally {
        hideLoading();
    }
}

export async function toggleBill(id, currentPaid) {
    try {
        const { queuedOffline } = await runFirestoreWrite(() =>
            getBillsCollection().doc(id).update({ paid: !currentPaid })
        );
        const baseMsg = currentPaid ? 'Conta reaberta' : 'Conta marcada como paga';
        showToast(queuedOffline ? `${baseMsg} no aparelho!` : `${baseMsg}!`, 'success');
    } catch (err) {
        console.error('Erro ao atualizar:', err);
        showToast('Erro ao atualizar status.', 'error');
    }
}

export async function removeBill(id) {
    const billsRef = getBillsCollection();
    let billDoc;
    try {
        billDoc = await getDocSmart(billsRef.doc(id));
    } catch (err) {
        console.error('Erro ao consultar despesa:', err);
        showToast('Erro ao consultar despesa.', 'error');
        return;
    }

    if (!billDoc.exists) {
        showToast('Despesa não encontrada.', 'warning');
        return;
    }

    const currentBill = normalizeBillDoc(billDoc, state.currentMonth);

    if (currentBill.isFixed) {
        const groupId = currentBill.originalGroupId || currentBill.id;
        let groupItems = [];
        try {
            const groupSnap = await getQuerySmart(billsRef.where('originalGroupId', '==', groupId));
            const mapById = new Map();
            groupSnap.docs.forEach((d) => mapById.set(d.id, { id: d.id, ref: d.ref, bill: normalizeBillDoc(d, state.currentMonth) }));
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
                const touchedMonths = new Set();
                let deletedCount = 0;

                if (choice === 'only_this') {
                    ops.push({ type: 'delete', ref: billDoc.ref });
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
                    }
                } else if (choice === 'all') {
                    groupItems.forEach((x) => {
                        ops.push({ type: 'delete', ref: x.ref });
                        touchedMonths.add(x.bill.month);
                    });
                    deletedCount = groupItems.length;
                }

                await commitBatchOperations(ops);
                refreshFixedInstallmentIndex();
                await refreshLedgerForMonths(touchedMonths);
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
        await runFirestoreWrite(() => billsRef.doc(id).delete());
        if (currentBill.isFixed) refreshFixedInstallmentIndex();
        await refreshLedgerForMonths([currentBill.month]);
        showToast('Despesa excluída.', 'success');
    } catch (err) {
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

export function openEditModal(id, name, value, date, category, isFixed, endDate, originalGroupId) {
    const safeCategory = category || 'Outros';
    syncCategorySelects(null, safeCategory);
    $('editId').value = id;
    $('editName').value = name;
    $('editValue').value = value;
    $('editDate').value = date;
    $('editCategory').value = safeCategory;
    $('editIsFixed').checked = isFixed;
    $('editEndDateInput').value = endDate || '';
    $('editOriginalGroupId').value = originalGroupId || '';
    $('editEndDateWrap').style.display = isFixed ? 'block' : 'none';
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
        const billDoc = await getDocSmart(billRef);

        if (!billDoc.exists) {
            closeEditModal();
            showToast('Despesa não encontrada.', 'error');
            return;
        }

        const currentBill = normalizeBillDoc(billDoc, state.currentMonth);
        const nextMonth = getMonthKeyFromDate(date);
        const newDay = getDayFromDate(date);
        const touchedMonths = new Set([currentBill.month, nextMonth]);

        // 1. Despesa avulsa continua avulsa
        if (!currentBill.isFixed && !isFixed) {
            const { queuedOffline } = await runFirestoreWrite(() =>
                billRef.set(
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
                )
            );
            await refreshLedgerForMonths(touchedMonths);
            closeEditModal();
            showToast(queuedOffline ? 'Alteração salva no aparelho!' : 'Despesa atualizada!', 'success');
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

            await commitBatchOperations(ops);
            refreshFixedInstallmentIndex();
            await refreshLedgerForMonths(touchedMonths);
            closeEditModal();
            showToast(`Conta fixa configurada (${installments.length} parcelas).`, 'success');
            return;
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
                }
            }

            await commitBatchOperations(ops);
            refreshFixedInstallmentIndex();
            await refreshLedgerForMonths(touchedMonths);
            closeEditModal();
            showToast(
                unfixChoice === 'remove_future' && futureItems.length > 0
                    ? `Conta convertida em avulsa e ${futureItems.length} parcela(s) futura(s) removida(s).`
                    : 'Despesa desvinculada como avulsa!',
                'success'
            );
            return;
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

        await commitBatchOperations(ops);
        refreshFixedInstallmentIndex();
        await refreshLedgerForMonths(touchedMonths);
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
    $('extraEditId').value = isEdit ? extra.id : '';
    $('extraEditId').dataset.prevMonth = isEdit && extra.date ? getMonthKeyFromDate(extra.date) : '';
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
        if (editId) {
            const { queuedOffline } = await runFirestoreWrite(() => extrasRef.doc(editId).update(payload));
            showToast(
                queuedOffline ? 'Renda extra atualizada no aparelho!' : 'Renda extra atualizada!',
                'success'
            );
        } else {
            const newExtraRef = extrasRef.doc();
            const { queuedOffline } = await runFirestoreWrite(() => newExtraRef.set(payload));
            showToast(
                queuedOffline ? 'Entrada salva no aparelho (sincronizará ao conectar)!' : 'Entrada adicionada com sucesso!',
                'success'
            );
        }
        await refreshLedgerForMonths([targetMonth, ...(prevMonth ? [prevMonth] : [])]);
        hideModal('extraIncomeModal');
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
