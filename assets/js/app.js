/* ==========================================================================
   HOMEWISE — CONTRÔLEUR PRINCIPAL (assets/js/app.js)
   ========================================================================== */
/* global window, document, navigator, fetch, AbortController, localStorage,
   sessionStorage, setTimeout, clearTimeout, Blob, URL, FileReader, Notification */

(function () {
    'use strict';

    const Storage = window.HomeWiseStorage;
    const Charts = window.HomeWiseCharts;
    const SelfHeal = window.HomeWiseSelfHeal;
    const Api = window.HomeWiseApi;

    const SYNC_ENDPOINT = '/api/v1/sync';
    const CHANNELS = ['M-Pesa', 'Airtel Money', 'Espèces'];
    const AUTH_TOKEN_KEY = 'homewise_api_token';
    const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const JC_CONFIG = Object.freeze({
        name: 'JC',
        fullName: 'Assistante budgétaire Jécolia',
        primeOnly: true,
        upgradeTab: 'compte',
        launcherLabel: 'Demander à JC',
        unavailableMessage: 'JC est réservée aux comptes Prime.'
    });

    let root = null;
    let authTokenMemory = '';
    let deferredInstallPrompt = null;
    let passwordResetToken = '';
    let verifiedPrimeAccountId = null;
    let currentEntryTab = 'entree';
    let currentNavTab = 'accueil';
    let currentPortalPane = 0;
    let matelasActionMode = null;
    let syncRunning = false;

    function isSafeKey(key) {
        return typeof key === 'string' && key.length > 0 && !DANGEROUS_KEYS.has(key);
    }

    function isPackagedApp() {
        return window.location.protocol === 'file:' || window.location.hostname === 'appassets.androidplatform.net';
    }

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
    });

    async function triggerPwaInstall() {
        if (!deferredInstallPrompt) {
            showToast('Pour installer HomeWise, ouvre le menu du navigateur puis choisis « Installer l’application ».', 'info');
            return;
        }

        const installPrompt = deferredInstallPrompt;
        deferredInstallPrompt = null;
        try {
            await installPrompt.prompt();
            const choice = await installPrompt.userChoice;
            showToast(choice?.outcome === 'accepted'
                ? 'Installation de HomeWise lancée.'
                : 'Installation annulée.');
        } catch (error) {
            console.warn('[HomeWise] Installation PWA impossible :', error);
            showToast('Installation indisponible pour le moment. Utilise le menu du navigateur.', 'warning');
        }
    }

    async function enableBudgetNotifications() {
        if (!('Notification' in window)) {
            showToast('Les notifications ne sont pas prises en charge par ce navigateur.', 'warning');
            return;
        }

        if (window.Notification.permission === 'denied') {
            showToast('Les notifications sont bloquées dans les réglages du navigateur.', 'warning');
            return;
        }

        try {
            const permission = window.Notification.permission === 'granted'
                ? 'granted'
                : await window.Notification.requestPermission();
            if (permission !== 'granted') {
                showToast('Autorisation des notifications non accordée.', 'warning');
                return;
            }

            const button = document.getElementById('btn-enable-notifications');
            if (button) button.textContent = 'Rappels activés';
            showToast('Notifications activées pour les échéances HomeWise.');
        } catch (error) {
            console.warn('[HomeWise] Autorisation des notifications impossible :', error);
            showToast('Impossible d’activer les notifications sur cet appareil.', 'warning');
        }
    }

    function getAuthToken() {
        try {
            return sessionStorage.getItem(AUTH_TOKEN_KEY) || authTokenMemory || '';
        } catch (_) {
            return authTokenMemory || '';
        }
    }

    function setAuthToken(token) {
        authTokenMemory = token || '';
        if (root) delete root.authToken;
        try {
            if (token) sessionStorage.setItem(AUTH_TOKEN_KEY, token);
            else sessionStorage.removeItem(AUTH_TOKEN_KEY);
        } catch (_) {}
    }

    async function apiRequest(method, path, body, authRequired, timeoutMs) {
        const headers = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const token = getAuthToken();
        if (authRequired && token) headers.Authorization = `Bearer ${token}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(Api ? Api.resolve(path) : path, {
                method,
                headers,
                body: body !== undefined ? JSON.stringify(body) : undefined,
                signal: controller.signal
            });
            let data = {};
            try { data = await response.json(); } catch (_) {}
            return { ok: response.ok, status: response.status, data };
        } finally {
            clearTimeout(timer);
        }
    }

    const postApi = (path, body, authRequired = false) => apiRequest('POST', path, body, authRequired, 5000);
    const getApi = (path, authRequired = false) => apiRequest('GET', path, undefined, authRequired, 8000);

    if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    function formatStatusLabel(status) {
        if (status === 'verifie') return 'Vérifié';
        if (status === 'en_attente') return 'En attente';
        if (status === 'a_renouveler') return 'À renouveler';
        return status || 'En attente';
    }


function createAccountData(opts = {}) {

    // ---------------------------------------------------------
    // 1. Vérification des options reçues
    // ---------------------------------------------------------

    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
        opts = {};
    }

    // Convertit une valeur en nombre et applique des limites.
    function safeNumber(value, fallback, min = 0) {
        if (typeof value !== 'number' && typeof value !== 'string') return fallback;
        if (typeof value === 'string' && value.trim() === '') return fallback;
        const number = Number(value);

        if (!Number.isFinite(number) || number < min) {
            return fallback;
        }

        return number;
    }

    // ---------------------------------------------------------
    // 2. Configuration générale du compte
    // ---------------------------------------------------------

    const refCurrency = opts.currency === 'CDF' ? 'CDF' : 'USD';

    const defaultTarget = refCurrency === 'USD' ? 20 : 56000;

    const defaultWeeklyBudget = refCurrency === 'USD' ? 45 : 126000;

    const requestedStudentId =
        typeof opts.studentId === 'string' && opts.studentId.trim()
            ? opts.studentId.trim()
            : typeof opts.accountId === 'string' && opts.accountId.trim()
                ? opts.accountId.trim()
                : '';
    const studentId = isSafeKey(requestedStudentId)
        ? requestedStudentId
        : Storage.generateUuid();

    const authSalt =
        typeof opts.authSalt === 'string' && opts.authSalt
            ? opts.authSalt
            : Storage.generateSalt();

    const nowIso =
        typeof opts.updatedAt === 'string' && !Number.isNaN(Date.parse(opts.updatedAt))
            ? opts.updatedAt
            : new Date().toISOString();

    // ---------------------------------------------------------
    // 3. Informations d'authentification
    // ---------------------------------------------------------

    const pinSeed = Number.parseInt(Storage.generateSalt().slice(0, 8), 16);
    const generatedPin = String(
        Number.isFinite(pinSeed) ? pinSeed % 10000 : Math.floor(Math.random() * 10000)
    ).padStart(4, '0');
    const suppliedPin = opts.pin === undefined || opts.pin === null
        ? ''
        : String(opts.pin).trim();
    // Keep PINs exactly four digits. Never truncate a longer or malformed value.
    const rawPin = /^\d{4}$/.test(suppliedPin) ? suppliedPin : generatedPin;

    const rawPass =
        opts.password !== undefined &&
        opts.password !== null &&
        String(opts.password) !== ''
            ? String(opts.password)
            : Storage.generateUuid();

    const passwordHash =
        typeof opts.passwordHash === 'string' && opts.passwordHash
            ? opts.passwordHash
            : Storage.fallbackHashHex(`${authSalt}:${rawPass}`);

    const pinHash =
        typeof opts.pinHash === 'string' && opts.pinHash
            ? opts.pinHash
            : Storage.fallbackHashHex(`${authSalt}:${rawPin}`);

    // ---------------------------------------------------------
    // 4. Soldes financiers initiaux
    // ---------------------------------------------------------

    const initialReserve = safeNumber(
        opts.matelasBalance,
        0
    );

    const matelasTarget = safeNumber(
        opts.matelasTarget,
        defaultTarget,
        Number.EPSILON
    );

    const rate = safeNumber(
        opts.rate,
        2800,
        100
    );

    const mpesaBalance = safeNumber(
        opts.mpesaBalance,
        0
    );

    const airtelBalance = safeNumber(
        opts.airtelBalance,
        0
    );

    const cashBalance = safeNumber(
        opts.cashBalance,
        0
    );

    // ---------------------------------------------------------
    // 5. Construction du compte
    // ---------------------------------------------------------

    return {
        studentId,
        accountId: studentId,

        name:
            typeof opts.name === 'string' && opts.name.trim()
                ? opts.name.trim()
                : 'Profil local',

        contact:
            typeof opts.contact === 'string'
                ? opts.contact.trim()
                : '',

        authSalt,
        passwordHash,
        pinHash,

        university:
            typeof opts.university === 'string' && opts.university.trim()
                ? opts.university.trim()
                : 'Université de Kinshasa (UNIKIN)',

        level:
            typeof opts.level === 'string' && opts.level.trim()
                ? opts.level.trim()
                : 'L2 Sciences',

        matricule:
            typeof opts.matricule === 'string' && opts.matricule.trim()
                ? opts.matricule.trim()
                : (
                    'ETU-2026-' +
                    Math.floor(15000 + Math.random() * 84999)
                ),

        academicYear:
            typeof opts.academicYear === 'string' && opts.academicYear.trim()
                ? opts.academicYear.trim()
                : '2026-2027',

        // Un compte nouvellement créé reste en attente
        // sauf si un statut explicite est fourni.
        verificationStatus:
            typeof opts.verificationStatus === 'string'
                ? opts.verificationStatus
                : 'en_attente',

        isSynced: Boolean(opts.isSynced),
        localOnly: opts.localOnly === true,

        updatedAt: nowIso,

        lastSyncAt:
            typeof opts.lastSyncAt === 'string'
                ? opts.lastSyncAt
                : null,

        simDay: 1,

        // -----------------------------------------------------
        // 6. Défi de discipline budgétaire
        // -----------------------------------------------------

        challenge: {
            streakDays: 0,
            bestStreak: 0,
            validatedDays: [],
            shield7dUnlocked: false
        },

        // -----------------------------------------------------
        // 7. Paramètres financiers
        // -----------------------------------------------------

        settings: {
            currency: refCurrency,
            rate,
            rhythmThreshold: 0.80,
            weekDaysRemaining: 6,
            weeklyBudgetAnchor: safeNumber(
                opts.weeklyBudgetAnchor,
                defaultWeeklyBudget,
                Number.EPSILON
            )
        },

        // -----------------------------------------------------
        // 8. Périodes académiques
        // -----------------------------------------------------

        activePeriodId: 'per-s1-cours',

        periods: [
            {
                id: 'per-s1-cours',
                label: 'Semestre 1 - Cours',
                type: 'cours'
            },
            {
                id: 'per-examens',
                label: 'Session Examens',
                type: 'examens'
            },
            {
                id: 'per-vacances',
                label: 'Vacances',
                type: 'vacances'
            }
        ],

        // -----------------------------------------------------
        // 9. Répartition des soldes par canal
        // -----------------------------------------------------

        channelBalances: {
            'M-Pesa': mpesaBalance,
            'Airtel Money': airtelBalance,
            'Espèces': cashBalance
        },

        // -----------------------------------------------------
        // 10. Matelas de sécurité
        // -----------------------------------------------------

        matelas: {
            id: Storage.generateUuid(),
            studentId,

            protected: true,

            balance: initialReserve,

            target: matelasTarget,

            needsReconstitutionAlert: false,

            history: initialReserve > 0
                ? [
                    {
                        id: Storage.generateUuid(),
                        day: 1,
                        kind: 'topup',
                        amount: initialReserve,
                        currency: refCurrency,
                        channel: 'Matelas Unforeseen',
                        reason: 'Matelas unforeseen protégé initial'
                    }
                ]
                : []
        },

        // -----------------------------------------------------
        // 11. Données de gestion
        // -----------------------------------------------------

        entries: [],

        reminders: [],

        collections: [],

        // -----------------------------------------------------
        // 12. Statut Premium
        // -----------------------------------------------------

        isPro: Boolean(opts.isPro),

        proRequestStatus:
            typeof opts.proRequestStatus === 'string'
                ? opts.proRequestStatus
                : null,

        // -----------------------------------------------------
        // 13. Synchronisation
        // -----------------------------------------------------

        syncQueue: [],

        syncedKeys: []
    };
}


    async function hydrateAccountHashes(acc, rawPin, rawPassword) {
        if (!acc.authSalt) acc.authSalt = Storage.generateSalt();
        if (rawPin) acc.pinHash = await Storage.hashSecret(rawPin, acc.authSalt);
        if (rawPassword) acc.passwordHash = await Storage.hashSecret(rawPassword, acc.authSalt);
    }

    function createDefaultRootState() {
        const initialAccount = createAccountData({
            studentId: Storage.generateUuid(),
            name: 'Profil local',
            contact: '',
            password: Storage.generateUuid(),
            verificationStatus: 'en_attente',
            isSynced: false
        });
        return {
            isOnline: false,
            isAuthenticated: false,
            isLocked: false,
            viewportMode: 'compact',
            theme: 'light',
            activeAccountId: initialAccount.studentId,
            accounts: { [initialAccount.studentId]: initialAccount }
        };
    }

    function normalizeRootObject(parsed, fallback) {
        if (!parsed || typeof parsed !== 'object' || !parsed.accounts || typeof parsed.accounts !== 'object') {
            return fallback;
        }
        const accounts = {};
        for (const [key, account] of Object.entries(parsed.accounts)) {
            if (!isSafeKey(key) || !account || typeof account !== 'object') continue;
            const copy = { ...account };
            delete copy.pinHint;
            accounts[key] = copy;
        }
        const ids = Object.keys(accounts);
        if (!ids.length) return fallback;
        return {
            isOnline: typeof parsed.isOnline === 'boolean' ? parsed.isOnline : fallback.isOnline,
            isAuthenticated: typeof parsed.isAuthenticated === 'boolean' ? parsed.isAuthenticated : false,
            isLocked: Boolean(parsed.isLocked),
            viewportMode: parsed.viewportMode === 'fullscreen' ? 'fullscreen' : 'compact',
            theme: parsed.theme === 'dark' ? 'dark' : 'light',
            activeAccountId: isSafeKey(parsed.activeAccountId) && accounts[parsed.activeAccountId]
                ? parsed.activeAccountId
                : ids[0],
            accounts
        };
    }

    root = Storage.loadFromLocalSync(createDefaultRootState, normalizeRootObject);
    if (SelfHeal) {
        root = SelfHeal.runFullSystemRepair(root, createDefaultRootState).repairedRoot;
    }

    function saveRootState() {
        return Storage.saveToLocalAndIdb(root);
    }

    function applyTheme(themeName) {
        const mode = themeName === 'dark' ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', mode);
        document.querySelector('meta[name="theme-color"]')?.setAttribute('content', mode === 'dark' ? '#090D16' : '#123A63');
        root.theme = mode;
        const btnTheme = document.getElementById('btn-toggle-theme');
        if (btnTheme) btnTheme.textContent = mode === 'dark' ? 'Clair' : 'Sombre';
    }

    function setViewportMode(mode) {
        const targetMode = mode === 'fullscreen' ? 'fullscreen' : 'compact';
        const appEl = document.getElementById('app');
        const btn = document.getElementById('btn-viewport-mode');
        const portalBtn = document.getElementById('portal-btn-viewport');
        const navInner = document.querySelector('#official-bottom-nav > div');
        if (!appEl) return;

        if (targetMode === 'fullscreen') {
            appEl.classList.remove('compact-mode');
            appEl.classList.add('fullscreen-mobile-mode');
            if (btn) btn.textContent = 'Plein écran';
            if (portalBtn) portalBtn.textContent = 'Plein écran';
            if (navInner) navInner.style.maxWidth = '56rem';
        } else {
            appEl.classList.remove('fullscreen-mobile-mode');
            appEl.classList.add('compact-mode');
            if (btn) btn.textContent = 'Centré';
            if (portalBtn) portalBtn.textContent = 'Centré';
            if (navInner) navInner.style.maxWidth = '452px';
        }
        root.viewportMode = targetMode;
    }

    function setBottomNavTab(tabName) {
        currentNavTab = tabName;
        const views = {
            accueil: document.getElementById('tab-view-accueil'),
            carnet: document.getElementById('tab-view-carnet'),
            rappels: document.getElementById('tab-view-rappels'),
            compte: document.getElementById('tab-view-compte')
        };
        Object.entries(views).forEach(([key, el]) => {
            if (!el) return;
            const show = key === tabName;
            el.classList.toggle('hidden', !show);
            el.setAttribute('aria-hidden', String(!show));
            if (show) {
                el.classList.remove('tab-pane');
                void el.offsetWidth;
                el.classList.add('tab-pane');
            }
        });
        document.querySelectorAll('.bottom-nav-btn').forEach((btn) => {
            const active = btn.dataset.navTab === tabName;
            btn.classList.toggle('active', active);
            if (active) btn.setAttribute('aria-current', 'page');
            else btn.removeAttribute('aria-current');
        });
    }

    function getActiveAccount() {
        if (!isSafeKey(root.activeAccountId) || !Object.prototype.hasOwnProperty.call(root.accounts, root.activeAccountId)) {
            root.activeAccountId = Object.keys(root.accounts)[0];
        }
        return root.accounts[root.activeAccountId];
    }

    function showToast(message, type = 'info') {
        const banner = document.getElementById('toast-banner');
        const msgEl = document.getElementById('toast-message');
        if (!banner || !msgEl) return;
        msgEl.textContent = message;
        banner.style.backgroundColor = 'var(--surface)';
        banner.style.color = type === 'error' ? 'var(--danger)' : type === 'warning' ? 'var(--warning)' : 'var(--brand)';
        banner.style.border = '1px solid ' + (type === 'error' ? '#FCA5A5' : type === 'warning' ? '#FCD34D' : 'var(--border-strong)');
        banner.classList.remove('hidden');
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function enqueueSyncOperation(acc, opType, payload) {
        const nowIso = new Date().toISOString();
        acc.isSynced = false;
        acc.updatedAt = nowIso;
        acc.syncQueue.push({
            syncKey: `${acc.studentId}:${opType}:${Storage.generateUuid()}`,
            studentId: acc.studentId,
            opType,
            day: acc.simDay,
            updatedAt: nowIso,
            payload
        });
    }

    async function tryPostBatchToBackend(acc, batchItems) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        // Les empreintes de mot de passe et de PIN ne quittent jamais l'appareil.
        const { passwordHash, pinHash, authSalt, ...safeSnapshot } = acc;
        try {
            const res = await fetch(Api ? Api.resolve(SYNC_ENDPOINT) : SYNC_ENDPOINT, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(getAuthToken() ? { Authorization: `Bearer ${getAuthToken()}` } : {})
                },
                body: JSON.stringify({
                    studentId: acc.studentId,
                    matricule: acc.matricule,
                    operations: batchItems,
                    snapshot: safeSnapshot,
                    baseUpdatedAt: acc.remoteSnapshotUpdatedAt || null
                }),
                signal: controller.signal
            });
            let data = {};
            try { data = await res.json(); } catch (_) {}
            if (!res.ok) {
                return { ok: false, remote: false, reason: `http_${res.status}`, status: res.status, data };
            }
            acc.remoteSnapshotUpdatedAt = data.updatedAt || data.snapshotUpdatedAt || new Date().toISOString();
            return { ok: true, remote: true, data };
        } catch (_) {
            return { ok: false, remote: false, reason: 'network_or_api_unavailable' };
        } finally {
            clearTimeout(timer);
        }
    }

    // Une seule synchronisation à la fois, et seulement avec un compte cloud connecté.
    async function runIdempotentSync() {
        if (syncRunning || !getAuthToken()) return;
        syncRunning = true;
        try {
            await performSync();
        } finally {
            syncRunning = false;
        }
    }

    async function performSync() {
        const acc = getActiveAccount();
        if (!root.isOnline) {
            showToast('Mode hors ligne actif : active « En ligne » pour synchroniser.', 'warning');
            return;
        }
        const pending = acc.syncQueue.slice();
        const processedCount = pending.filter((item) => !acc.syncedKeys.includes(item.syncKey)).length;
        const backendResult = await tryPostBatchToBackend(acc, pending);

        if (!backendResult.ok) {
            acc.isSynced = false;
            saveRootState();
            render();
            if (backendResult.status === 409 && backendResult.data?.snapshot) {
                // Copie de sécurité de la version locale avant de la remplacer.
                try {
                    localStorage.setItem('homewise-conflit-' + acc.studentId, JSON.stringify(acc));
                } catch (_) {
                    showToast('Copie locale impossible : rien n’a été remplacé.', 'error');
                    return;
                }
                await restoreCloudAccount(acc, backendResult.data.snapshot, null, null, backendResult.data.updatedAt);
                render();
                showToast('Conflit détecté : version distante chargée. Votre version locale est gardée en copie.', 'warning');
                return;
            }
            showToast('Synchronisation impossible : les opérations restent dans la file pour une nouvelle tentative.', 'warning');
            return;
        }

        // Seules les opérations réellement envoyées quittent la file.
        const sentKeys = new Set(pending.map((item) => item.syncKey));
        for (const key of sentKeys) {
            if (!acc.syncedKeys.includes(key)) acc.syncedKeys.push(key);
        }
        acc.syncQueue = acc.syncQueue.filter((item) => !sentKeys.has(item.syncKey));
        acc.isSynced = acc.syncQueue.length === 0;
        acc.updatedAt = new Date().toISOString();
        acc.lastSyncAt = backendResult.remote ? `Jour ${acc.simDay} • Cloud PG OK` : `Jour ${acc.simDay} • IndexedDB OK`;

        saveRootState();
        render();
        if (backendResult.remote && getAuthToken()) {
            try {
                const statusResult = await getApi('/api/v1/account/status', true);
                if (statusResult.ok) {
                    acc.primeMerit = statusResult.data.merit || acc.primeMerit || null;
                    saveRootState();
                    render();
                }
            } catch (_) {}
        }
        showToast(processedCount > 0
            ? `Synchronisé : ${processedCount} opération(s) confirmée(s).`
            : 'Compte synchronisé.');
    }

    async function restoreCloudAccount(acc, snapshot, password, pin, updatedAt) {
        if (!snapshot || typeof snapshot !== 'object') return false;
        const preserved = {
            authSalt: acc.authSalt,
            passwordHash: acc.passwordHash,
            pinHash: acc.pinHash,
            syncQueue: Array.isArray(acc.syncQueue) ? acc.syncQueue : [],
            syncedKeys: Array.isArray(acc.syncedKeys) ? acc.syncedKeys : [],
            isPro: Boolean(acc.isPro),
            proRequestStatus: acc.proRequestStatus,
            primeMerit: acc.primeMerit || null
        };
        Object.assign(acc, snapshot);
        Object.assign(acc, preserved);
        acc.studentId = remoteUserId(acc, snapshot);
        acc.accountId = acc.studentId;
        acc.isSynced = preserved.syncQueue.length === 0;
        acc.remoteSnapshotUpdatedAt = updatedAt || acc.remoteSnapshotUpdatedAt || null;
        if (SelfHeal) SelfHeal.repairAccountIntegrity(acc);
        await hydrateAccountHashes(acc, pin || null, password);
        saveRootState();
        return true;
    }

    function remoteUserId(acc, snapshot) {
        return snapshot.studentId || snapshot.accountId || acc.studentId;
    }

    function convertAmount(amount, fromCurrency, toCurrency, rate) {
        const val = Number(amount) || 0;
        const r = Math.max(1, Number(rate) || 2800);
        if (fromCurrency === toCurrency) return val;
        if (fromCurrency === 'USD' && toCurrency === 'CDF') return val * r;
        if (fromCurrency === 'CDF' && toCurrency === 'USD') return val / r;
        return val;
    }

    function formatMoney(amount, currency) {
        const val = Number(amount) || 0;
        if (currency === 'USD') {
            return val.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' $';
        }
        return Math.round(val).toLocaleString('fr-FR') + ' FC';
    }

    // ===== FIN DE LA PARTIE 1 : la partie 2 se colle juste en dessous =====
    // ===== PARTIE 2 : assistante JC, rythme budgétaire, écrans =====

    function canUseJc(acc) {
        return !JC_CONFIG.primeOnly || Boolean(
            root.isAuthenticated &&
            getAuthToken() &&
            verifiedPrimeAccountId === acc?.studentId
        );
    }

    function configureJcInterface(acc) {
        const available = canUseJc(acc);
        const launcher = document.getElementById('jc-assistant-launcher');
        const navJc = document.querySelector('[data-nav-tab="jc"]');
        const panel = document.getElementById('jc-assistant-panel');

        if (launcher) {
            launcher.classList.toggle('hidden', !root.isAuthenticated);
            const label = launcher.querySelector('span:last-child');
            if (label) label.textContent = available ? JC_CONFIG.launcherLabel : 'JC — Réservée Prime';
            launcher.setAttribute('aria-disabled', available ? 'false' : 'true');
        }
        if (navJc) {
            navJc.classList.toggle('jc-disabled', !available);
            navJc.setAttribute('aria-disabled', available ? 'false' : 'true');
            const label = navJc.querySelector('span:last-child');
            if (label) label.textContent = available ? JC_CONFIG.name : 'JC · Prime';
        }
        if (!available && panel) panel.classList.add('hidden');
    }

    function addJcMessage(message, sender = 'assistant') {
        const messages = document.getElementById('jc-assistant-messages');
        if (!messages) return null;
        const item = document.createElement('div');
        item.className = `jc-message jc-message--${sender}`;
        item.textContent = String(message || '');
        messages.appendChild(item);
        messages.scrollTop = messages.scrollHeight;
        return item;
    }

    function plural(count, word) {
        return `${count} ${word}${count > 1 ? 's' : ''}`;
    }

    let jcProviderRefreshPromise = null;
    async function refreshJcProviders() {
        const select = document.getElementById('jc-provider-select');
        const status = document.getElementById('jc-provider-status');
        if (!select || !status || jcProviderRefreshPromise) return jcProviderRefreshPromise;
        status.textContent = 'Vérification des fournisseurs disponibles…';
        jcProviderRefreshPromise = (async () => {
            try {
                const result = await getApi('/api/v1/jc/providers', true);
                if (!result.ok) {
                    select.disabled = true;
                    status.textContent = result.status === 403
                        ? 'L’accès Prime doit être confirmé par le serveur.'
                        : 'Impossible de vérifier les fournisseurs IA.';
                    return;
                }
                const labels = { gemini: 'Gemini', claude: 'Claude', openai: 'ChatGPT' };
                select.replaceChildren(new Option('Automatique', 'auto'));
                const providers = Array.isArray(result.data.providers) ? result.data.providers : [];
                providers.forEach((provider) => {
                    if (!labels[provider.id]) return;
                    select.add(new Option(labels[provider.id], provider.id));
                });
                select.disabled = providers.length === 0;
                status.textContent = providers.length
                    ? `Fournisseur(s) disponible(s) : ${providers.map((item) => labels[item.id]).filter(Boolean).join(', ')}. Ta question ne part qu’avec le consentement ci-dessus.`
                    : 'Aucun fournisseur IA n’est configuré sur le serveur. L’analyse locale reste disponible.';
                const localStatus = document.querySelector('.jc-local-status');
                if (localStatus) localStatus.textContent = providers.length
                    ? 'Fonction Prime : analyse locale par défaut, IA externe sur consentement.'
                    : 'Mode local : aucun fournisseur IA externe n’est configuré.';
            } catch (_) {
                select.disabled = true;
                status.textContent = 'Serveur IA inaccessible. L’analyse locale reste disponible.';
                const localStatus = document.querySelector('.jc-local-status');
                if (localStatus) localStatus.textContent = 'Serveur IA inaccessible : l’analyse locale reste disponible.';
            } finally {
                jcProviderRefreshPromise = null;
            }
        })();
        return jcProviderRefreshPromise;
    }

    function buildJcBudgetContext(acc) {
        const rhythm = computeRhythm(acc);
        const reminders = (acc.reminders || [])
            .filter((item) => item.etat !== 'confirme' && item.etat !== 'annule')
            .map((item) => Math.max(0, (Number(item.dueDay) || acc.simDay) - acc.simDay));
        return {
            currency: acc.settings.currency === 'USD' ? 'USD' : 'CDF',
            available: Math.round(rhythm.available * 100) / 100,
            spent: Math.round(rhythm.spent * 100) / 100,
            dailyLimit: Math.round((rhythm.available / rhythm.daysLeft) * 100) / 100,
            daysLeft: rhythm.daysLeft,
            reminderCount: reminders.length,
            nearestReminderDays: reminders.length ? Math.min(...reminders) : null
        };
    }

    async function askExternalJcQuestion(question) {
        const thinkingMessage = addJcMessage('JC prépare une analyse approfondie…', 'assistant');
        const shareBudget = document.getElementById('jc-share-budget')?.checked === true;
        const body = {
            question,
            provider: document.getElementById('jc-provider-select')?.value || 'auto',
            depth: document.getElementById('jc-depth-select')?.value || 'balanced',
            externalConsent: true,
            shareBudget,
            ...(shareBudget ? { budgetContext: buildJcBudgetContext(getActiveAccount()) } : {})
        };
        try {
            const result = await apiRequest('POST', '/api/v1/jc/ask', body, true, 45000);
            if (!result.ok) {
                const messages = {
                    jc_provider_not_configured: 'Aucun fournisseur IA n’est configuré côté serveur. Désactive l’envoi externe pour utiliser le mode local.',
                    jc_provider_unavailable: 'Le fournisseur sélectionné n’est pas disponible. Choisis Automatique ou un fournisseur configuré.',
                    provider_rate_limited: 'Le fournisseur IA est temporairement limité. Réessaie plus tard.'
                };
                throw new Error(messages[result.data.code] || result.data.error || 'JC ne peut pas joindre le fournisseur IA.');
            }
            const providerNames = { gemini: 'Gemini', claude: 'Claude', openai: 'ChatGPT' };
            if (thinkingMessage) {
                const detail = `${providerNames[result.data.provider] || 'IA'}${result.data.model ? ` · ${result.data.model}` : ''}`;
                thinkingMessage.textContent = `${result.data.answer}\n\nRéponse fournie par ${detail}.`;
            }
        } catch (error) {
            if (thinkingMessage) thinkingMessage.textContent = error.message || 'Connexion IA impossible. Tu peux désactiver l’envoi externe pour revenir au mode local.';
        }
    }

    function routeJcQuestion(question) {
        if (document.getElementById('jc-external-consent')?.checked) {
            void askExternalJcQuestion(question);
        } else {
            void answerJcQuestion(question);
        }
    }

    async function answerJcQuestion(question) {
        const thinkingMessage = addJcMessage('JC vérifie vos données budgétaires locales…', 'assistant');
        await new Promise((resolve) => setTimeout(resolve, 650));
        const acc = getActiveAccount();
        const rhythm = computeRhythm(acc);
        const ref = acc.settings.currency;
        const text = String(question || '').trim().toLowerCase();
        let answer = '';

        if (text.includes('acheter') || text.includes('achat') || text.includes('dépens')) {
            if (rhythm.available <= 0.009) {
                answer = 'Pour l’instant, JC vous conseille de ne pas acheter : votre solde courant est épuisé. Protégez d’abord le matelas et les échéances à venir.';
            } else {
                const daily = rhythm.available / rhythm.daysLeft;
                answer = `Oui, seulement si l’achat reste compatible avec votre limite quotidienne de ${formatMoney(daily, ref)}. Vous disposez actuellement de ${formatMoney(rhythm.available, ref)} pour ${plural(rhythm.daysLeft, 'jour')}.`;
            }
        } else if (text.includes('rythme') || text.includes('budget') || text.includes('analyse')) {
            answer = `Votre rythme est ${rhythm.label.toLowerCase()}. Vous avez dépensé ${formatMoney(rhythm.spent, ref)} sur un repère de ${formatMoney(rhythm.anchor, ref)}. Il reste ${formatMoney(rhythm.available, ref)} et ${plural(rhythm.daysLeft, 'jour')}.`;
        } else if (text.includes('échéance') || text.includes('rappel') || text.includes('prochain')) {
            const reminders = (acc.reminders || [])
                .filter((item) => item.etat !== 'confirme' && item.etat !== 'annule')
                .sort((a, b) => (a.dueDay || 0) - (b.dueDay || 0))
                .slice(0, 3);
            if (!reminders.length) {
                answer = 'Vous n’avez aucune échéance active pour le moment. Vous pouvez en ajouter une depuis le carnet.';
            } else {
                answer = 'Vos prochaines échéances sont : ' + reminders.map((item) => {
                    const days = Math.max(0, (item.dueDay || acc.simDay) - acc.simDay);
                    return `${item.title} dans ${plural(days, 'jour')}`;
                }).join(', ') + '.';
            }
        } else if (text.includes('matelas') || text.includes('réserve')) {
            answer = `Votre matelas protège actuellement ${formatMoney(acc.matelas?.balance || 0, ref)}. JC vous recommande de ne puiser dedans qu’après avoir confirmé qu’il s’agit d’un imprévu réel.`;
        } else if (text.includes('bonjour') || text.includes('merci') || text.includes('nom')) {
            answer = 'Je suis JC, l’assistante budgétaire Jécolia de HomeWise. Je peux analyser votre rythme, vos échéances et votre capacité d’achat.';
        } else {
            answer = `Je suis JC. Selon votre situation actuelle, votre solde disponible est ${formatMoney(rhythm.available, ref)} et votre rythme est ${rhythm.label.toLowerCase()}. Pour une réponse précise, demandez-moi si vous pouvez acheter, analyser votre rythme ou consulter vos échéances.`;
        }
        if (thinkingMessage) thinkingMessage.textContent = answer;
    }

    function toggleJcAssistant(forceOpen) {
        const panel = document.getElementById('jc-assistant-panel');
        const launcher = document.getElementById('jc-assistant-launcher');
        if (!panel || !launcher) return;
        if (!canUseJc(getActiveAccount())) {
            showToast(JC_CONFIG.unavailableMessage, 'warning');
            setBottomNavTab(JC_CONFIG.upgradeTab);
            return;
        }
        const open = typeof forceOpen === 'boolean' ? forceOpen : panel.classList.contains('hidden');
        panel.classList.toggle('hidden', !open);
        launcher.setAttribute('aria-expanded', open ? 'true' : 'false');
        launcher.classList.toggle('hidden', open);
        if (open) {
            void refreshJcProviders();
            setTimeout(() => document.getElementById('jc-assistant-input')?.focus(), 80);
        }
    }

    function computeWeeklyAvailableExcludedMatelas(acc) {
        let sum = 0;
        for (const ch of CHANNELS) sum += Number(acc.channelBalances[ch]) || 0;
        return Math.max(0, sum);
    }

    function computeRhythm(acc) {
        const ref = acc.settings.currency;
        const rate = acc.settings.rate;
        const available = computeWeeklyAvailableExcludedMatelas(acc);
        const daysLeft = Math.max(1, Number(acc.settings.weekDaysRemaining) || 6);
        const threshold = Math.min(1, Math.max(0.2, Number(acc.settings.rhythmThreshold) || 0.8));

        let periodSpent = 0;
        let expenseEntriesCount = 0;
        for (const e of acc.entries) {
            if (e.periodId === acc.activePeriodId && (e.type === 'depense' || e.type === 'imprevu')) {
                periodSpent += convertAmount(e.amount || 0, e.currency || ref, ref, e.rateApplied || rate);
                expenseEntriesCount++;
            }
        }

        const anchor = Math.max(available + periodSpent, Number(acc.settings.weeklyBudgetAnchor) || 1);
        const spentRatio = periodSpent / anchor;
        const dailyPace = available / daysLeft;

        let status = 'sain';
        let label = 'Sain';
        let detail = `~${formatMoney(dailyPace, ref)} / jour`;

        if (available <= 0.009 || spentRatio >= 1) {
            status = 'depassement';
            label = 'Dépassement';
            detail = 'Reste courant épuisé';
        } else if (spentRatio >= threshold || dailyPace < (anchor / 7) * 0.45) {
            status = 'tendu';
            label = 'Tendu';
            detail = `Rythme serré (${formatMoney(dailyPace, ref)} / j)`;
        }

        return {
            available,
            spent: periodSpent,
            expenseEntriesCount,
            anchor,
            daysLeft,
            status,
            label,
            detail,
            barPercent: Math.min(100, Math.round(spentRatio * 100))
        };
    }

    function ensureChallengeState(acc) {
        if (!acc.challenge || typeof acc.challenge !== 'object') {
            acc.challenge = { streakDays: 0, bestStreak: 0, validatedDays: [], shield7dUnlocked: false };
        }
        if (!Array.isArray(acc.challenge.validatedDays)) acc.challenge.validatedDays = [];
        return acc.challenge;
    }

    function validateCurrentDayChallenge(acc) {
        const ch = ensureChallengeState(acc);
        const rhythm = computeRhythm(acc);
        if (rhythm.status === 'depassement') {
            ch.streakDays = 0;
            showToast('Reste courant épuisé : la série repart à 0 jour.', 'warning');
            return;
        }
        if (!ch.validatedDays.includes(acc.simDay)) {
            ch.validatedDays.push(acc.simDay);
            ch.streakDays += 1;
            if (ch.streakDays > ch.bestStreak) ch.bestStreak = ch.streakDays;
            if (ch.streakDays >= 7) ch.shield7dUnlocked = true;
            enqueueSyncOperation(acc, 'challenge_day_validated', { day: acc.simDay, streakDays: ch.streakDays });
            showToast(`Jour ${acc.simDay} validé ! Série actuelle : ${ch.streakDays} j.`);
        } else {
            showToast(`Jour ${acc.simDay} déjà validé dans ta série.`);
        }
    }

    function renderChallenge(acc) {
        const ch = ensureChallengeState(acc);
        const rhythm = computeRhythm(acc);
        const progressCount = Math.min(7, ch.streakDays);
        const pct = Math.round((progressCount / 7) * 100);
        const alreadyValidatedToday = ch.validatedDays.includes(acc.simDay);

        document.getElementById('streak-badge').textContent = `Série : ${ch.streakDays} j`;
        document.getElementById('challenge-progress-text').textContent = `${progressCount} / 7 jours validés`;
        document.getElementById('challenge-best-text').textContent = `Record : ${ch.bestStreak} j`;
        document.getElementById('challenge-bar').style.width = `${pct}%`;

        const shieldEl = document.getElementById('shield-badge');
        if (ch.shield7dUnlocked || ch.streakDays >= 7) {
            shieldEl.textContent = 'Bouclier 7j : débloqué';
            shieldEl.style.color = '#0F766E';
        } else {
            const rem = Math.max(0, 7 - ch.streakDays);
            shieldEl.textContent = `Bouclier 7j : ${rem} j restant${rem > 1 ? 's' : ''}`;
            shieldEl.style.color = 'var(--text-muted)';
        }

        const btn = document.getElementById('btn-validate-day');
        const hintEl = document.getElementById('challenge-status-hint');
        if (rhythm.status === 'depassement') {
            btn.textContent = 'Cap dépassé';
            btn.style.backgroundColor = '#991B1B';
            hintEl.textContent = 'Dépassement détecté.';
        } else if (alreadyValidatedToday) {
            btn.textContent = `Jour ${acc.simDay} validé ✓`;
            btn.style.backgroundColor = '#1B365D';
            hintEl.textContent = 'Journée validée. Clique sur +1 jour pour continuer.';
        } else {
            btn.textContent = `Valider Jour ${acc.simDay}`;
            btn.style.backgroundColor = '#0F766E';
            hintEl.textContent = `Rythme ${rhythm.label.toLowerCase()} : valide ton Jour ${acc.simDay}.`;
        }
    }

    function renderWeeklyRecap(acc, rhythm) {
        const ref = acc.settings.currency;
        const ch = ensureChallengeState(acc);
        const activePeriod = acc.periods.find((p) => p.id === acc.activePeriodId);
        const variance = rhythm.anchor - rhythm.spent;
        const isOver = variance < -0.009;

        document.getElementById('recap-period-caption').textContent = `${activePeriod ? activePeriod.label : 'Période active'} • Jour ${acc.simDay}`;
        document.getElementById('recap-total-spent').textContent = formatMoney(rhythm.spent, ref);
        document.getElementById('recap-entries-count').textContent = `${rhythm.expenseEntriesCount} sortie${rhythm.expenseEntriesCount > 1 ? 's' : ''}`;

        const varAmtEl = document.getElementById('recap-variance-amount');
        const varLblEl = document.getElementById('recap-variance-label');
        if (isOver) {
            varAmtEl.textContent = `+${formatMoney(Math.abs(variance), ref)}`;
            varAmtEl.style.color = '#991B1B';
            varLblEl.textContent = 'Au-dessus du repère';
        } else {
            varAmtEl.textContent = `−${formatMoney(Math.max(0, variance), ref)}`;
            varAmtEl.style.color = '#0F766E';
            varLblEl.textContent = 'Marge sous repère';
        }

        document.getElementById('recap-streak-value').textContent = `${ch.streakDays} j`;
        document.getElementById('recap-streak-sub').textContent = `Record : ${ch.bestStreak} j`;
        document.getElementById('recap-anchor-line').textContent = `Repère : ${formatMoney(rhythm.anchor, ref)}`;
        document.getElementById('recap-remaining-line').textContent = `Reste : ${formatMoney(rhythm.available, ref)}`;

        const verdictBadge = document.getElementById('recap-verdict-badge');
        if (rhythm.status === 'depassement' || isOver) {
            verdictBadge.textContent = 'Écart à corriger';
            verdictBadge.style.color = '#991B1B';
        } else if (rhythm.status === 'tendu') {
            verdictBadge.textContent = 'Rythme serré';
            verdictBadge.style.color = '#92400E';
        } else {
            verdictBadge.textContent = 'Semaine maîtrisée';
            verdictBadge.style.color = '#0F766E';
        }
    }

    function triggerDueReminders(acc) {
        let triggered = 0;
        for (const r of acc.reminders) {
            if ((r.etat === 'planifie' || r.etat === 'reporte') && acc.simDay >= r.dueDay) {
                r.etat = 'declenche';
                triggered++;
                if ('Notification' in window && window.Notification.permission === 'granted') {
                    try {
                        new window.Notification('Rappel HomeWise', {
                            body: r.title || 'Une échéance est arrivée à sa date prévue.',
                            tag: `homewise-reminder-${r.id}`,
                            icon: './assets/icons/icon-192.svg'
                        });
                    } catch (error) {
                        console.warn('[HomeWise] Notification de rappel impossible :', error);
                    }
                }
            }
        }
        return triggered;
    }

    function computeAlerts(acc) {
        const alerts = [];
        const triggered = acc.reminders.filter((r) => r.etat === 'declenche');
        if (triggered.length > 0) {
            alerts.push({
                title: `Échéance à traiter (${triggered.length})`,
                message: triggered.map((r) => `« ${r.title} » (Jour ${r.dueDay})`).join(' • ')
            });
        }
        if (acc.matelas.needsReconstitutionAlert || Number(acc.matelas.balance) < Number(acc.matelas.target)) {
            alerts.push({
                title: 'Reconstitution du matelas unforeseen',
                message: `Réserve à ${formatMoney(acc.matelas.balance, acc.settings.currency)} sur ${formatMoney(acc.matelas.target, acc.settings.currency)}.`
            });
        }
        return alerts;
    }

    function setPortalPane(paneIndex) {
        const nextPortalPane = paneIndex === 1 ? 1 : 0;
        const loginTab = document.getElementById('portal-tab-login');
        const regTab = document.getElementById('portal-tab-register');
        const loginPanel = document.getElementById('portal-login-panel');
        const regPanel = document.getElementById('portal-register-panel');
        const activeElement = document.activeElement;

        // Move keyboard focus out before hiding its current panel from assistive tech.
        if (nextPortalPane !== 0 && loginPanel.contains(activeElement)) regTab.focus();
        if (nextPortalPane !== 1 && regPanel.contains(activeElement)) loginTab.focus();

        currentPortalPane = nextPortalPane;

        loginTab.classList.toggle('active', currentPortalPane === 0);
        regTab.classList.toggle('active', currentPortalPane === 1);
        loginTab.setAttribute('aria-selected', String(currentPortalPane === 0));
        regTab.setAttribute('aria-selected', String(currentPortalPane === 1));
        loginPanel.setAttribute('aria-hidden', String(currentPortalPane !== 0));
        regPanel.setAttribute('aria-hidden', String(currentPortalPane !== 1));
        loginPanel.inert = currentPortalPane !== 0;
        regPanel.inert = currentPortalPane !== 1;
        loginPanel.classList.toggle('hidden', currentPortalPane !== 0);
        regPanel.classList.toggle('hidden', currentPortalPane !== 1);

        clearRegisterFieldErrors();
        hidePortalFeedback();
    }

    function clearRegisterFieldErrors() {
        ['err-reg-name', 'err-reg-contact', 'err-reg-password', 'err-reg-pin', 'err-reg-university', 'err-reg-matricule'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.textContent = '';
                el.classList.add('hidden');
            }
        });
    }

    function setRegisterFieldError(errId, message) {
        const el = document.getElementById(errId);
        if (el) {
            el.textContent = message;
            el.classList.remove('hidden');
        }
    }

    function isValidContact(value) {
        const t = String(value || '').trim();
        return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t) || /^\+?[\d\s\-().]{6,20}$/.test(t);
    }

    function normalizeContact(value) {
        return Storage.normalizeContact(value);
    }

    function showPortalFeedback(message, type = 'info') {
        const el = document.getElementById('portal-feedback');
        if (!el) return;
        el.textContent = message;
        el.style.backgroundColor = type === 'error' ? '#FEF2F2' : type === 'warning' ? '#FFFBEB' : '#EEF3F9';
        el.style.color = type === 'error' ? '#991B1B' : type === 'warning' ? '#92400E' : '#1B365D';
        el.style.borderColor = type === 'error' ? '#FCA5A5' : type === 'warning' ? '#FCD34D' : '#BFDBFE';
        el.classList.remove('hidden');
    }

    function hidePortalFeedback() {
        const el = document.getElementById('portal-feedback');
        if (el) el.classList.add('hidden');
    }

    function enterOfficialWorkspace(acc, welcomeMessage) {
        root.activeAccountId = acc.studentId;
        root.isAuthenticated = true;
        root.isLocked = false;
        if (getAuthToken() && navigator.onLine !== false) root.isOnline = true;
        saveRootState();

        document.getElementById('auth-portal').classList.add('hidden');
        document.getElementById('official-workspace').classList.remove('hidden');
        document.getElementById('official-bottom-nav').classList.remove('hidden');
        document.getElementById('jc-assistant-launcher')?.classList.remove('hidden');

        setBottomNavTab('accueil');
        render();
        if (welcomeMessage) showToast(welcomeMessage);
        if (getAuthToken() && root.isOnline) {
            setTimeout(() => { runIdempotentSync(); }, 300);
        }
    }

    function logoutToPortal() {
        root.isAuthenticated = false;
        root.isLocked = false;
        verifiedPrimeAccountId = null;
        setAuthToken(null);
        saveRootState();

        document.getElementById('toast-banner').classList.add('hidden');
        document.getElementById('official-workspace').classList.add('hidden');
        document.getElementById('official-bottom-nav').classList.add('hidden');
        document.getElementById('jc-assistant-launcher')?.classList.add('hidden');
        document.getElementById('jc-assistant-panel')?.classList.add('hidden');
        document.getElementById('auth-portal').classList.remove('hidden');
        setPortalPane(0);
    }

    function render() {
        const acc = getActiveAccount();
        if (window.HomeWisePrimeMerit) window.HomeWisePrimeMerit.renderPrimeMeritUI(acc);
        configureJcInterface(acc);

        const ref = acc.settings.currency;
        const rate = Math.max(100, Number(acc.settings.rate) || 2800);
        const otherCurrency = ref === 'USD' ? 'CDF' : 'USD';

        applyTheme(root.theme || 'light');

        if (!root.isAuthenticated) {
            document.getElementById('auth-portal').classList.remove('hidden');
            document.getElementById('official-workspace').classList.add('hidden');
            document.getElementById('official-bottom-nav').classList.add('hidden');
            setPortalPane(currentPortalPane);
            setViewportMode(root.viewportMode || 'compact');
            return;
        }

        document.getElementById('auth-portal').classList.add('hidden');
        document.getElementById('official-workspace').classList.remove('hidden');
        document.getElementById('official-bottom-nav').classList.remove('hidden');
        document.getElementById('pin-lock-screen').classList.toggle('hidden', !root.isLocked);

        document.getElementById('lock-account-subtitle').textContent = `${acc.name} (${acc.matricule}) • PIN local requis`;
        const unlockUsername = document.getElementById('unlock-username');
        if (unlockUsername) unlockUsername.value = acc.contact || acc.studentId || acc.name;
        document.getElementById('header-account-name').textContent = acc.name;
        document.getElementById('header-account-meta').textContent = `${acc.university} • ${acc.academicYear}`;
        document.getElementById('header-verify-badge').textContent = formatStatusLabel(acc.verificationStatus);

        const netBtn = document.getElementById('btn-toggle-network');
        const netDot = document.getElementById('network-dot');
        const netLabel = document.getElementById('network-label');
        netDot.style.backgroundColor = root.isOnline ? '#0F766E' : '#64748B';
        netLabel.textContent = root.isOnline ? 'En ligne' : 'Hors ligne';
        netBtn.style.color = root.isOnline ? '#0F766E' : 'var(--text-muted)';

        document.getElementById('sync-queue-count').textContent = acc.syncQueue.length;
        document.getElementById('last-sync-label').textContent = `Dernière synchro : ${acc.lastSyncAt || 'Jamais'}`;

        const switcher = document.getElementById('account-switcher');
        switcher.innerHTML = '';
        const onlyAccountOption = document.createElement('option');
        onlyAccountOption.value = acc.studentId;
        onlyAccountOption.textContent = `${acc.name} (${acc.matricule}) — ${formatStatusLabel(acc.verificationStatus)}`;
        onlyAccountOption.selected = true;
        switcher.appendChild(onlyAccountOption);
        switcher.disabled = true;

        document.getElementById('drawer-verify-status').textContent = formatStatusLabel(acc.verificationStatus);
        document.getElementById('pro-status-badge').textContent = acc.isPro
            ? (verifiedPrimeAccountId === acc.studentId ? 'Prime vérifié' : 'Vérification requise')
            : 'Gratuit';
        document.getElementById('pro-request-status').textContent = acc.proRequestStatus === 'pending'
            ? 'Demande de paiement en attente de vérification.'
            : acc.proRequestStatus === 'rejected'
                ? 'Dernière demande refusée. Vérifie la référence avant de la soumettre à nouveau.'
                : '';

        document.getElementById('acc-name').value = acc.name;
        document.getElementById('acc-contact').value = acc.contact;
        document.getElementById('acc-university').value = acc.university;
        document.getElementById('acc-matricule').value = acc.matricule;
        document.getElementById('acc-year').value = acc.academicYear;
        document.getElementById('acc-pin').value = '';

        document.getElementById('setting-currency').value = ref;
        document.getElementById('setting-rate').value = rate;
        document.getElementById('setting-threshold').value = Math.round((Number(acc.settings.rhythmThreshold) || 0.8) * 100);
        document.getElementById('setting-week-days').value = Number(acc.settings.weekDaysRemaining) || 6;
        document.getElementById('collection-currency').value = ref;
        document.getElementById('entry-currency').value = ref;
        document.getElementById('upcoming-currency').value = ref;
        document.getElementById('matelas-currency').value = ref;
        document.getElementById('sim-day-badge').textContent = `Jour ${acc.simDay}`;

        const periodSelect = document.getElementById('period-select');
        periodSelect.innerHTML = '';
        for (const p of acc.periods) {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.label;
            if (p.id === acc.activePeriodId) opt.selected = true;
            periodSelect.appendChild(opt);
        }

        const rhythm = computeRhythm(acc);
        Charts.renderPerformanceChart(acc, rhythm, convertAmount);
        renderChallenge(acc);
        renderWeeklyRecap(acc, rhythm);
        Charts.renderChannelsAndCategories(acc, CHANNELS, convertAmount, formatMoney);

        document.getElementById('weekly-available-display').textContent = formatMoney(rhythm.available, ref);
        document.getElementById('weekly-secondary-display').textContent =
            `Équivalent : ${formatMoney(convertAmount(rhythm.available, ref, otherCurrency, rate), otherCurrency)} (taux : ${rate} FC / 1 $)`;

        const dot = document.getElementById('rhythm-dot');
        const bar = document.getElementById('rhythm-bar');
        const color = rhythm.status === 'sain' ? '#1B365D' : rhythm.status === 'tendu' ? '#D97706' : '#991B1B';
        dot.style.backgroundColor = color;
        bar.style.backgroundColor = color;
        document.getElementById('rhythm-label').textContent = rhythm.label;
        document.getElementById('rhythm-detail').textContent = rhythm.detail;
        document.getElementById('pace-summary').textContent = `Dépenses période : ${formatMoney(rhythm.spent, ref)}`;
        document.getElementById('days-left-summary').textContent =
            `${rhythm.daysLeft} jour${rhythm.daysLeft > 1 ? 's' : ''} restant${rhythm.daysLeft > 1 ? 's' : ''}`;
        bar.style.width = `${rhythm.barPercent}%`;

        document.getElementById('matelas-balance').textContent = formatMoney(acc.matelas.balance, ref);
        document.getElementById('matelas-target').textContent = formatMoney(acc.matelas.target, ref);

        const mPill = document.getElementById('matelas-status-pill');
        const lowReserve = acc.matelas.needsReconstitutionAlert || Number(acc.matelas.balance) < Number(acc.matelas.target);
        mPill.textContent = lowReserve ? 'À reconstituer' : 'Complet';
        mPill.style.color = lowReserve ? '#92400E' : 'var(--brand)';

        const mhList = document.getElementById('matelas-history');
        mhList.innerHTML = '';
        if (!acc.matelas.history.length) {
            mhList.innerHTML = '<li style="color:var(--text-muted); font-style:italic; font-size:12px;">Aucun mouvement de réserve.</li>';
        } else {
            for (const h of acc.matelas.history.slice().reverse()) {
                const li = document.createElement('li');
                const isDraw = h.kind === 'draw';
                li.className = 'list-row';
                li.style.padding = '8px 10px';
                li.innerHTML = `<span style="font-size:12px;"><strong style="color:var(--text-muted);">[J${escapeHtml(h.day)}]</strong> ${escapeHtml(h.reason || h.channel)}</span><span style="color:${isDraw ? '#991B1B' : '#0F766E'}; font-weight:700; font-size:12px;">${isDraw ? '−' : '+'}${formatMoney(h.amount, h.currency)}</span>`;
                mhList.appendChild(li);
            }
        }

        const alerts = computeAlerts(acc);
        document.getElementById('home-alerts-count').textContent = alerts.length;
        const openRemindersCount = acc.reminders.filter((r) => r.etat !== 'confirme' && r.etat !== 'annule').length;
        const navBadge = document.getElementById('nav-reminders-badge');
        navBadge.textContent = openRemindersCount;
        navBadge.classList.toggle('hidden', openRemindersCount === 0);

        setViewportMode(root.viewportMode || 'compact');
        renderReminders(acc);
        renderAlerts(alerts);
        renderHistory(acc);
        renderCollections(acc);

        if (SelfHeal) {
            const rep = SelfHeal.getLastHealthReport();
            const statusEl = document.getElementById('system-health-badge');
            const detailEl = document.getElementById('system-health-detail');
            if (statusEl) statusEl.textContent = rep.status;
            if (detailEl) {
                detailEl.textContent = rep.repairsCount > 0
                    ? `Dernier contrôle (${rep.checkedAt}) : ${rep.fixes.join(' • ')}`
                    : `Dernier contrôle automatique (${rep.checkedAt || 'actif'}) : intégrité des soldes, périodes et réserves vérifiée.`;
            }
        }
    }

    // ===== FIN DE LA PARTIE 2 : la partie 3 se colle juste en dessous =====
    // ===== PARTIE 3 : listes, reçus, suppression, export =====

    function renderReminders(acc) {
        const container = document.getElementById('reminders-list');
        if (!container) return;
        container.innerHTML = '';

        if (!acc.reminders.length) {
            container.innerHTML = '<p class="card-caption" style="font-style:italic;">Aucun rappel d’échéance enregistré.</p>';
            return;
        }

        for (const r of acc.reminders.slice().reverse()) {
            const id = escapeHtml(r.id);
            const card = document.createElement('div');
            card.className = 'soft-panel';
            const estText = r.estimatedAmount > 0 ? ` • Estimé : ${formatMoney(r.estimatedAmount, r.currency)}` : '';

            card.innerHTML = `<div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;"><div><strong style="font-size:12.5px;">${escapeHtml(r.title)}</strong><p class="card-caption tabular-nums" style="margin:2px 0 0;">Échéance : Jour ${escapeHtml(r.dueDay)}${estText}</p></div><span class="status-pill tabular-nums" style="background:var(--surface); border:1px solid var(--border); color:var(--text-main);">${escapeHtml(r.etat)}</span></div>`;

            if (r.etat === 'planifie' || r.etat === 'declenche' || r.etat === 'reporte') {
                const defaultAmt = r.estimatedAmount > 0 ? Number(r.estimatedAmount) : 10;
                const row = document.createElement('div');
                row.style.cssText = 'padding-top:8px; border-top:1px solid var(--border); display:flex; flex-wrap:wrap; align-items:center; gap:6px;';
                row.innerHTML = `<input type="number" min="0.01" step="0.01" value="${defaultAmt}" data-confirm-amt="${id}" class="field-input tabular-nums" style="width:76px; padding:6px 8px;" /><select data-confirm-ch="${id}" class="field-input" style="width:auto; padding:6px 8px;">${CHANNELS.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}</select><button type="button" data-action="confirm-reminder" data-id="${id}" class="btn btn-primary btn-sm">Confirmer</button><button type="button" data-action="postpone-reminder" data-id="${id}" class="btn btn-secondary btn-sm">Reporter (+2j)</button><button type="button" data-action="cancel-reminder" data-id="${id}" class="btn btn-danger-outline btn-sm">Annuler</button>`;
                card.appendChild(row);
            }
            container.appendChild(card);
        }
    }

    function renderAlerts(alerts) {
        const container = document.getElementById('alerts-list');
        if (!container) return;
        container.innerHTML = '';

        if (!alerts.length) {
            container.innerHTML = '<div class="soft-panel" style="background:var(--mint-card); border-color:rgba(15,118,110,0.2); color:var(--accent); font-weight:600; font-size:12px;">Aucune alerte active. Rythme et réserve sous contrôle.</div>';
            return;
        }

        for (const al of alerts) {
            const box = document.createElement('div');
            box.className = 'soft-panel';
            box.style.background = 'var(--peach-card)';
            box.style.borderColor = 'rgba(180,83,9,0.2)';
            box.innerHTML = `<strong style="font-size:12px;">${escapeHtml(al.title)}</strong><p class="card-caption" style="margin:0;">${escapeHtml(al.message)}</p>`;
            container.appendChild(box);
        }
    }

    function renderHistory(acc) {
        const typeFilter = document.getElementById('history-type-filter').value;
        const searchQuery = (document.getElementById('history-search-input')?.value || '').trim().toLowerCase();
        const list = document.getElementById('history-list');
        if (!list) return;
        list.innerHTML = '';

        const filtered = acc.entries.filter((e) => {
            if (e.periodId !== acc.activePeriodId) return false;
            if (typeFilter !== 'all' && e.type !== typeFilter) return false;
            if (searchQuery) {
                const hay = `${e.motif || ''} ${e.category || ''} ${e.channel || ''} ${e.contextState || ''}`.toLowerCase();
                if (!hay.includes(searchQuery)) return false;
            }
            return true;
        });

        if (!filtered.length) {
            list.innerHTML = '<p class="card-caption" style="font-style:italic;">Aucune écriture correspondante sur cette période.</p>';
            return;
        }

        for (const e of filtered.slice().reverse()) {
            const row = document.createElement('div');
            row.className = 'list-row';
            const isNeg = e.type === 'depense' || e.type === 'imprevu';
            const rightHtml = e.type === 'entree'
                ? `<span style="color:#0F766E; font-weight:700; font-size:12px;">+${formatMoney(e.amount, e.currency)}</span>`
                : isNeg
                    ? `<span style="color:#991B1B; font-weight:700; font-size:12px;">−${formatMoney(e.amount, e.currency)}</span>`
                    : `<span style="color:var(--text-muted); font-size:11.5px; font-weight:600;">${escapeHtml(e.contextState || 'normal')}</span>`;

            row.innerHTML = `<div style="min-width:0; flex:1;"><strong style="font-size:12px; display:block;">${escapeHtml(e.motif || 'Sans titre')}</strong><span class="card-caption" style="margin:0;">Jour ${escapeHtml(e.day)}${e.category ? ' • ' + escapeHtml(e.category) : ''}${e.channel ? ' • ' + escapeHtml(e.channel) : ''}</span></div><div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">${rightHtml}<button type="button" data-delete-entry="${escapeHtml(e.id)}" class="btn btn-danger-outline btn-sm" style="padding:3px 7px; min-height:28px;" title="Supprimer et recalculer le solde">✕</button></div>`;
            list.appendChild(row);
        }
    }

    function renderCollections(acc) {
        const container = document.getElementById('collections-list');
        if (!container) return;
        container.replaceChildren();

        const collections = Array.isArray(acc.collections) ? acc.collections : [];
        if (!collections.length) {
            container.innerHTML = '<p class="card-caption" style="font-style:italic;">Aucune collecte enregistrée.</p>';
            return;
        }

        for (const collection of collections.slice().reverse()) {
            const payers = Array.isArray(collection.payers) ? collection.payers : [];
            const card = document.createElement('section');
            card.className = 'soft-panel';

            const paidCount = payers.filter((payer) => payer.paidAt).length;
            const heading = document.createElement('div');
            heading.innerHTML = `<strong>${escapeHtml(collection.name)}</strong><p class="card-caption">${formatMoney(collection.amount, collection.currency)} par personne · ${paidCount}/${payers.length} payé(s)</p>`;
            card.appendChild(heading);

            for (const payer of payers) {
                const row = document.createElement('div');
                row.style.cssText = 'display:flex; align-items:center; justify-content:space-between; gap:8px; padding-top:8px;';

                const details = document.createElement('span');
                details.textContent = `${payer.name} · ${payer.paidAt ? 'Payé' : 'En attente'}`;

                const action = document.createElement('button');
                action.type = 'button';
                action.className = payer.paidAt ? 'btn btn-soft btn-sm' : 'btn btn-primary btn-sm';
                action.dataset.action = payer.paidAt ? 'resend-collection-receipt' : 'confirm-collection-payment';
                action.dataset.collectionId = collection.id;
                action.dataset.payerId = payer.id;
                action.textContent = payer.paidAt ? 'Reçu' : 'Valider & envoyer reçu PDF';

                row.append(details, action);
                card.appendChild(row);
            }
            container.appendChild(card);
        }
    }

    function normalizeWhatsappPhone(value) {
        let digits = String(value || '').replace(/\D/g, '');
        if (digits.startsWith('0')) digits = `243${digits.slice(1)}`;
        return digits.length >= 8 && digits.length <= 15 ? digits : '';
    }

    function createCollectionReceipt(collection, payer) {
        const receipt = document.getElementById('collection-receipt');
        receipt.replaceChildren();
        receipt.classList.remove('hidden');

        const receiptNumber = `${String(collection.id).slice(0, 8).toUpperCase()}-${String(payer.id).slice(0, 6).toUpperCase()}`;
        const message = `Bonjour ${payer.name}, voici le reçu PDF pour ${collection.name}.`;
        const phone = normalizeWhatsappPhone(payer.phone);
        const whatsappUrl = phone
            ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
            : `https://wa.me/?text=${encodeURIComponent(message)}`;

        const heading = document.createElement('h2');
        heading.className = 'card-title';
        heading.textContent = 'Reçu de cotisation';

        const details = document.createElement('div');
        details.className = 'form-stack';
        details.innerHTML = `<p>Référence : ${escapeHtml(receiptNumber)}</p><p><strong>Collecte :</strong> ${escapeHtml(collection.name)}</p><p><strong>Payeur :</strong> ${escapeHtml(payer.name)}</p><p><strong>Montant reçu :</strong> ${formatMoney(collection.amount, collection.currency)}</p><p><strong>Date :</strong> ${escapeHtml(new Date(payer.paidAt).toLocaleString('fr-FR'))}</p><p>Enregistré par ${escapeHtml(getActiveAccount().name)}.</p>`;

        const actions = document.createElement('div');
        actions.className = 'receipt-actions';

        const printButton = document.createElement('button');
        printButton.type = 'button';
        printButton.className = 'btn btn-primary btn-sm';
        printButton.textContent = 'Imprimer / Enregistrer PDF';
        printButton.addEventListener('click', () => {
            document.body.classList.add('receipt-printing');
            window.print();
            document.body.classList.remove('receipt-printing');
        });

        const whatsappLink = document.createElement('a');
        whatsappLink.className = 'btn btn-soft btn-sm';
        whatsappLink.href = whatsappUrl;
        whatsappLink.target = '_blank';
        whatsappLink.rel = 'noopener noreferrer';
        whatsappLink.textContent = 'Ouvrir WhatsApp';

        const instruction = document.createElement('p');
        instruction.className = 'card-caption';
        instruction.textContent = 'Enregistre le PDF, puis joins-le dans la conversation WhatsApp.';

        actions.append(printButton, whatsappLink, instruction);
        receipt.append(heading, details, actions);
        receipt.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function createParentSnapshot(acc) {
        const rhythm = computeRhythm(acc);
        return {
            student: acc.name,
            university: acc.university,
            academicYear: acc.academicYear,
            currency: acc.settings.currency,
            generatedAt: new Date().toISOString(),
            weeklyAvailable: rhythm.available,
            spent: rhythm.spent,
            daysLeft: rhythm.daysLeft,
            rhythmStatus: rhythm.label,
            recentEntries: acc.entries.slice(-8).reverse().map((entry) => ({
                date: entry.date || entry.createdAt || '',
                label: entry.motif || entry.category || entry.type || 'Mouvement',
                amount: Number(entry.amount) || 0,
                currency: entry.currency || acc.settings.currenc
            }))
        };
    }

    function printStatement() {
        window.print();
    }

    function shareStatementViaWhatsApp() {
        const url = 'https://wa.me/?text=' + encodeURIComponent('Bonjour, je vous partage mon relevé HomeWise. Je joins le PDF après son enregistrement.');
        window.open(url, '_blank', 'noopener');
        printStatement();
    }

    function deleteEntryAndRecalculate(entryId) {
        const acc = getActiveAccount();
        const ref = acc.settings.currency;
        const rate = acc.settings.rate;
        const idx = acc.entries.findIndex((item) => item.id === entryId);
        if (idx === -1) return;

        const entry = acc.entries[idx];
        if (entry.channel && Number(entry.amount) > 0) {
            const amtInRef = convertAmount(entry.amount, entry.currency || ref, ref, entry.rateApplied || rate);
            const currentBalance = Number(acc.channelBalances[entry.channel]) || 0;

            if (entry.type === 'imprevu' && entry.category === 'matelas unforeseen') {
                // Retrait de réserve : l'argent retourne dans le matelas.
                if (currentBalance + 1e-6 < amtInRef) {
                    showToast('Suppression impossible : cette somme a déjà été utilisée sur ce canal.', 'warning');
                    return;
                }
                acc.channelBalances[entry.channel] = currentBalance - amtInRef;
                acc.matelas.balance += amtInRef;
            } else if (entry.type === 'entree') {
                // Ne pas supprimer une entrée dont une partie a déjà été dépensée.
                if (currentBalance + 1e-6 < amtInRef) {
                    showToast('Suppression impossible : une partie de cette entrée a déjà été utilisée. Corrige d’abord les dépenses liées.', 'warning');
                    return;
                }
                acc.channelBalances[entry.channel] = currentBalance - amtInRef;
            } else if (entry.type === 'depense' || entry.type === 'imprevu') {
                acc.channelBalances[entry.channel] = currentBalance + amtInRef;
            }
        }

        acc.entries.splice(idx, 1);
        enqueueSyncOperation(acc, 'entry_deleted', { entryId });
        saveRootState();
        render();
        showToast('Écriture supprimée et solde recalculé.');
    }

    function setEntryTab(type) {
        currentEntryTab = type;
        document.querySelectorAll('.entry-tab').forEach((btn) => {
            const active = btn.dataset.entryType === type;
            btn.style.backgroundColor = active ? '#1B365D' : 'var(--surface-soft)';
            btn.style.color = active ? '#FFFFFF' : 'var(--text-main)';
            btn.style.borderColor = active ? '#1B365D' : 'var(--border)';
        });
        document.getElementById('fields-movement').classList.toggle('hidden', type === 'a_venir' || type === 'note');
        document.getElementById('fields-upcoming').classList.toggle('hidden', type !== 'a_venir');
        document.getElementById('fields-note').classList.toggle('hidden', type !== 'note');
        document.getElementById('movement-context-row').classList.toggle('hidden', type === 'a_venir' || type === 'note');
    }

    function loadHomeWeekScenario() {
        const acc = getActiveAccount();
        acc.simDay = 1;
        acc.challenge = { streakDays: 2, bestStreak: 4, validatedDays: [1], shield7dUnlocked: false };
        acc.settings.currency = 'USD';
        acc.settings.rate = 2800;
        acc.settings.weeklyBudgetAnchor = 45;
        acc.settings.weekDaysRemaining = 6;
        acc.channelBalances = { 'M-Pesa': 42, 'Airtel Money': 0, 'Espèces': 0 };
        acc.matelas = {
            id: acc.matelas.id || Storage.generateUuid(),
            studentId: acc.studentId,
            protected: true,
            balance: 15,
            target: 20,
            needsReconstitutionAlert: false,
            history: [{
                id: Storage.generateUuid(),
                day: 1,
                kind: 'topup',
                amount: 15,
                currency: 'USD',
                channel: 'Réserve isolée',
                reason: 'Matelas unforeseen protégé (15 $)'
            }]
        };
        acc.entries = [{
            id: Storage.generateUuid(),
            day: 2,
            periodId: acc.activePeriodId,
            type: 'depense',
            amount: 3,
            currency: 'USD',
            rateApplied: 2800,
            channel: 'M-Pesa',
            category: 'repas de base',
            motif: 'dîner au home',
            contextState: 'normal'
        }];
        acc.reminders = [{
            id: Storage.generateUuid(),
            sourceEntryId: Storage.generateUuid(),
            title: 'régler électricité / part du home',
            estimatedAmount: 10,
            currency: 'USD',
            dueDay: 5,
            etat: 'planifie'
        }];

        enqueueSyncOperation(acc, 'scenario_loaded', {});
        saveRootState();
        render();
        showToast('Scénario semaine au home chargé.');
    }

    function downloadTextFile(filename, content, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // Cellule CSV protégée contre les formules Excel et les séparateurs.
    function csvCell(value) {
        const text = String(value ?? '');
        const safe = /^[=+\-@\t\r]/.test(text) ? "'" + text : text;
        return `"${safe.replace(/"/g, '""')}"`;
    }

    // ===== FIN DE LA PARTIE 3 : la partie 4 se colle juste en dessous =====
    // ===== PARTIE 4 : boutons, formulaires et démarrage =====

    // Branche un bouton ou un formulaire ; si l'élément manque, l'application continue.
    function on(id, eventName, handler) {
        const el = document.getElementById(id);
        if (!el) {
            console.warn('[HomeWise] Élément introuvable :', id);
            return null;
        }
        el.addEventListener(eventName, handler);
        return el;
    }

    function bindEvents() {
        document.querySelectorAll('input[type="password"]').forEach((input) => {
            if (!input.id || input.closest('.password-input-wrap')) return;
            const wrapper = document.createElement('div');
            wrapper.className = 'password-input-wrap';
            input.parentNode.insertBefore(wrapper, input);
            wrapper.appendChild(input);

            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'password-toggle';
            toggle.dataset.passwordTarget = input.id;
            toggle.setAttribute('aria-controls', input.id);
            toggle.setAttribute('aria-pressed', 'false');
            toggle.textContent = 'Afficher';
            toggle.setAttribute('aria-label', `Afficher ${input.id.toLowerCase().includes('pin') ? 'le code PIN' : 'le mot de passe'}`);
            wrapper.appendChild(toggle);
        });

        document.addEventListener('click', (event) => {
            const toggle = event.target.closest('button[data-password-target]');
            if (!toggle) return;
            const input = document.getElementById(toggle.dataset.passwordTarget);
            if (!input) return;
            const reveal = input.type === 'password';
            input.type = reveal ? 'text' : 'password';
            toggle.textContent = reveal ? 'Masquer' : 'Afficher';
            toggle.setAttribute('aria-pressed', String(reveal));
            toggle.setAttribute('aria-label', `${reveal ? 'Masquer' : 'Afficher'} ${input.id.toLowerCase().includes('pin') ? 'le code PIN' : 'le mot de passe'}`);
        });

        on('portal-btn-install', 'click', triggerPwaInstall);
        on('btn-install-pwa', 'click', triggerPwaInstall);
        on('btn-enable-notifications', 'click', enableBudgetNotifications);

        on('jc-assistant-launcher', 'click', () => toggleJcAssistant(true));
        on('jc-assistant-close', 'click', () => toggleJcAssistant(false));
        on('jc-external-consent', 'change', (event) => {
            const shareBudget = document.getElementById('jc-share-budget');
            if (!shareBudget) return;
            shareBudget.disabled = !event.target.checked;
            if (!event.target.checked) shareBudget.checked = false;
        });
        on('jc-assistant-form', 'submit', (event) => {
            event.preventDefault();
            const input = document.getElementById('jc-assistant-input');
            const question = input?.value.trim();
            if (!question) return;
            addJcMessage(question, 'user');
            input.value = '';
            routeJcQuestion(question);
        });
        document.querySelectorAll('.jc-quick').forEach((button) => {
            button.addEventListener('click', () => {
                const question = button.dataset.jcQuestion || button.textContent.trim();
                addJcMessage(question, 'user');
                routeJcQuestion(question);
            });
        });

        on('btn-forgot-password', 'click', async () => {
            const contact = (document.getElementById('login-identifier').value || '').trim();
            if (!contact) {
                showPortalFeedback('Saisissez votre e-mail, téléphone ou matricule avant la demande.', 'error');
                return;
            }
            try {
                const result = await postApi('/api/v1/password-reset/request', { contact });
                if (!result.ok) {
                    showPortalFeedback(result.status === 404
                        ? 'Le service de récupération n’est pas déployé sur ce site.'
                        : result.data.error || 'Demande impossible.', 'error');
                    return;
                }
                showPortalFeedback('Si le compte existe et que les services sont disponibles, les instructions seront envoyées.', 'info');
                if (result.data.resetToken) {
                    passwordResetToken = result.data.resetToken;
                    document.getElementById('reset-username').value = contact;
                    document.getElementById('password-reset-panel').classList.remove('hidden');
                }
            } catch (_) {
                showPortalFeedback('Le service de récupération est inaccessible. Réessayez plus tard.', 'error');
            }
        });

        on('password-reset-panel', 'submit', async (event) => {
            event.preventDefault();
            if (!passwordResetToken) {
                showPortalFeedback('Lien de réinitialisation invalide.', 'error');
                return;
            }
            const password = document.getElementById('reset-password').value;
            const pin = document.getElementById('reset-pin').value.trim();
            if (password.length < 8) {
                showPortalFeedback('8 caractères minimum pour le nouveau mot de passe.', 'error');
                return;
            }
            if (pin && !/^\d{4}$/.test(pin)) {
                showPortalFeedback('Le PIN doit contenir 4 chiffres.', 'error');
                return;
            }
            try {
                const result = await postApi('/api/v1/password-reset/confirm', { token: passwordResetToken, password, pin });
                if (result.ok) {
                    passwordResetToken = '';
                    document.getElementById('password-reset-panel').classList.add('hidden');
                    showPortalFeedback('Mot de passe réinitialisé. Vous pouvez vous connecter.', 'info');
                } else {
                    showPortalFeedback(result.data.error || 'Réinitialisation impossible.', 'error');
                }
            } catch (_) {
                showPortalFeedback('Le service est inaccessible. Le mot de passe n’a pas été modifié.', 'error');
            }
        });

        on('portal-tab-login', 'click', () => setPortalPane(0));
        on('portal-tab-register', 'click', () => setPortalPane(1));

        on('btn-toggle-theme', 'click', () => {
            applyTheme(root.theme === 'dark' ? 'light' : 'dark');
            saveRootState();
        });
        on('btn-print-statement', 'click', printStatement);
        on('btn-share-statement-whatsapp', 'click', shareStatementViaWhatsApp);

        on('btn-generate-parent-link', 'click', async () => {
            const status = document.getElementById('parent-share-status');
            if (!getAuthToken()) {
                status.textContent = 'Connecte-toi avec un compte cloud pour créer un lien partageable.';
                showToast('Le partage Parent nécessite un compte cloud connecté.', 'warning');
                return;
            }
            try {
                const result = await postApi('/api/v1/parent-shares', { snapshot: createParentSnapshot(getActiveAccount()) }, true);
                if (!result.ok) throw new Error(result.data.error || 'Impossible de créer le lien de suivi.');
                const url = new URL('./parent.html', window.location.href);
                url.searchParams.set('token', result.data.token);
                const input = document.getElementById('parent-share-url');
                input.value = url.toString();
                input.classList.remove('hidden');
                status.textContent = `Lien copiable ci-dessus. Il expire dans ${result.data.expiresInDays} jours ; sa génération invalide le précédent.`;
                try {
                    await navigator.clipboard.writeText(input.value);
                    status.textContent = `Lien copié. Il expire dans ${result.data.expiresInDays} jours ; sa génération invalide le précédent.`;
                } catch (_) {
                    input.select();
                    status.textContent += ' Sélectionne le lien pour le copier.';
                }
            } catch (error) {
                status.textContent = error.message;
                showToast(error.message, 'error');
            }
        });

        on('btn-revoke-parent-link', 'click', async () => {
            const status = document.getElementById('parent-share-status');
            if (!getAuthToken()) {
                status.textContent = 'Connecte-toi avec un compte cloud pour révoquer un lien.';
                showToast('Aucun compte cloud connecté.', 'warning');
                return;
            }
            try {
                const result = await postApi('/api/v1/parent-shares/revoke', {}, true);
                if (!result.ok) throw new Error(result.data.error || 'Impossible de révoquer le lien.');
                document.getElementById('parent-share-url').classList.add('hidden');
                document.getElementById('parent-share-url').value = '';
                status.textContent = 'Lien Parent révoqué.';
            } catch (error) {
                status.textContent = error.message;
                showToast(error.message, 'error');
            }
        });

        on('pro-request-form', 'submit', async (event) => {
            event.preventDefault();
            const transactionReference = document.getElementById('pro-transaction-reference').value.trim();
            if (transactionReference.length < 4 || transactionReference.length > 120) {
                showToast('Le code de transaction doit contenir entre 4 et 120 caractères.', 'error');
                return;
            }
            try {
                if (!getAuthToken()) {
                    const fields = document.getElementById('pro-server-login-fields');
                    const identifierInput = document.getElementById('pro-server-identifier');
                    const password = document.getElementById('pro-server-password').value;
                    const pin = document.getElementById('pro-server-pin').value.trim();
                    fields.classList.remove('hidden');
                    const account = getActiveAccount();
                    if (!identifierInput.value.trim()) identifierInput.value = account.contact || account.matricule || '';
                    const identifier = identifierInput.value.trim();
                    if (!identifier || !password || !/^\d{4}$/.test(pin)) {
                        showToast('Vérifie le contact ou matricule, le mot de passe et le PIN du compte serveur.', 'warning');
                        return;
                    }
                    const loginResult = await postApi('/api/v1/login', {
                        contact: identifier,
                        password,
                        pin
                    });
                    document.getElementById('pro-server-password').value = '';
                    document.getElementById('pro-server-pin').value = '';
                    if (!loginResult.ok) {
                        if (loginResult.status === 401) {
                            throw new Error('Connexion refusée. Vérifie le contact ou matricule, le mot de passe et le PIN enregistrés en ligne. Si besoin, déconnecte-toi puis utilise « Mot de passe oublié ».');
                        }
                        throw new Error(loginResult.data.error || 'Connexion au serveur impossible.');
                    }
                    const remoteUser = loginResult.data.user || {};
                    const inputMatchesRemote = normalizeContact(identifier) === normalizeContact(remoteUser.contact || '') ||
                        normalizeContact(identifier) === normalizeContact(remoteUser.matricule || '');
                    const localMatchesRemote = normalizeContact(account.contact || '') === normalizeContact(remoteUser.contact || '') ||
                        normalizeContact(account.matricule || '') === normalizeContact(remoteUser.matricule || '');
                    if (!inputMatchesRemote || !localMatchesRemote) {
                        throw new Error('Le compte authentifié ne correspond pas au compte actif.');
                    }
                    setAuthToken(loginResult.data.token);
                    account.isPro = Boolean(remoteUser.isPro);
                    verifiedPrimeAccountId = account.isPro ? account.studentId : null;
                }
                const result = await postApi('/api/v1/pro-requests', {
                    provider: 'M-Pesa',
                    transactionReference
                }, true);
                if (!result.ok) {
                    if (result.status === 401) {
                        setAuthToken(null);
                        document.getElementById('pro-server-login-fields').classList.remove('hidden');
                    }
                    throw new Error(result.data.error || 'Impossible d’envoyer la demande Prime.');
                }
                getActiveAccount().proRequestStatus = 'pending';
                saveRootState();
                render();
                document.getElementById('pro-transaction-reference').value = '';
                document.getElementById('pro-server-login-fields').classList.add('hidden');
                showToast('Demande envoyée. Le statut Prime sera activé après validation.');
            } catch (error) {
                showToast(error.message, 'error');
            }
        });

        on('btn-refresh-pro', 'click', async () => {
            if (!getAuthToken()) {
                showToast('Connecte-toi au serveur HomeWise pour verifier le statut Prime.', 'warning');
                return;
            }
            try {
                const result = await getApi('/api/v1/account/status', true);
                if (!result.ok) throw new Error(result.data.error || 'Impossible de charger le statut Prime.');
                const acc = getActiveAccount();
                acc.isPro = Boolean(result.data.isPro);
                acc.proRequestStatus = result.data.requestStatus;
                acc.primeMerit = result.data.merit || acc.primeMerit || null;
                verifiedPrimeAccountId = acc.isPro ? acc.studentId : null;
                saveRootState();
                render();
            } catch (error) {
                showToast(error.message, 'error');
            }
        });

        ['login-pin', 'reg-pin', 'unlock-pin-input', 'acc-pin'].forEach((id) => {
            const input = document.getElementById(id);
            if (input) input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 4); });
        });

        const toggleViewport = () => {
            setViewportMode(root.viewportMode === 'fullscreen' ? 'compact' : 'fullscreen');
            saveRootState();
        };
        on('portal-btn-viewport', 'click', toggleViewport);
        on('btn-viewport-mode', 'click', toggleViewport);

        on('portal-login-form', 'submit', async (e) => {
            e.preventDefault();
            hidePortalFeedback();
            const identifierInput = (document.getElementById('login-identifier').value || '').trim();
            const identifierRaw = identifierInput.includes('@') ? identifierInput.toLowerCase() : identifierInput.replace(/[\s().-]/g, '');
            const password = document.getElementById('login-password').value || '';
            const pin = (document.getElementById('login-pin').value || '').trim();

            if (!identifierRaw || !password || !/^\d{4}$/.test(pin)) {
                showPortalFeedback('Saisissez votre identifiant, votre mot de passe et votre PIN à 4 chiffres.', 'error');
                return;
            }

            try {
                if (isPackagedApp()) throw new Error('LOCAL_ONLY_APP');
                const apiResult = await postApi('/api/v1/login', { contact: identifierRaw, password, pin });
                if (apiResult.status === 401) {
                    const hasLocalOnlyProfile = Storage.findAccountsByIdentifier(root.accounts, identifierRaw)
                        .some((account) => account.localOnly === true);
                    if (hasLocalOnlyProfile) throw new Error('LOCAL_ONLY_ACCOUNT');
                    showPortalFeedback('Identifiant, mot de passe ou PIN incorrect.', 'error');
                    return;
                }
                if (apiResult.status === 503) throw new Error('API_DATABASE_UNAVAILABLE');
                if (!apiResult.ok) {
                    showPortalFeedback(apiResult.data.error || 'Connexion impossible.', 'error');
                    return;
                }

                const remoteUser = apiResult.data.user;
                let matched = Object.values(root.accounts || {}).find((a) =>
                    normalizeContact(a.contact || '') === normalizeContact(remoteUser.contact)
                );
                if (matched && remoteUser.academicStatus) matched.verificationStatus = remoteUser.academicStatus;
                if (!matched) {
                    matched = createAccountData({
                        studentId: remoteUser.id,
                        name: remoteUser.name,
                        contact: remoteUser.contact,
                        university: remoteUser.university,
                        matricule: remoteUser.matricule,
                        verificationStatus: remoteUser.academicStatus || 'en_attente',
                        isSynced: true,
                        isPro: Boolean(remoteUser.isPro)
                    });
                    root.accounts[matched.studentId] = matched;
                }
                matched.isPro = Boolean(remoteUser.isPro);
                setAuthToken(apiResult.data.token);
                await hydrateAccountHashes(matched, pin, password);

                const statusResult = await getApi('/api/v1/account/status', true);
                if (statusResult.ok) {
                    matched.isPro = Boolean(statusResult.data.isPro);
                    matched.proRequestStatus = statusResult.data.requestStatus || null;
                    matched.primeMerit = statusResult.data.merit || matched.primeMerit || null;
                    verifiedPrimeAccountId = matched.isPro ? matched.studentId : null;
                }
                const jcStatusResult = await getApi('/api/v1/jc/status', true);
                if (jcStatusResult.ok) {
                    matched.isPro = Boolean(jcStatusResult.data.allowed);
                    verifiedPrimeAccountId = matched.isPro ? matched.studentId : null;
                }
                saveRootState();

                // Les saisies non synchronisées ne sont jamais écrasées par la version du serveur.
                const cloudResult = await getApi('/api/v1/sync', true);
                if (cloudResult.ok && cloudResult.data.snapshot && !(matched.syncQueue || []).length) {
                    await restoreCloudAccount(matched, cloudResult.data.snapshot, password, pin, cloudResult.data.updatedAt);
                }
                enterOfficialWorkspace(matched, `Bienvenue ${matched.name}.`);
                return;
            } catch (_) {
                // Accès hors ligne uniquement pour un compte déjà créé sur cet appareil.
            }

            const candidates = Storage.findAccountsByIdentifier(root.accounts, identifierRaw);
            if (!candidates.length) {
                if (isPackagedApp()) {
                    setPortalPane(1);
                    showPortalFeedback('Aucun compte local sur cet appareil. Le formulaire est ouvert pour créer un compte local; le serveur est nécessaire pour Prime et la synchronisation.', 'warning');
                    document.getElementById('reg-name')?.focus();
                } else {
                    showPortalFeedback('Aucun compte local sur cet appareil. Crée un compte ici ou reconnecte le serveur HomeWise.', 'error');
                }
                return;
            }
            const authenticated = [];
            for (const account of candidates) {
                const passOk = await Storage.verifySecret(password, account.authSalt, account.passwordHash);
                const pinOk = await Storage.verifySecret(pin, account.authSalt, account.pinHash);
                if (passOk && pinOk) authenticated.push(account);
            }
            if (!authenticated.length) {
                showPortalFeedback('Identifiant, mot de passe ou PIN incorrect.', 'error');
                return;
            }
            if (authenticated.length > 1) {
                showPortalFeedback('Plusieurs comptes correspondent. Utilisez un e-mail, téléphone ou matricule unique.', 'error');
                return;
            }
            enterOfficialWorkspace(authenticated[0], `Bienvenue ${authenticated[0].name}.`);
        });

        on('portal-register-form', 'submit', async (e) => {
            e.preventDefault();
            clearRegisterFieldErrors();
            hidePortalFeedback();

            const rawName = (document.getElementById('reg-name').value || '').trim();
            const rawContact = (document.getElementById('reg-contact').value || '').trim();
            const rawPassword = document.getElementById('reg-password').value || '';
            const rawPin = (document.getElementById('reg-pin').value || '').trim();
            const rawUniversity = (document.getElementById('reg-university').value || '').trim();
            const rawMatricule = (document.getElementById('reg-matricule').value || '').trim();
            const rawLevel = (document.getElementById('reg-level').value || '').trim() || 'Promotion en cours';
            const currency = document.getElementById('reg-currency').value === 'CDF' ? 'CDF' : 'USD';
            const rate = Math.max(100, Number(document.getElementById('reg-rate').value) || 2800);

            let hasError = false;
            if (rawName.length < 2) { setRegisterFieldError('err-reg-name', 'Nom ou pseudo requis.'); hasError = true; }
            if (!isValidContact(rawContact)) { setRegisterFieldError('err-reg-contact', 'E-mail ou téléphone valide requis.'); hasError = true; }
            if (rawPassword.length < 8) { setRegisterFieldError('err-reg-password', '8 caractères minimum.'); hasError = true; }
            if (!/^\d{4}$/.test(rawPin)) { setRegisterFieldError('err-reg-pin', '4 chiffres requis.'); hasError = true; }
            if (rawUniversity.length < 2) { setRegisterFieldError('err-reg-university', 'Établissement requis.'); hasError = true; }
            if (rawMatricule.length < 3) { setRegisterFieldError('err-reg-matricule', 'Matricule officiel requis.'); hasError = true; }
            if (Object.keys(root.accounts || {}).length) {
                showPortalFeedback('Un seul compte HomeWise est autorisé sur cet appareil. Connecte-toi à ton compte existant.', 'error');
                return;
            }
            if (hasError) {
                showPortalFeedback('Complétez les champs obligatoires (*).', 'error');
                return;
            }

            const newUuid = Storage.generateUuid();
            const finalMatricule = rawMatricule;
            let remoteUser = null;
            let localOnly = isPackagedApp();

            try {
                if (localOnly) throw new Error('LOCAL_ONLY_APP');
                const apiResult = await postApi('/api/v1/register', {
                    name: rawName,
                    contact: rawContact,
                    password: rawPassword,
                    pin: rawPin,
                    university: rawUniversity,
                    matricule: finalMatricule
                });
                if (apiResult.status === 409) {
                    showPortalFeedback(apiResult.data.error || 'Un compte existe déjà pour ce contact ou ce matricule.', 'error');
                    return;
                }
                if (apiResult.status === 404 || apiResult.status === 405 || apiResult.status === 503) {
                    throw new Error('API_UNAVAILABLE');
                }
                if (!apiResult.ok) {
                    showPortalFeedback(apiResult.data.error || 'Création du compte impossible.', 'error');
                    return;
                }
                remoteUser = apiResult.data.user;
                setAuthToken(apiResult.data.token);
            } catch (_) {
                localOnly = true;
            }

            const authSalt = Storage.generateSalt();
            const newAccount = createAccountData({
                studentId: remoteUser?.id || newUuid,
                name: rawName,
                contact: rawContact,
                authSalt,
                passwordHash: await Storage.hashSecret(rawPassword, authSalt),
                pinHash: await Storage.hashSecret(rawPin, authSalt),
                university: rawUniversity,
                level: rawLevel,
                matricule: remoteUser?.matricule || finalMatricule,
                verificationStatus: remoteUser?.academicStatus || 'en_attente',
                isSynced: false,
                localOnly,
                currency,
                rate
            });
            newAccount.isPro = Boolean(remoteUser?.isPro);
            if (newAccount.isPro) verifiedPrimeAccountId = newAccount.studentId;

            root.accounts[newAccount.studentId] = newAccount;
            if (!localOnly) {
                enqueueSyncOperation(newAccount, 'student_registration', {
                    studentId: newAccount.studentId,
                    matricule: newAccount.matricule
                });
            }
            saveRootState();
            setPortalPane(0);
            enterOfficialWorkspace(newAccount, localOnly
                ? 'Compte créé sur cet appareil. Active le serveur pour la synchronisation et Prime.'
                : `Compte créé pour ${rawName}.`);
        });

        on('btn-validate-day', 'click', () => {
            validateCurrentDayChallenge(getActiveAccount());
            saveRootState();
            render();
        });

        on('btn-header-logout', 'click', logoutToPortal);
        on('btn-logout-portal', 'click', logoutToPortal);
        on('btn-close-toast', 'click', () => document.getElementById('toast-banner').classList.add('hidden'));

        on('btn-lock-pin', 'click', () => {
            root.isLocked = true;
            document.getElementById('unlock-pin-input').value = '';
            document.getElementById('unlock-pin-error').classList.add('hidden');
            saveRootState();
            render();
        });

        on('unlock-pin-form', 'submit', async (e) => {
            e.preventDefault();
            const acc = getActiveAccount();
            const pin = document.getElementById('unlock-pin-input').value.trim();
            if (await Storage.verifySecret(pin, acc.authSalt, acc.pinHash)) {
                root.isLocked = false;
                saveRootState();
                render();
            } else {
                document.getElementById('unlock-pin-error').classList.remove('hidden');
            }
        });

        // Changer de compte depuis l'écran verrouillé exige de se reconnecter.
        on('btn-lock-switch-account', 'click', logoutToPortal);
        on('btn-lock-logout', 'click', logoutToPortal);

        document.querySelectorAll('.bottom-nav-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.dataset.navTab === 'jc') {
                    toggleJcAssistant(true);
                    return;
                }
                setBottomNavTab(btn.dataset.navTab);
            });
        });

        // La politique autorise un seul compte; le sélecteur reste désactivé si un ancien stockage en contient plusieurs.
        on('account-switcher', 'change', () => {
            const ids = Object.keys(root.accounts || {});
            if (ids.length > 1) showToast('Plusieurs anciens profils existent sur cet appareil. Connecte-toi avec le compte unique prévu.', 'warning');
            render();
        });

        on('collection-form', 'submit', (e) => {
            e.preventDefault();
            const name = document.getElementById('collection-name').value.trim();
            const amount = Number(document.getElementById('collection-amount').value);
            const currency = document.getElementById('collection-currency').value;
            const payers = document.getElementById('collection-payers').value
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)
                .map((line) => {
                    const [rawName, ...phoneParts] = line.split('|');
                    return { name: rawName.trim(), phone: phoneParts.join('|').trim() };
                });

            if (!name || !Number.isFinite(amount) || amount <= 0 || !payers.length ||
                payers.some((payer) => !payer.name || !normalizeWhatsappPhone(payer.phone))) {
                showToast('Vérifie le nom, le montant et chaque ligne au format Nom | téléphone valide.', 'error');
                return;
            }

            const acc = getActiveAccount();
            if (!Array.isArray(acc.collections)) acc.collections = [];
            acc.collections.push({
                id: Storage.generateUuid(),
                name,
                amount,
                currency,
                createdAt: new Date().toISOString(),
                payers: payers.map((payer) => ({ ...payer, id: Storage.generateUuid(), paidAt: null }))
            });
            enqueueSyncOperation(acc, 'collection_created', {});
            saveRootState();
            e.target.reset();
            document.getElementById('collection-currency').value = acc.settings.currency;
            render();
            showToast('Collecte créée.');
        });

        on('collections-list', 'click', (e) => {
            const button = e.target.closest('button[data-action]');
            if (!button) return;
            const acc = getActiveAccount();
            const collection = (acc.collections || []).find((item) => item.id === button.dataset.collectionId);
            const payer = collection && collection.payers.find((item) => item.id === button.dataset.payerId);
            if (!collection || !payer) {
                showToast('Collecte ou payeur introuvable.', 'error');
                return;
            }
            if (button.dataset.action === 'confirm-collection-payment') {
                payer.paidAt = new Date().toISOString();
                enqueueSyncOperation(acc, 'collection_payment', { collectionId: collection.id });
                saveRootState();
                render();
            }
            createCollectionReceipt(collection, payer);
        });

        on('btn-verify-student', 'click', () => {
            const acc = getActiveAccount();
            if (acc.verificationStatus === 'verifie') {
                showToast('Ce compte est déjà marqué comme vérifié.');
                return;
            }
            // Le navigateur ne peut jamais attribuer lui-même le statut officiel.
            postApi('/api/v1/student-verification/request', {}, true).then((result) => {
                if (!result.ok) throw new Error('request_failed');
                acc.verificationStatus = result.data.academicStatus || 'en_attente';
                enqueueSyncOperation(acc, 'student_verification_requested', { matricule: acc.matricule, studentId: acc.studentId });
                saveRootState();
                render();
                showToast('Demande académique transmise. Le statut reste en attente de validation officielle.');
            }).catch(() => showToast('Connexion requise pour transmettre la demande de vérification.', 'warning'));
        });

        on('btn-renew-year', 'click', () => {
            const acc = getActiveAccount();
            acc.verificationStatus = 'en_attente';
            acc.simDay += 1;
            const nextId = 'per-' + Date.now();
            acc.periods.push({ id: nextId, label: `Nouvelle période (${acc.academicYear})`, type: 'cours' });
            acc.activePeriodId = nextId;
            enqueueSyncOperation(acc, 'year_renewal', {});
            saveRootState();
            render();
        });

        on('btn-toggle-network', 'click', () => {
            root.isOnline = !root.isOnline;
            saveRootState();
            render();
            if (root.isOnline) {
                showToast('Mode en ligne activé.');
                if (getAuthToken()) setTimeout(() => { runIdempotentSync(); }, 300);
            } else {
                showToast('Mode hors ligne activé.');
            }
        });

        const btnAutoRepair = document.getElementById('btn-run-auto-repair');
        if (btnAutoRepair && SelfHeal) {
            btnAutoRepair.addEventListener('click', async () => {
                const res = SelfHeal.runFullSystemRepair(root, createDefaultRootState);
                root = res.repairedRoot;
                const cacheActions = await SelfHeal.repairServiceWorkerAndCaches(saveRootState);
                render();
                showToast(res.report.repairsCount > 0
                    ? `${res.report.repairsCount} anomalie(s) réparée(s) automatiquement.`
                    : `Système sain (${cacheActions.join(', ') || '0 anomalie détectée'}).`);
            });
        }

        on('account-form', 'submit', async (e) => {
            e.preventDefault();
            const mode = 'update';
            const name = document.getElementById('acc-name').value.trim();
            const contact = document.getElementById('acc-contact').value.trim();
            const university = document.getElementById('acc-university').value.trim() || 'Université RDC';
            const matricule = document.getElementById('acc-matricule').value.trim();
            const academicYear = document.getElementById('acc-year').value.trim() || '2026-2027';
            const pinInput = document.getElementById('acc-pin').value.trim();

            if (!name) { showToast('Nom ou pseudo requis.', 'error'); return; }
            if (pinInput && !/^\d{4}$/.test(pinInput)) { showToast('PIN sur 4 chiffres requis.', 'error'); return; }

            {
                const acc = getActiveAccount();
                acc.name = name;
                if (normalizeContact(contact) !== normalizeContact(acc.contact)) { showToast('Le contact de connexion ne peut pas être remplacé depuis le profil.', 'error'); return; }
                acc.university = university;
                if (matricule !== acc.matricule) { showToast('Le matricule officiel est fixé à la création du compte.', 'error'); return; }
                acc.academicYear = academicYear;
                if (pinInput) await hydrateAccountHashes(acc, pinInput, null);
                enqueueSyncOperation(acc, 'account_update', { studentId: acc.studentId });
            }
            saveRootState();
            render();
            showToast('Compte enregistré.');
        });

        on('btn-save-settings', 'click', () => {
            const acc = getActiveAccount();
            const oldCur = acc.settings.currency;
            const newCur = document.getElementById('setting-currency').value === 'CDF' ? 'CDF' : 'USD';
            const newRate = Math.max(100, Number(document.getElementById('setting-rate').value) || 2800);

            if (newCur !== oldCur) {
                for (const ch of CHANNELS) {
                    acc.channelBalances[ch] = convertAmount(acc.channelBalances[ch] || 0, oldCur, newCur, newRate);
                }
                acc.matelas.balance = convertAmount(acc.matelas.balance || 0, oldCur, newCur, newRate);
                acc.matelas.target = convertAmount(acc.matelas.target || 0, oldCur, newCur, newRate);
                acc.settings.weeklyBudgetAnchor = convertAmount(acc.settings.weeklyBudgetAnchor || 45, oldCur, newCur, newRate);
            }
            acc.settings.currency = newCur;
            acc.settings.rate = newRate;
            acc.settings.rhythmThreshold = Math.min(1, Math.max(0.2, (Number(document.getElementById('setting-threshold').value) || 80) / 100));
            acc.settings.weekDaysRemaining = Math.min(14, Math.max(1, Number(document.getElementById('setting-week-days').value) || 6));
            enqueueSyncOperation(acc, 'settings_saved', {});
            saveRootState();
            render();
            showToast('Repères appliqués.');
        });

        on('btn-sync-now', 'click', () => {
            if (!getAuthToken()) {
                showToast('Connecte-toi avec un compte cloud pour synchroniser.', 'warning');
                return;
            }
            runIdempotentSync();
        });

        on('period-select', 'change', (e) => {
            getActiveAccount().activePeriodId = e.target.value;
            saveRootState();
            render();
        });
        on('btn-new-period', 'click', () => document.getElementById('new-period-box').classList.toggle('hidden'));
        on('btn-cancel-period', 'click', () => document.getElementById('new-period-box').classList.add('hidden'));
        on('btn-create-period', 'click', () => {
            const acc = getActiveAccount();
            const label = document.getElementById('new-period-label').value.trim();
            if (!label) return;
            const pid = 'per-' + Date.now();
            acc.periods.push({ id: pid, label, type: document.getElementById('new-period-type').value });
            acc.activePeriodId = pid;
            document.getElementById('new-period-label').value = '';
            document.getElementById('new-period-box').classList.add('hidden');
            enqueueSyncOperation(acc, 'period_created', { periodId: pid });
            saveRootState();
            render();
        });

        on('btn-load-demo', 'click', loadHomeWeekScenario);

        on('btn-advance-day', 'click', () => {
            const acc = getActiveAccount();
            const ch = ensureChallengeState(acc);
            if (computeRhythm(acc).status === 'depassement') ch.streakDays = 0;
            acc.simDay += 1;
            if (acc.settings.weekDaysRemaining > 1) acc.settings.weekDaysRemaining -= 1;
            triggerDueReminders(acc);
            enqueueSyncOperation(acc, 'day_advanced', { simDay: acc.simDay });
            saveRootState();
            render();
        });

        on('btn-open-draw', 'click', () => {
            matelasActionMode = 'draw';
            document.getElementById('matelas-action-title').textContent = 'Puiser dans le matelas (vers canal courant)';
            document.getElementById('matelas-action-box').classList.remove('hidden');
        });
        on('btn-open-topup', 'click', () => {
            matelasActionMode = 'topup';
            document.getElementById('matelas-action-title').textContent = 'Ajouter à la réserve unforeseen';
            document.getElementById('matelas-action-box').classList.remove('hidden');
        });
        on('btn-close-matelas-box', 'click', () => {
            matelasActionMode = null;
            document.getElementById('matelas-action-box').classList.add('hidden');
        });

        on('btn-confirm-matelas-action', 'click', () => {
            if (!matelasActionMode) return;
            const acc = getActiveAccount();
            const ref = acc.settings.currency;
            const rate = acc.settings.rate;
            const amount = Number(document.getElementById('matelas-amount').value);
            const currency = document.getElementById('matelas-currency').value;
            const channel = document.getElementById('matelas-channel').value;
            const reason = document.getElementById('matelas-reason').value.trim() ||
                (matelasActionMode === 'draw' ? 'Imprévu matelas' : 'Reconstitution réserve');

            if (!amount || amount <= 0) { showToast('Montant invalide.', 'error'); return; }
            const amtInRef = convertAmount(amount, currency, ref, rate);

            if (matelasActionMode === 'draw') {
                if (amtInRef > acc.matelas.balance + 1e-9) { showToast('Solde matelas insuffisant.', 'error'); return; }
                acc.matelas.balance = Math.max(0, acc.matelas.balance - amtInRef);
                acc.matelas.needsReconstitutionAlert = true;
                acc.channelBalances[channel] = (Number(acc.channelBalances[channel]) || 0) + amtInRef;
                acc.matelas.history.push({ id: Storage.generateUuid(), day: acc.simDay, kind: 'draw', amount, currency, channel, reason });
                acc.entries.push({
                    id: Storage.generateUuid(), day: acc.simDay, periodId: acc.activePeriodId, type: 'imprevu',
                    amount, currency, rateApplied: rate, channel, category: 'matelas unforeseen', motif: reason, contextState: 'normal'
                });
            } else {
                const currentChBalance = Number(acc.channelBalances[channel]) || 0;
                if (amtInRef > currentChBalance + 1e-9) { showToast(`Solde insuffisant sur ${channel}.`, 'error'); return; }
                acc.channelBalances[channel] = Math.max(0, currentChBalance - amtInRef);
                acc.matelas.balance += amtInRef;
                if (acc.matelas.balance >= acc.matelas.target) acc.matelas.needsReconstitutionAlert = false;
                acc.matelas.history.push({ id: Storage.generateUuid(), day: acc.simDay, kind: 'topup', amount, currency, channel, reason });
            }

            document.getElementById('matelas-amount').value = '';
            document.getElementById('matelas-reason').value = '';
            document.getElementById('matelas-action-box').classList.add('hidden');
            enqueueSyncOperation(acc, 'matelas_moved', { mode: matelasActionMode });
            saveRootState();
            render();
            showToast('Mouvement de réserve enregistré.');
        });

        document.querySelectorAll('.entry-tab').forEach((btn) => {
            btn.addEventListener('click', () => setEntryTab(btn.dataset.entryType));
        });

        on('quick-entry-form', 'submit', (e) => {
            e.preventDefault();
            const acc = getActiveAccount();
            const ref = acc.settings.currency;
            const rate = acc.settings.rate;

            if (currentEntryTab === 'a_venir') {
                const title = document.getElementById('upcoming-title').value.trim();
                if (!title) { showToast('Titre requis.', 'error'); return; }
                const daysOffset = Math.max(0, Number(document.getElementById('upcoming-days').value) || 0);
                const estAmount = Math.max(0, Number(document.getElementById('upcoming-amount').value) || 0);
                const currency = document.getElementById('upcoming-currency').value;
                const entryId = Storage.generateUuid();

                acc.entries.push({
                    id: entryId, day: acc.simDay, periodId: acc.activePeriodId, type: 'a_venir',
                    amount: estAmount || null, currency, rateApplied: rate, channel: null,
                    category: 'à venir', motif: title, contextState: 'normal'
                });
                acc.reminders.push({
                    id: Storage.generateUuid(), sourceEntryId: entryId, title, estimatedAmount: estAmount, currency,
                    dueDay: acc.simDay + daysOffset, etat: daysOffset === 0 ? 'declenche' : 'planifie'
                });
                document.getElementById('upcoming-title').value = '';
                document.getElementById('upcoming-amount').value = '';
            } else if (currentEntryTab === 'note') {
                const text = document.getElementById('note-text').value.trim();
                if (!text) { showToast('Texte requis.', 'error'); return; }
                acc.entries.push({
                    id: Storage.generateUuid(), day: acc.simDay, periodId: acc.activePeriodId, type: 'note',
                    amount: null, currency: null, rateApplied: rate, channel: null, category: null,
                    motif: text, contextState: document.getElementById('note-state').value
                });
                document.getElementById('note-text').value = '';
            } else {
                const amount = Number(document.getElementById('entry-amount').value);
                if (!amount || amount <= 0) { showToast('Montant invalide.', 'error'); return; }
                const currency = document.getElementById('entry-currency').value;
                const channel = document.getElementById('entry-channel').value;
                const category = document.getElementById('entry-category').value.trim() ||
                    (currentEntryTab === 'entree' ? 'entrée' : 'dépense');
                const motif = document.getElementById('entry-motif').value.trim() || category;
                const amtInRef = convertAmount(amount, currency, ref, rate);
                const channelBalance = Number(acc.channelBalances[channel]) || 0;

                if (currentEntryTab === 'entree') {
                    acc.channelBalances[channel] = channelBalance + amtInRef;
                    if (amtInRef > acc.settings.weeklyBudgetAnchor) acc.settings.weeklyBudgetAnchor = amtInRef;
                } else {
                    if (amtInRef > channelBalance + 1e-6) {
                        showToast(`Solde insuffisant sur ${channel}. Dépense non enregistrée.`, 'warning');
                        return;
                    }
                    acc.channelBalances[channel] = channelBalance - amtInRef;
                }

                acc.entries.push({
                    id: Storage.generateUuid(), day: acc.simDay, periodId: acc.activePeriodId, type: currentEntryTab,
                    amount, currency, rateApplied: rate, channel, category, motif,
                    contextState: document.getElementById('movement-context').value
                });
                document.getElementById('entry-amount').value = '';
                document.getElementById('entry-motif').value = '';
            }

            enqueueSyncOperation(acc, 'entry_saved', { type: currentEntryTab });
            saveRootState();
            render();
            showToast('Enregistré.');
        });

        on('btn-trigger-due', 'click', () => {
            const acc = getActiveAccount();
            triggerDueReminders(acc);
            enqueueSyncOperation(acc, 'reminders_triggered', {});
            saveRootState();
            render();
        });

        on('reminders-list', 'click', (e) => {
            const btn = e.target.closest('button[data-action]');
            if (!btn) return;
            const acc = getActiveAccount();
            const ref = acc.settings.currency;
            const rate = acc.settings.rate;
            const rem = acc.reminders.find((r) => r.id === btn.dataset.id);
            if (!rem) return;

            if (btn.dataset.action === 'confirm-reminder') {
                const amountInput = [...document.querySelectorAll('input[data-confirm-amt]')].find((el) => el.dataset.confirmAmt === rem.id);
                const channelInput = [...document.querySelectorAll('select[data-confirm-ch]')].find((el) => el.dataset.confirmCh === rem.id);
                const paidAmount = Number(amountInput?.value);
                const channel = channelInput?.value || 'M-Pesa';
                if (!paidAmount || paidAmount <= 0) return;

                const amtInRef = convertAmount(paidAmount, rem.currency || ref, ref, rate);
                const channelBalance = Number(acc.channelBalances[channel]) || 0;
                if (amtInRef > channelBalance + 1e-9) {
                    showToast(`Solde insuffisant sur ${channel}.`, 'error');
                    return;
                }
                acc.channelBalances[channel] = channelBalance - amtInRef;
                acc.entries.push({
                    id: Storage.generateUuid(), day: acc.simDay, periodId: acc.activePeriodId, type: 'depense',
                    amount: paidAmount, currency: rem.currency || ref, rateApplied: rate, channel,
                    category: 'échéance confirmée', motif: rem.title, contextState: 'normal'
                });
                rem.etat = 'confirme';
            } else if (btn.dataset.action === 'postpone-reminder') {
                rem.dueDay += 2;
                rem.etat = 'reporte';
            } else if (btn.dataset.action === 'cancel-reminder') {
                rem.etat = 'annule';
            }
            enqueueSyncOperation(acc, 'reminder_updated', { reminderId: rem.id });
            saveRootState();
            render();
        });

        on('history-list', 'click', (e) => {
            const delBtn = e.target.closest('button[data-delete-entry]');
            if (delBtn) deleteEntryAndRecalculate(delBtn.dataset.deleteEntry);
        });
        on('history-type-filter', 'change', () => renderHistory(getActiveAccount()));
        on('history-search-input', 'input', () => renderHistory(getActiveAccount()));

        on('btn-export-json', 'click', () => {
            const acc = getActiveAccount();
            // Les empreintes de mot de passe et de PIN ne sont jamais exportées.
            const { passwordHash, pinHash, authSalt, remoteSnapshotUpdatedAt, ...exportable } = acc;
            const jsonStr = JSON.stringify(exportable, null, 2);
            document.getElementById('export-box-title').textContent = 'Export JSON (Sauvegarde compte)';
            document.getElementById('export-textarea').value = jsonStr;
            document.getElementById('export-box').classList.remove('hidden');
            downloadTextFile(`homewise-backup-${acc.matricule}.json`, jsonStr, 'application/json');
        });

        on('btn-export-csv', 'click', () => {
            const acc = getActiveAccount();
            const lines = ['id;jour;type;categorie;montant;devise;canal;motif'];
            for (const item of acc.entries) {
                lines.push([item.id, item.day, item.type, item.category ?? '', item.amount ?? '', item.currency ?? '', item.channel ?? '', item.motif ?? '']
                    .map(csvCell).join(';'));
            }
            const csvStr = lines.join('\n');
            document.getElementById('export-box-title').textContent = 'Export CSV (Tableur Excel)';
            document.getElementById('export-textarea').value = csvStr;
            document.getElementById('export-box').classList.remove('hidden');
            downloadTextFile(`homewise-carnet-${acc.matricule}.csv`, csvStr, 'text/csv;charset=utf-8');
        });

        on('btn-import-json-file', 'change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const imported = JSON.parse(String(reader.result || ''));
                    if (!imported || typeof imported !== 'object' || !isSafeKey(imported.studentId) ||
                        !imported.channelBalances || typeof imported.channelBalances !== 'object') {
                        showToast('Fichier JSON invalide.', 'error');
                        return;
                    }
                    delete imported.pinHint;
                    // Un compte déjà présent garde ses propres empreintes de connexion.
                    const existing = Object.prototype.hasOwnProperty.call(root.accounts, imported.studentId)
                        ? root.accounts[imported.studentId]
                        : null;
                    imported.authSalt = existing?.authSalt || imported.authSalt || Storage.generateSalt();
                    imported.passwordHash = existing?.passwordHash || imported.passwordHash || Storage.fallbackHashHex(Storage.generateUuid());
                    imported.pinHash = existing?.pinHash || imported.pinHash || Storage.fallbackHashHex(Storage.generateUuid());
                    if (!Array.isArray(imported.syncQueue)) imported.syncQueue = [];
                    if (!Array.isArray(imported.syncedKeys)) imported.syncedKeys = [];
                    if (SelfHeal) SelfHeal.repairAccountIntegrity(imported);

                    root.accounts[imported.studentId] = imported;
                    root.activeAccountId = imported.studentId;
                    setAuthToken(null);
                    verifiedPrimeAccountId = null;
                    root.isLocked = true;
                    saveRootState();
                    render();
                    showToast(`Sauvegarde restaurée pour ${imported.name}. Saisis ton PIN pour continuer.`);
                } catch (_) {
                    showToast('Impossible de lire le fichier JSON.', 'error');
                }
            };
            reader.readAsText(file);
            e.target.value = '';
        });

        on('btn-copy-export', 'click', async () => {
            const ta = document.getElementById('export-textarea');
            if (!ta.value) return;
            if (navigator.clipboard) {
                try {
                    await navigator.clipboard.writeText(ta.value);
                    showToast('Copié dans le presse-papiers.');
                    return;
                } catch (_) {}
            }
            ta.focus();
            ta.select();
        });

        on('btn-close-export', 'click', () => document.getElementById('export-box').classList.add('hidden'));
        on('btn-reset-data', 'click', () => document.getElementById('reset-confirm-box').classList.remove('hidden'));
        on('btn-cancel-reset', 'click', () => document.getElementById('reset-confirm-box').classList.add('hidden'));
        on('btn-confirm-reset', 'click', () => {
            setAuthToken(null);
            verifiedPrimeAccountId = null;
            root = createDefaultRootState();
            saveRootState();
            document.getElementById('reset-confirm-box').classList.add('hidden');
            render();
            showToast('Données réinitialisées.');
        });
    }

    // ===== DÉMARRAGE =====
    bindEvents();

    const resetTokenFromUrl = new URL(window.location.href).searchParams.get('resetToken');
    if (resetTokenFromUrl) {
        passwordResetToken = resetTokenFromUrl;
        window.history.replaceState(null, '', window.location.pathname);
        setPortalPane(0);
        document.getElementById('password-reset-panel')?.classList.remove('hidden');
    }

    window.addEventListener('online', () => {
        root.isOnline = true;
        saveRootState();
        render();
        if (getAuthToken()) {
            showToast('Connexion rétablie : synchronisation automatique en cours.');
            setTimeout(() => { runIdempotentSync(); }, 300);
        }
    });
    window.addEventListener('offline', () => {
        root.isOnline = false;
        saveRootState();
        render();
        showToast('Connexion interrompue : les modifications restent disponibles hors ligne.', 'warning');
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && navigator.onLine && getAuthToken() && root.isAuthenticated) {
            setTimeout(() => { runIdempotentSync(); }, 300);
        }
    });

    setBottomNavTab(currentNavTab);

    if (SelfHeal) {
        SelfHeal.installGlobalCrashGuard(() => {
            root = SelfHeal.runFullSystemRepair(root, createDefaultRootState).repairedRoot;
            saveRootState();
            try { render(); } catch (_) {}
        });
    }

    render();

    // Version enregistrée dans IndexedDB : utilisée seulement si elle est plus récente.
    Storage.loadFromIdbOrLocal(createDefaultRootState, normalizeRootObject).then((loaded) => {
        const currentTs = Date.parse(getActiveAccount()?.updatedAt || '') || 0;
        const loadedAcc = loaded?.accounts?.[loaded?.activeAccountId];
        const loadedTs = Date.parse(loadedAcc?.updatedAt || '') || 0;
        if (loadedTs > currentTs) {
            root = SelfHeal ? SelfHeal.runFullSystemRepair(loaded, createDefaultRootState).repairedRoot : loaded;
            saveRootState();
            render();
        }
    }).catch((error) => {
        console.error('[HomeWise] Chargement IndexedDB impossible :', error);
    });
})();
