/* ========================================
   Controle Financeiro - Config & Constants
   ======================================== */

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

export const auth = firebase.auth();
export const db = firebase.firestore();

export const persistenceState = {
    enabled: false
};

// Cache local ilimitado (IndexedDB) + transporte long-polling resiliente para sync em tempo real entre dispositivos
try {
    db.settings({
        cacheSizeBytes: firebase.firestore.CACHE_SIZE_UNLIMITED,
        experimentalForceLongPolling: true,
        useFetchStreams: false
    });
} catch {
    // Ignora se já inicializado
}

const isIOSRuntime =
    typeof navigator !== 'undefined' &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

// No iOS/WebKit PWA usa persistência direta single-tab para evitar contenção de lock multi-abas no onSnapshot
export const persistenceReady = db
    .enablePersistence(isIOSRuntime ? undefined : { synchronizeTabs: true })
    .then(() => {
        persistenceState.enabled = true;
    })
    .catch((err) => {
        // Múltiplas abas sem suporte ou navegação privada sem IndexedDB
        persistenceState.enabled = false;
        console.warn('Persistência offline indisponível:', err && err.code ? err.code : err);
    });

export const DEFAULT_CATEGORIES = [
    'Moradia',
    'Alimentação',
    'Transporte',
    'Lazer',
    'Fatura',
    'Boleto',
    'Empréstimos',
    'Compras Online',
    'Outros'
];

export const CATEGORY_COLORS = {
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

export function getCategoryColor(category) {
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

    // Fallback: cor vibrante determinística para qualquer categoria personalizada
    let hash = 0;
    for (let i = 0; i < lower.length; i++) {
        hash = lower.charCodeAt(i) + ((hash << 5) - hash);
    }
    return `hsl(${Math.abs(hash) % 360}, 75%, 60%)`;
}

export const MAX_FIXED_MONTHS = 120;
export const MAX_TEXT_LENGTH = 120;
export const VAPID_PUBLIC_KEY = 'BJ1sWtHHRQdhp7CxYcy6C-k8Kbzsz6rhXMJyUF_E20cA3qD-Rb51xAwNPdIJ0T_Fad3_eDgpriRhAZsA7vWPplg';
export const PUSH_OPTOUT_PREFIX = 'financas_push_optout_';
export const CUSTOM_CATS_PREFIX = 'financas_custom_cats_';
export const HIDE_VALUES_KEY = 'financas_hide_values';
export const PC_MODE_KEY = 'financas_pc_mode';
export const SPLASH_SESSION_KEY = 'financas_splash_shown_v2';
export const LEDGER_STORAGE_PREFIX = 'financas_ledger_v1_';
