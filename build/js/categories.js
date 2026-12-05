/* ========================================
   Controle Financeiro - Profile & Categories
   ======================================== */

import { DEFAULT_CATEGORIES, CUSTOM_CATS_PREFIX, getCategoryColor } from './config.js';
import { escapeHtml } from './utils.js';
import { $, state, getUserRef } from './state.js';
import { showToast, showModal, hideModal } from './ui.js';
import { getDocSmart, runFirestoreWrite } from './offline.js';

export function mergeCustomCategoriesList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const defaultLower = new Set(DEFAULT_CATEGORIES.map((c) => c.toLowerCase()));
    const seen = new Set();
    const result = [];
    for (const item of rawList) {
        const clean = String(item || '').trim().slice(0, 40);
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (defaultLower.has(lower) || seen.has(lower)) continue;
        seen.add(lower);
        result.push(clean);
        if (result.length >= 30) break;
    }
    return result;
}

export function loadCustomCategoriesLocally(uid) {
    if (!uid) return [];
    try {
        const raw = localStorage.getItem(`${CUSTOM_CATS_PREFIX}${uid}`);
        if (!raw) return [];
        return mergeCustomCategoriesList(JSON.parse(raw));
    } catch {
        return [];
    }
}

export function saveCustomCategoriesLocally(uid, list) {
    if (!uid) return;
    try {
        if (!list || list.length === 0) {
            localStorage.removeItem(`${CUSTOM_CATS_PREFIX}${uid}`);
        } else {
            localStorage.setItem(`${CUSTOM_CATS_PREFIX}${uid}`, JSON.stringify(list));
        }
    } catch {
        // Ignora indisponibilidade de localStorage
    }
}

export function getAllCategories(extraCategory = null) {
    const baseWithoutOutros = DEFAULT_CATEGORIES.filter((c) => c !== 'Outros');
    const seen = new Set(baseWithoutOutros.map((c) => c.toLowerCase()));
    seen.add('outros');

    const dynamic = [];
    const candidates = [
        ...state.customCategories,
        ...state.currentBills.map((b) => b.category),
        ...(extraCategory ? [extraCategory] : [])
    ];

    candidates.forEach((cat) => {
        const clean = String(cat || '').trim();
        if (!clean) return;
        const lower = clean.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        dynamic.push(clean);
    });

    return [...baseWithoutOutros, ...dynamic, 'Outros'];
}

export function syncCategorySelects(preferredNewCat = null, preferredEditCat = null) {
    const allCats = getAllCategories(preferredNewCat || preferredEditCat);

    const populateSelect = (selectEl, preferredValue) => {
        if (!selectEl) return;
        const currentVal = preferredValue || selectEl.value || allCats[0];
        selectEl.innerHTML = allCats
            .map((cat) => `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`)
            .join('');
        if (allCats.includes(currentVal)) {
            selectEl.value = currentVal;
        } else {
            selectEl.value = allCats[0];
        }
    };

    populateSelect($('categoryInput'), preferredNewCat);
    populateSelect($('editCategory'), preferredEditCat);

    const filterSelect = $('filterCategorySelect');
    if (filterSelect) {
        const prevFilter = state.categoryFilter || 'all';
        filterSelect.innerHTML =
            `<option value="all">Todas categorias</option>` +
            allCats.map((cat) => `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`).join('');
        if (prevFilter === 'all' || allCats.includes(prevFilter)) {
            filterSelect.value = prevFilter;
        } else {
            state.categoryFilter = 'all';
            filterSelect.value = 'all';
        }
    }
}

export function applyProfileData(data = {}) {
    if (data.appTitle && $('titleText')) {
        $('titleText').textContent = data.appTitle;
    }
    if (Array.isArray(data.customCategories)) {
        const merged = mergeCustomCategoriesList([...state.customCategories, ...data.customCategories]);
        state.customCategories = merged;
        saveCustomCategoriesLocally(state.userId, merged);
        syncCategorySelects();
    }
}

export async function loadProfileSettings() {
    try {
        const doc = await getDocSmart(getUserRef().collection('settings').doc('profile'));
        if (doc.exists) {
            applyProfileData(doc.data() || {});
        }
    } catch (err) {
        console.warn('Erro ao carregar perfil:', err);
    }
}

export function openTitleModal() {
    const input = $('titleModalInput');
    if (!input) return;
    const current = ($('titleText') ? $('titleText').textContent : '').trim();
    input.value = current && current !== 'SEU NOME' ? current : '';
    showModal('titleModal');
    if (window.lucide) lucide.createIcons({ root: $('titleModal') });
    setTimeout(() => input.focus(), 40);
}

export async function saveTitleFromModal() {
    const input = $('titleModalInput');
    const raw = input ? input.value.trim() : '';
    if (!raw) {
        showToast('Informe um nome válido.', 'warning');
        if (input) input.focus();
        return;
    }

    const trimmed = raw.slice(0, 60);
    try {
        const { queuedOffline } = await runFirestoreWrite(() =>
            getUserRef().collection('settings').doc('profile').set({ appTitle: trimmed }, { merge: true })
        );
        $('titleText').textContent = trimmed;
        hideModal('titleModal');
        showToast(queuedOffline ? 'Nome salvo no aparelho!' : 'Nome atualizado!', 'success');
    } catch {
        showToast('Erro ao salvar nome.', 'error');
    }
}

async function persistCustomCategories(nextList) {
    state.customCategories = nextList;
    saveCustomCategoriesLocally(state.userId, nextList);
    syncCategorySelects();
    if (!state.userId) return;
    try {
        await getUserRef()
            .collection('settings')
            .doc('profile')
            .set({ customCategories: nextList }, { merge: true });
    } catch {
        // Mantém no localStorage caso offline
    }
}

function renderCategoriesModalList() {
    const listEl = $('customCategoriesList');
    if (!listEl) return;

    const customItemsHtml = state.customCategories.map((cat) => {
        const color = getCategoryColor(cat);
        return `
            <div class="category-chip-item">
                <span class="category-chip-label">
                    <span class="category-dot" style="background:${color}"></span>
                    ${escapeHtml(cat)}
                </span>
                <button type="button" class="btn-remove-cat" data-cat="${escapeHtml(cat)}" title="Remover categoria">
                    <i data-lucide="trash-2"></i>
                </button>
            </div>
        `;
    });

    const defaultItemsHtml = DEFAULT_CATEGORIES.map((cat) => {
        const color = getCategoryColor(cat);
        return `
            <div class="category-chip-item">
                <span class="category-chip-label">
                    <span class="category-dot" style="background:${color}"></span>
                    ${escapeHtml(cat)}
                </span>
                <span class="category-default-tag">Padrão</span>
            </div>
        `;
    });

    listEl.innerHTML = [...customItemsHtml, ...defaultItemsHtml].join('');
    listEl.querySelectorAll('.btn-remove-cat').forEach((btn) => {
        btn.onclick = () => removeCustomCategory(btn.dataset.cat);
    });
    if (window.lucide) lucide.createIcons({ root: listEl });
}

export function openCategoryModal(targetSelectId = 'categoryInput') {
    state.lastCategorySelectTarget = targetSelectId;
    if ($('newCategoryInput')) $('newCategoryInput').value = '';
    renderCategoriesModalList();
    showModal('categoryModal');
    if (window.lucide) lucide.createIcons({ root: $('categoryModal') });
    setTimeout(() => {
        if ($('newCategoryInput')) $('newCategoryInput').focus();
    }, 40);
}

export async function addCustomCategory() {
    const input = $('newCategoryInput');
    const raw = input ? input.value.trim() : '';
    if (!raw) {
        showToast('Digite o nome da nova categoria.', 'warning');
        if (input) input.focus();
        return;
    }
    const clean = raw.slice(0, 40);
    const allLower = getAllCategories().map((c) => c.toLowerCase());
    if (allLower.includes(clean.toLowerCase())) {
        showToast('Essa categoria já existe na lista.', 'info');
        return;
    }
    if (state.customCategories.length >= 30) {
        showToast('Limite de 30 categorias personalizadas atingido.', 'warning');
        return;
    }

    const nextList = mergeCustomCategoriesList([...state.customCategories, clean]);
    await persistCustomCategories(nextList);

    if (state.lastCategorySelectTarget === 'editCategory') {
        syncCategorySelects(null, clean);
    } else {
        syncCategorySelects(clean, null);
    }

    if (input) input.value = '';
    renderCategoriesModalList();
    showToast(`Categoria "${clean}" criada!`, 'success');
}

export async function removeCustomCategory(catName) {
    const nextList = state.customCategories.filter((c) => c.toLowerCase() !== String(catName || '').toLowerCase());
    await persistCustomCategories(nextList);
    renderCategoriesModalList();
    showToast(`Categoria "${catName}" removida.`, 'info');
}
