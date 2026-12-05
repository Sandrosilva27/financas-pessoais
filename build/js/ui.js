/* ========================================
   Controle Financeiro - UI, Splash & Modes
   ======================================== */

import { HIDE_VALUES_KEY, PC_MODE_KEY, SPLASH_SESSION_KEY } from './config.js';
import { escapeHtml } from './utils.js';
import { $, state } from './state.js';

// ---- Toast, Spinner & Modals ----

export function showToast(message, type = 'info') {
    const container = $('toast-container');
    if (!container) return;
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
    if (window.lucide) lucide.createIcons({ root: toast });

    requestAnimationFrame(() => {
        requestAnimationFrame(() => toast.classList.add('show'));
    });

    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 3500);
}

export function showLoading() {
    const overlay = $('loading-overlay');
    if (overlay) overlay.classList.add('active');
}

export function hideLoading() {
    const overlay = $('loading-overlay');
    if (overlay) overlay.classList.remove('active');
}

export function showConfirm(message) {
    return new Promise((resolve) => {
        $('confirmMessage').textContent = message;
        const modal = $('confirmModal');
        modal.classList.add('active');

        const cleanup = () => modal.classList.remove('active');

        $('confirmYes').onclick = () => { cleanup(); resolve(true); };
        $('confirmNo').onclick = () => { cleanup(); resolve(false); };
    });
}

export function askFixedScopeChoice({ title, message, options }) {
    return new Promise((resolve) => {
        const modal = $('fixedScopeModal');
        const titleEl = $('fixedScopeTitle');
        const msgEl = $('fixedScopeMessage');
        const optionsEl = $('fixedScopeOptions');
        const cancelBtn = $('fixedScopeCancel');

        if (!modal || !optionsEl || !cancelBtn) {
            resolve(null);
            return;
        }

        if (titleEl) {
            titleEl.innerHTML = `<i data-lucide="repeat"></i> ${escapeHtml(title || 'Conta Fixa')}`;
        }
        if (msgEl) {
            msgEl.textContent = message || 'Como deseja aplicar esta ação?';
        }

        optionsEl.innerHTML = '';
        let settled = false;

        const finish = (choice) => {
            if (settled) return;
            settled = true;
            modal.classList.remove('active');
            resolve(choice);
        };

        options.forEach((opt) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn-scope-option scope-${opt.variant || 'secondary'}`;
            btn.innerHTML = `<i data-lucide="${escapeHtml(opt.icon || 'check')}"></i><span>${escapeHtml(opt.label)}</span>`;
            btn.onclick = () => finish(opt.value);
            optionsEl.appendChild(btn);
        });

        cancelBtn.onclick = () => finish(null);
        modal.onclick = (e) => {
            if (e.target === modal) finish(null);
        };

        modal.classList.add('active');
        if (window.lucide) lucide.createIcons({ root: modal });
    });
}

export function showModal(id) {
    const el = $(id);
    if (el) el.classList.add('active');
}

export function hideModal(id) {
    const el = $(id);
    if (el) el.classList.remove('active');
}

// ---- Frame Screen Loading (WebP, 1x por sessão) ----

const FRAME_TOTAL = 150;
const FRAME_FPS = 38;
const preloadedFrames = [];
let preloadedFramesCount = 0;
let preloadedFrameErrors = 0;
let framesPreloadStarted = false;

let animacaoLoadingConcluida = false;
let callbackAoConcluirAnimacao = null;
let loadingRunId = 0;
let hideLoadingTimer = null;

function hasShownSplashInSession() {
    try {
        return sessionStorage.getItem(SPLASH_SESSION_KEY) === '1';
    } catch {
        return false;
    }
}

function markSplashShownInSession() {
    try {
        sessionStorage.setItem(SPLASH_SESSION_KEY, '1');
    } catch {
        // Ignora indisponibilidade de sessionStorage
    }
}

function preloadLoadingFrames() {
    if (framesPreloadStarted || !navigator.onLine) return;
    framesPreloadStarted = true;
    for (let i = 1; i <= FRAME_TOTAL; i++) {
        const img = new Image();
        img.src = `frames/frame_${String(i).padStart(3, '0')}.webp`;
        img.onload = () => { preloadedFramesCount++; };
        img.onerror = () => { preloadedFrameErrors++; };
        preloadedFrames.push(img);
    }
}

export function esconderLoadingScreen() {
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

export function iniciarAnimacaoLoading() {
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

    if (!navigator.onLine || hasShownSplashInSession()) {
        animacaoLoadingConcluida = true;
        esconderLoadingScreen();
        if (callbackAoConcluirAnimacao) {
            const cb = callbackAoConcluirAnimacao;
            callbackAoConcluirAnimacao = null;
            cb();
        }
        return;
    }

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
        markSplashShownInSession();
        if (callbackAoConcluirAnimacao) {
            const cb = callbackAoConcluirAnimacao;
            callbackAoConcluirAnimacao = null;
            cb();
        }
    };

    const animate = (timestamp) => {
        if (finalizado || thisRun !== loadingRunId) return;
        if (!navigator.onLine || preloadedFrameErrors >= 5) {
            concluir();
            return;
        }
        if (!lastTime) lastTime = timestamp;
        const delta = timestamp - lastTime;

        if (delta >= interval) {
            lastTime = timestamp - (delta % interval);
            currentFrame++;

            if (currentFrame > FRAME_TOTAL) {
                if (preloadedFrames[FRAME_TOTAL - 1] && preloadedFrames[FRAME_TOTAL - 1].complete) {
                    animImg.src = preloadedFrames[FRAME_TOTAL - 1].src;
                }
                setTimeout(concluir, 250);
                return;
            }

            const nextImg = preloadedFrames[currentFrame - 1];
            if (nextImg && nextImg.complete && nextImg.naturalWidth > 0) {
                animImg.src = nextImg.src;
            }
        }
        requestAnimationFrame(animate);
    };

    const checkAndStart = () => {
        if (finalizado || thisRun !== loadingRunId) return;
        if (!navigator.onLine || preloadedFrameErrors >= 3) {
            concluir();
            return;
        }
        if (preloadedFramesCount >= 5 || (preloadedFrames[0] && preloadedFrames[0].complete && preloadedFrames[0].naturalWidth > 0)) {
            if (preloadedFrames[0]) {
                animImg.src = preloadedFrames[0].src;
            }
            requestAnimationFrame(animate);
        } else {
            setTimeout(checkAndStart, 35);
        }
    };
    checkAndStart();

    setTimeout(concluir, 7000);
}

export function executarAposLoading(fn) {
    if (animacaoLoadingConcluida) {
        fn();
    } else {
        callbackAoConcluirAnimacao = fn;
    }
}

// ---- Desktop Mode & Privacy Visual Mode ----

export function applyPcMode(enabled) {
    document.body.classList.toggle('pc-layout', Boolean(enabled));
    const toggle = $('pcModeToggle');
    if (toggle) {
        toggle.checked = Boolean(enabled);
    }
}

export function initPcMode() {
    let saved = null;
    try {
        saved = localStorage.getItem(PC_MODE_KEY);
    } catch {
        saved = null;
    }

    if (saved === '1' || saved === '0') {
        applyPcMode(saved === '1');
    } else {
        applyPcMode(window.innerWidth >= 1024);
    }

    if (window.matchMedia) {
        const mq = window.matchMedia('(min-width: 1024px)');
        const onViewportChange = (e) => {
            let explicit = null;
            try {
                explicit = localStorage.getItem(PC_MODE_KEY);
            } catch {
                explicit = null;
            }
            if (explicit !== '1' && explicit !== '0') {
                applyPcMode(e.matches);
            }
        };
        if (mq.addEventListener) {
            mq.addEventListener('change', onViewportChange);
        }
    }
}

export function applyHideValues(hidden) {
    document.body.classList.toggle('hide-values', hidden);
    const btn = $('btnToggleHideValues');
    if (btn) {
        btn.classList.toggle('active', hidden);
        btn.innerHTML = hidden ? '<i data-lucide="eye-off"></i>' : '<i data-lucide="eye"></i>';
        btn.title = hidden ? 'Mostrar valores (Alt+P)' : 'Ocultar valores (Alt+P)';
        if (window.lucide) lucide.createIcons({ root: btn });
    }

    // Limpa imediatamente qualquer tooltip aberto no Chart.js para evitar vazamento visual
    if (state.chart) {
        try {
            state.chart.setActiveElements([]);
            if (state.chart.tooltip && state.chart.tooltip.setActiveElements) {
                state.chart.tooltip.setActiveElements([], { x: 0, y: 0 });
            }
            state.chart.update('none');
        } catch {
            // Ignora se o canvas ainda não estiver anexado
        }
    }
}

export function toggleHideValues() {
    const next = !document.body.classList.contains('hide-values');
    applyHideValues(next);
    try {
        localStorage.setItem(HIDE_VALUES_KEY, next ? '1' : '0');
    } catch {
        // Ignora indisponibilidade de localStorage
    }
}

export function initPrivacyVisualMode() {
    let hidden = false;
    try {
        hidden = localStorage.getItem(HIDE_VALUES_KEY) === '1';
    } catch {
        hidden = false;
    }
    applyHideValues(hidden);
}
