/* ========================================
   Controle Financeiro - Shared State & Refs
   ======================================== */

import { db } from './config.js';
import { getCurrentMonthKey } from './utils.js';

export const $ = (id) => document.getElementById(id);

export const state = {
    userId: null,
    chart: null,
    unsubIncome: null,
    unsubBills: null,
    unsubExtras: null,
    lastIncome: 0,
    currentBills: [],
    currentExtras: [],
    accumulatedBalance: 0,
    monthlyLedger: new Map(), // Map<YYYY-MM, { income: number, extras: number, bills: number }>
    ledgerReady: false,
    ledgerHydratedForUid: null,
    ledgerHydrationPromise: null,
    fixedInstallmentMeta: new Map(),
    customCategories: [],
    statusFilter: 'all',
    categoryFilter: 'all',
    searchQuery: '',
    lastCategorySelectTarget: 'categoryInput',
    renderFrameId: null,
    showExpenseForm: false,
    fixedBillsSyncPromise: null,
    devicePushActive: false,
    hasPendingIncome: false,
    hasPendingExtras: false,
    hasPendingBills: false,
    incomeFromCache: false,
    extrasFromCache: false,
    billsFromCache: false,
    isSyncingFromServer: false,
    lastServerSyncAt: 0,
    hadOfflineQueue: false,
    optimisticBillOps: new Map(), // Map<billId, { token, type, data, month, updatedAt, settledAt, queuedOffline }>
    optimisticOpSeq: 0,
    currentMonth: getCurrentMonthKey()
};

export function getUserRef() {
    return db.collection('users').doc(state.userId);
}

export function getBillsCollection() {
    return getUserRef().collection('bills');
}
