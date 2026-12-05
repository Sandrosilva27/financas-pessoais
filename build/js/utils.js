/* ========================================
   Controle Financeiro - Pure Utilities
   ======================================== */

export function getCurrentMonthKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function getTodayDateString() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function isValidDateString(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value || '');
}

export function getBillDueStatus(bill, todayStr = getTodayDateString()) {
    if (bill.paid) return 'paid';
    if (!isValidDateString(bill.date)) return 'upcoming';
    if (bill.date < todayStr) return 'overdue';
    if (bill.date === todayStr) return 'due_today';
    return 'upcoming';
}

export function getDaysOverdue(dateStr, todayStr = getTodayDateString()) {
    if (!isValidDateString(dateStr) || !isValidDateString(todayStr) || dateStr >= todayStr) return 0;
    const [y1, m1, d1] = dateStr.split('-').map(Number);
    const [y2, m2, d2] = todayStr.split('-').map(Number);
    const utc1 = Date.UTC(y1, m1 - 1, d1);
    const utc2 = Date.UTC(y2, m2 - 1, d2);
    return Math.max(1, Math.round((utc2 - utc1) / 86400000));
}

export function getMonthKeyFromDate(date) {
    return date.slice(0, 7);
}

export function getDayFromDate(date) {
    return Number(date.slice(8, 10));
}

export function parseMonthKey(monthKey) {
    const [year, month] = monthKey.split('-').map(Number);
    return { year, month };
}

export function formatMonthKey(year, month) {
    return `${year}-${String(month).padStart(2, '0')}`;
}

export function addMonthsToMonthKey(monthKey, amount) {
    let { year, month } = parseMonthKey(monthKey);
    month += amount;
    while (month > 12) { month -= 12; year++; }
    while (month < 1) { month += 12; year--; }
    return formatMonthKey(year, month);
}

export function listMonthKeysBetween(startMonth, endMonth) {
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

export function buildDateForMonth(monthKey, day) {
    const { year, month } = parseMonthKey(monthKey);
    const maxDay = new Date(year, month, 0).getDate();
    return `${monthKey}-${String(Math.min(day, maxDay)).padStart(2, '0')}`;
}

export function listInstallments(startDate, endDate, seedMonth) {
    seedMonth = seedMonth || getMonthKeyFromDate(startDate);
    const day = getDayFromDate(startDate);
    const lastMonth = getMonthKeyFromDate(endDate);
    return listMonthKeysBetween(seedMonth, lastMonth).map((monthKey) => ({
        month: monthKey,
        date: buildDateForMonth(monthKey, day)
    }));
}

export function buildFixedBillDocId(originalGroupId, monthKey) {
    return `${originalGroupId}_${monthKey}`;
}

export function createBillPayload({ name, value, category, paid = false, isFixed = false, originalGroupId = null, month, date, endDate = null }) {
    return { name, value, category, paid, isFixed, originalGroupId, month, date, endDate };
}

export function normalizeBillDoc(doc, fallbackMonthKey = getCurrentMonthKey()) {
    const data = doc.data();
    const fallbackMonth = isValidDateString(data.date) ? getMonthKeyFromDate(data.date) : fallbackMonthKey;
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
        endDate: data.endDate || null,
        pendingSync: Boolean(doc.metadata && doc.metadata.hasPendingWrites)
    };
}

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function isPositiveFinite(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1000000000;
}

export function formatCurrency(value) {
    return 'R$ ' + value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatDate(dateStr) {
    if (!isValidDateString(dateStr)) return '';
    const [y, m, d] = dateStr.split('-');
    return `${d}/${m}/${y}`;
}

export function urlB64ToUint8Array(base64String) {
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

export function isIOSDevice() {
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isStandalonePWA() {
    return Boolean(
        (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        window.navigator.standalone === true
    );
}

export function detectPlatformLabel() {
    const ua = navigator.userAgent || '';
    const mode = isStandalonePWA() ? 'PWA' : 'Browser';
    if (isIOSDevice()) return `iOS ${mode}`;
    if (/Android/i.test(ua)) return `Android ${mode}`;
    if (/Mobile/i.test(ua)) return `Mobile ${mode}`;
    return `Desktop ${mode}`;
}

export async function computeEndpointSubId(endpoint) {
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

export function sanitizeFirestoreDocId(rawId, fallbackRef) {
    const str = String(rawId || '').trim();
    if (str && str.length <= 128 && !str.includes('/') && str !== '.' && str !== '..') {
        return str;
    }
    return fallbackRef.doc().id;
}
