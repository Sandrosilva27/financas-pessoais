/* ========================================
   Controle Financeiro - Offline Queue & Scalable Ledger
   ======================================== */

import { db, persistenceState, LEDGER_STORAGE_PREFIX } from './config.js';
import { formatCurrency, isValidDateString, getMonthKeyFromDate, normalizeBillDoc } from './utils.js';
import { $, state, getUserRef, getBillsCollection } from './state.js';
import { showToast } from './ui.js';

// ---- Offline Queue & Sync Banner ----

const pendingServerAcks = new Set();
let syncedBannerTimer = null;

function countVisiblePendingItems() {
    const pendingBills = state.currentBills.filter((b) => b.pendingSync).length;
    const pendingExtras = state.currentExtras.filter((e) => e.pendingSync).length;
    const pendingInc = state.hasPendingIncome ? 1 : 0;
    return Math.max(pendingServerAcks.size, pendingBills + pendingExtras + pendingInc);
}

export function hasUnsyncedChanges() {
    return (
        pendingServerAcks.size > 0 ||
        state.hasPendingIncome ||
        state.hasPendingExtras ||
        state.hasPendingBills
    );
}

function setSyncBannerVisual(mode, text, iconName) {
    const banner = $('offlineSyncBanner');
    const iconWrap = $('offlineSyncIconWrap');
    const textEl = $('offlineSyncText');
    if (!banner || !iconWrap || !textEl) return;

    if (!mode) {
        banner.style.display = 'none';
        banner.className = 'sync-banner';
        return;
    }

    banner.className = `sync-banner ${mode}`;
    banner.style.display = 'flex';
    textEl.textContent = text;
    iconWrap.innerHTML = `<i data-lucide="${iconName}"></i>`;
    if (window.lucide) lucide.createIcons({ root: iconWrap });
}

export function showSyncedBannerBriefly() {
    if (syncedBannerTimer) clearTimeout(syncedBannerTimer);
    setSyncBannerVisual('is-synced', 'Conectado — todas as alterações foram sincronizadas!', 'check-circle');
    syncedBannerTimer = setTimeout(() => {
        syncedBannerTimer = null;
        updateSyncBannerUI();
    }, 3500);
}

export function updateSyncBannerUI() {
    if (!state.userId) {
        setSyncBannerVisual(null, '', '');
        return;
    }

    const isOnline = navigator.onLine;
    const pendingCount = countVisiblePendingItems();

    if (!isOnline) {
        if (syncedBannerTimer) {
            clearTimeout(syncedBannerTimer);
            syncedBannerTimer = null;
        }
        const msg = pendingCount > 0
            ? `Modo Offline · ${pendingCount} alteração(ões) salva(s) no aparelho (sincroniza ao conectar)`
            : 'Modo Offline — consulta e novos lançamentos liberados neste aparelho';
        setSyncBannerVisual('is-offline', msg, 'wifi-off');
        return;
    }

    if (hasUnsyncedChanges()) {
        if (syncedBannerTimer) {
            clearTimeout(syncedBannerTimer);
            syncedBannerTimer = null;
        }
        setSyncBannerVisual('is-syncing', 'Sincronizando alterações pendentes com a nuvem...', 'refresh-cw');
        return;
    }

    if (state.isSyncingFromServer) {
        if (syncedBannerTimer) {
            clearTimeout(syncedBannerTimer);
            syncedBannerTimer = null;
        }
        setSyncBannerVisual('is-syncing', 'Sincronizando painel com a nuvem...', 'refresh-cw');
        return;
    }

    if (!syncedBannerTimer) {
        setSyncBannerVisual(null, '', '');
    }
}

export async function flushPendingWritesWhenOnline() {
    if (!state.userId || !navigator.onLine) return;
    const hadPendingBefore = hasUnsyncedChanges() || state.hadOfflineQueue;
    try {
        await db.enableNetwork().catch(() => {});
        await db.waitForPendingWrites();
        if (hadPendingBefore) {
            state.hadOfflineQueue = false;
            showSyncedBannerBriefly();
        } else {
            updateSyncBannerUI();
        }
    } catch {
        updateSyncBannerUI();
    }
}

// ---- Smart Firestore Reads & Writes ----

export async function getDocSmart(docRef, { preferServer = false, timeoutMs = 8000 } = {}) {
    if (!navigator.onLine) {
        try {
            return await docRef.get({ source: 'cache' });
        } catch {
            return { exists: false, id: docRef.id, ref: docRef, data: () => ({}) };
        }
    }
    try {
        const readPromise = preferServer ? docRef.get({ source: 'server' }) : docRef.get();
        return await Promise.race([
            readPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('doc-timeout')), timeoutMs))
        ]);
    } catch {
        try {
            return await docRef.get({ source: 'cache' });
        } catch {
            return { exists: false, id: docRef.id, ref: docRef, data: () => ({}) };
        }
    }
}

export async function getQuerySmart(queryRef, { preferServer = false, timeoutMs = 8000 } = {}) {
    if (!navigator.onLine) {
        try {
            return await queryRef.get({ source: 'cache' });
        } catch {
            return { docs: [], size: 0, empty: true };
        }
    }
    try {
        const readPromise = preferServer ? queryRef.get({ source: 'server' }) : queryRef.get();
        return await Promise.race([
            readPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('query-timeout')), timeoutMs))
        ]);
    } catch {
        try {
            return await queryRef.get({ source: 'cache' });
        } catch {
            return { docs: [], size: 0, empty: true };
        }
    }
}

export async function runFirestoreWrite(writePromiseFn) {
    const serverPromise = Promise.resolve(writePromiseFn());
    let immediateError = null;

    const tracked = serverPromise
        .then(() => {
            pendingServerAcks.delete(tracked);
            if (pendingServerAcks.size === 0 && navigator.onLine && state.hadOfflineQueue) {
                state.hadOfflineQueue = false;
                showSyncedBannerBriefly();
            } else {
                updateSyncBannerUI();
            }
        })
        .catch((err) => {
            pendingServerAcks.delete(tracked);
            immediateError = err;
            updateSyncBannerUI();
            console.error('Erro ao sincronizar alteração no Firestore:', err);
            showToast('Não foi possível sincronizar uma alteração com o servidor.', 'error');
        });

    pendingServerAcks.add(tracked);
    if (!navigator.onLine) {
        state.hadOfflineQueue = true;
    }
    updateSyncBannerUI();

    if (!navigator.onLine) {
        await new Promise((resolve) => setTimeout(resolve, 45));
        if (immediateError) throw immediateError;
        return { queuedOffline: true };
    }

    const result = await Promise.race([
        serverPromise.then(() => ({ queuedOffline: false })),
        new Promise((resolve) =>
            setTimeout(() => {
                state.hadOfflineQueue = true;
                resolve({ queuedOffline: true });
            }, 1800)
        )
    ]);
    updateSyncBannerUI();
    return result;
}

export async function commitBatchOperations(operations) {
    if (!operations.length) return { queuedOffline: !navigator.onLine };
    let anyQueuedOffline = false;
    for (let i = 0; i < operations.length; i += 400) {
        const chunk = operations.slice(i, i + 400);
        const res = await runFirestoreWrite(() => {
            const batch = db.batch();
            chunk.forEach((op) => {
                if (op.type === 'delete') {
                    batch.delete(op.ref);
                } else if (op.type === 'update') {
                    batch.update(op.ref, op.data);
                } else {
                    batch.set(op.ref, op.data, op.options || {});
                }
            });
            return batch.commit();
        });
        if (res && res.queuedOffline) anyQueuedOffline = true;
    }
    return { queuedOffline: anyQueuedOffline };
}

// ==========================================
//  SCALABLE MONTHLY LEDGER (SALDO ACUMULADO)
// ==========================================

function ensureLedgerEntry(monthKey) {
    if (!state.monthlyLedger.has(monthKey)) {
        state.monthlyLedger.set(monthKey, { income: 0, extras: 0, bills: 0 });
    }
    return state.monthlyLedger.get(monthKey);
}

export function loadLedgerCacheLocally(uid) {
    if (!uid) return false;
    try {
        const raw = localStorage.getItem(`${LEDGER_STORAGE_PREFIX}${uid}`);
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return false;
        const map = new Map();
        for (const [monthKey, vals] of Object.entries(parsed)) {
            if (/^\d{4}-\d{2}$/.test(monthKey) && vals && typeof vals === 'object') {
                map.set(monthKey, {
                    income: Number(vals.i) || 0,
                    extras: Number(vals.e) || 0,
                    bills: Number(vals.b) || 0
                });
            }
        }
        state.monthlyLedger = map;
        state.ledgerReady = true;
        return true;
    } catch {
        return false;
    }
}

export function saveLedgerCacheLocally(uid) {
    if (!uid) return;
    try {
        const compact = {};
        for (const [monthKey, vals] of state.monthlyLedger.entries()) {
            if (vals.income !== 0 || vals.extras !== 0 || vals.bills !== 0) {
                compact[monthKey] = { i: vals.income, e: vals.extras, b: vals.bills };
            }
        }
        localStorage.setItem(`${LEDGER_STORAGE_PREFIX}${uid}`, JSON.stringify(compact));
    } catch {
        // Ignora cota excedida ou localStorage indisponível
    }
}

export function clearLedgerCacheLocally(uid) {
    if (!uid) return;
    try {
        localStorage.removeItem(`${LEDGER_STORAGE_PREFIX}${uid}`);
    } catch {
        // Ignora indisponibilidade de localStorage
    }
}

export function computeAccumulatedFromLedger(targetMonth = state.currentMonth) {
    let total = 0;
    for (const [monthKey, entry] of state.monthlyLedger.entries()) {
        if (monthKey < targetMonth) {
            total += (entry.income || 0) + (entry.extras || 0) - (entry.bills || 0);
        }
    }
    return total;
}

export function syncAccumulatedDisplay() {
    const el = $('accumulatedDisplay');
    if (!state.ledgerReady) {
        if (el) el.textContent = '...';
        return;
    }
    state.accumulatedBalance = computeAccumulatedFromLedger(state.currentMonth);
    if (el) {
        el.textContent = formatCurrency(state.accumulatedBalance);
    }
}

export function setLedgerMonthSlice(monthKey, partial) {
    if (!/^\d{4}-\d{2}$/.test(monthKey || '')) return;
    const entry = ensureLedgerEntry(monthKey);
    if (partial.income !== undefined) entry.income = Number(partial.income) || 0;
    if (partial.extras !== undefined) entry.extras = Number(partial.extras) || 0;
    if (partial.bills !== undefined) entry.bills = Number(partial.bills) || 0;

    if (state.userId) {
        saveLedgerCacheLocally(state.userId);
    }
    if (monthKey < state.currentMonth && state.ledgerReady) {
        syncAccumulatedDisplay();
    }
}

async function readMonthSlicePreferCache(monthKey) {
    const userRef = getUserRef();
    const billsQuery = getBillsCollection().where('month', '==', monthKey);
    const extrasQuery = userRef.collection('extras').where('month', '==', monthKey);
    const incomeDocRef = userRef.collection('income').doc(monthKey);

    if (persistenceState.enabled) {
        const [billsSnap, extrasSnap, incomeDoc] = await Promise.all([
            billsQuery.get({ source: 'cache' }).catch(() => ({ docs: [] })),
            extrasQuery.get({ source: 'cache' }).catch(() => ({ docs: [] })),
            incomeDocRef.get({ source: 'cache' }).catch(() => ({ exists: false, data: () => ({}) }))
        ]);
        return {
            bills: billsSnap.docs.reduce((s, d) => s + (Number(d.data().value) || 0), 0),
            extras: extrasSnap.docs.reduce((s, d) => s + (Number(d.data().value) || 0), 0),
            income: incomeDoc.exists ? (Number(incomeDoc.data().value) || 0) : 0
        };
    }

    const [billsSnap, extrasSnap, incomeDoc] = await Promise.all([
        getQuerySmart(billsQuery),
        getQuerySmart(extrasQuery),
        getDocSmart(incomeDocRef)
    ]);
    return {
        bills: billsSnap.docs.reduce((s, d) => s + (Number(d.data().value) || 0), 0),
        extras: extrasSnap.docs.reduce((s, d) => s + (Number(d.data().value) || 0), 0),
        income: incomeDoc.exists ? (Number(incomeDoc.data().value) || 0) : 0
    };
}

/**
 * Atualiza de forma incremental apenas os meses efetivamente alterados,
 * lendo diretamente do IndexedDB local (zero releituras de rede em todo o histórico).
 */
export async function refreshLedgerForMonths(monthsIterable) {
    if (!state.userId) return;
    const uniqueMonths = Array.from(new Set(monthsIterable || [])).filter((m) => /^\d{4}-\d{2}$/.test(m));
    if (uniqueMonths.length === 0) return;

    try {
        await Promise.all(
            uniqueMonths.map(async (monthKey) => {
                // O mês atualmente aberto já é atualizado em tempo real pelos listeners onSnapshot,
                // mas atualizamos também o ledger imediatamente para que uma troca de mês reflita na hora.
                const slice = await readMonthSlicePreferCache(monthKey);
                const entry = ensureLedgerEntry(monthKey);
                entry.bills = slice.bills;
                entry.extras = slice.extras;
                entry.income = slice.income;
            })
        );
        if (state.userId) {
            saveLedgerCacheLocally(state.userId);
        }
        syncAccumulatedDisplay();
    } catch (err) {
        console.warn('Falha ao atualizar meses no ledger local:', err);
    }
}

/**
 * Hidrata uma única vez por sessão o cache offline (IndexedDB), o razão mensal (monthlyLedger),
 * o índice de parcelas fixas e as configurações de perfil, evitando consultas repetidas.
 */
export async function hydrateLedgerAndWarmCache({ force = false, preferServer = true, onProfileDoc = null, onFixedMap = null, onServerMonthData = null } = {}) {
    if (!state.userId) return;
    if (!force && state.ledgerHydratedForUid === state.userId) {
        syncAccumulatedDisplay();
        return;
    }
    if (state.ledgerHydrationPromise) {
        return state.ledgerHydrationPromise;
    }

    const targetUid = state.userId;

    // Exibe instantaneamente o último snapshot salvo no aparelho enquanto reconcilia em background
    if (!state.ledgerReady && loadLedgerCacheLocally(targetUid)) {
        syncAccumulatedDisplay();
    }

    state.ledgerHydrationPromise = (async () => {
        try {
            const userRef = db.collection('users').doc(targetUid);
            const readOpts = { preferServer: Boolean(preferServer && navigator.onLine), timeoutMs: 10000 };
            const [billsSnap, incomeSnap, extrasSnap, profileDoc] = await Promise.all([
                getQuerySmart(userRef.collection('bills'), readOpts),
                getQuerySmart(userRef.collection('income'), readOpts),
                getQuerySmart(userRef.collection('extras'), readOpts),
                getDocSmart(userRef.collection('settings').doc('profile'), readOpts)
            ]);

            if (state.userId !== targetUid) return;

            const anyFromCache = Boolean(
                (billsSnap.metadata && billsSnap.metadata.fromCache) ||
                (incomeSnap.metadata && incomeSnap.metadata.fromCache) ||
                (extrasSnap.metadata && extrasSnap.metadata.fromCache)
            );

            const nextLedger = new Map();
            const getEntry = (m) => {
                if (!nextLedger.has(m)) nextLedger.set(m, { income: 0, extras: 0, bills: 0 });
                return nextLedger.get(m);
            };

            const fixedMap = new Map();

            billsSnap.docs.forEach((doc) => {
                const bill = normalizeBillDoc(doc, state.currentMonth);
                if (/^\d{4}-\d{2}$/.test(bill.month)) {
                    getEntry(bill.month).bills += bill.value;
                }
                if (bill.isFixed) {
                    const groupId = bill.originalGroupId || bill.id;
                    if (!fixedMap.has(groupId)) fixedMap.set(groupId, new Set());
                    fixedMap.get(groupId).add(bill.month);
                }
            });

            incomeSnap.docs.forEach((doc) => {
                if (/^\d{4}-\d{2}$/.test(doc.id)) {
                    getEntry(doc.id).income += Number(doc.data().value) || 0;
                }
            });

            extrasSnap.docs.forEach((doc) => {
                const data = doc.data();
                const m = /^\d{4}-\d{2}$/.test(data.month || '')
                    ? data.month
                    : (isValidDateString(data.date) ? getMonthKeyFromDate(data.date) : '');
                if (m) {
                    getEntry(m).extras += Number(data.value) || 0;
                }
            });

            state.monthlyLedger = nextLedger;
            state.ledgerReady = true;
            if (!anyFromCache) {
                state.ledgerHydratedForUid = targetUid;
            }
            saveLedgerCacheLocally(targetUid);
            syncAccumulatedDisplay();

            const normalizedFixed = new Map();
            for (const [groupId, setMonths] of fixedMap.entries()) {
                normalizedFixed.set(groupId, Array.from(setMonths).sort());
            }
            state.fixedInstallmentMeta = normalizedFixed;
            if (!anyFromCache && onServerMonthData) {
                onServerMonthData({ billsSnap, incomeSnap, extrasSnap });
            }
            if (onFixedMap) onFixedMap(normalizedFixed);
            if (onProfileDoc && profileDoc && profileDoc.exists) {
                onProfileDoc(profileDoc.data() || {});
            }
        } catch (err) {
            console.warn('Falha ao hidratar razão mensal:', err);
            state.ledgerReady = true;
            syncAccumulatedDisplay();
        } finally {
            state.ledgerHydrationPromise = null;
        }
    })();

    return state.ledgerHydrationPromise;
}
