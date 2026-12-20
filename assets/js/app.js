/* ==========================================================================
   HOMEWISE — CONTRÔLEUR PRINCIPAL (assets/js/app.js)
   Gestion de l'interface, des données locales et de la synchronisation
   ========================================================================== */
/* global window, document, navigator, fetch, AbortController, localStorage,
   sessionStorage, setTimeout, clearTimeout, indexedDB, crypto, TextEncoder,
   Blob, URL, FileReader, Notification */

(function () {
    'use strict';

    const Storage = window.HomeWiseStorage;
    const Charts = window.HomeWiseCharts;
    const SelfHeal = window.HomeWiseSelfHeal;

    const SYNC_ENDPOINT = '/api/v1/sync';
    const CHANNELS = ['M-Pesa', 'Airtel Money', 'Espèces'];
    const AUTH_TOKEN_KEY = 'homewise_api_token';
    const JC_CONFIG = Object.freeze({
        name: 'JC',
        fullName: 'Assistante budgétaire Jécolia',
        description: 'Analyse locale du budget, des achats et des échéances',
        primeOnly: true,
        requiredStatus: 'Prime',
        upgradeTab: 'compte',
        launcherLabel: 'Demander à JC',
        unavailableMessage: 'JC est réservée aux comptes Prime.',
        suggestions: [
            { label: 'Puis-je acheter ?', question: 'Puis-je acheter quelque chose aujourd’hui ?' },
            { label: 'Analyser mon rythme', question: 'Analyse mon rythme budgétaire' },
            { label: 'Mes échéances', question: 'Quelles sont mes prochaines échéances ?' }
        ]
    });

    let deferredInstallPrompt = null;
    let passwordResetToken = '';
    let verifiedPrimeAccountId = null;
    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
    });

    async function triggerPwaInstall() {
        if (deferredInstallPrompt) {
            deferredInstallPrompt.prompt();
            await deferredInstallPrompt.userChoice;
            deferredInstallPrompt = null;
            return;
        }
        showToast('Menu navigateur (⋮ ou Partager) → « Installer l’application » ou « Ajouter à l’écran d’accueil ».');
    }

    async function enableBudgetNotifications() {
        if (!('Notification' in window)) {
            showToast('Notifications non prises en charge par ce navigateur.', 'warning');
            return;
        }
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            showToast('Notifications refusées.', 'warning');
            return;
        }
        new Notification('HomeWise', {
            body: 'Rappels budgétaires actifs.',
            icon: './assets/icons/icon-192.svg'
        });
        showToast('Rappels budgétaires activés.');
    }

    function getAuthToken() {
        try {
            return sessionStorage.getItem(AUTH_TOKEN_KEY) || '';
        } catch (_) {
            return '';
        }
    }

    function setAuthToken(token) {
        delete root.authToken;
        try {
            if (token) sessionStorage.setItem(AUTH_TOKEN_KEY, token);
            else sessionStorage.removeItem(AUTH_TOKEN_KEY);
        } catch (_) {}
    }

    async function postApi(path, body, authRequired = false) {
        const headers = { 'Content-Type': 'application/json' };
        const token = getAuthToken();
        if (authRequired && token) headers.Authorization = `Bearer ${token}`;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
            const response = await fetch(path, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: controller.signal
            });
            let data = {};
            try {
                data = await response.json();
            } catch (_) {}
            return { ok: response.ok, status: response.status, data };
        } finally {
            clearTimeout(timeout);
        }
    }

    async function getApi(path, authRequired = false) {
        const headers = {};
        const token = getAuthToken();
        if (authRequired && token) headers.Authorization = `Bearer ${token}`;
        const response = await fetch(path, { headers });
        let data = {};
        try {
            data = await response.json();
        } catch (_) {}
        return { ok: response.ok, status: response.status, data };
    }

    if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    function formatStatusLabel(status) {
        if (status === 'verifie') return 'Vérifié';
        if (status === 'en_attente') return 'En attente';
        if (status === 'a_renouveler') return 'À renouveler';
        return status || 'En attente';
    }

    function createAccountData(opts) {
        const refCurrency = opts.currency === 'CDF' ? 'CDF' : 'USD';
        const defaultTarget = refCurrency === 'USD' ? 20 : 56000;
        const initialReserve = Number(opts.matelasBalance ?? 0) || 0;
        const studentId = opts.studentId || opts.accountId || Storage.generateUuid();
        const authSalt = opts.authSalt || Storage.generateSalt();
        const rawPin = String(opts.pin || (Number.parseInt(Storage.generateSalt().slice(0, 8), 16) % 10000))
            .padStart(4, '0')
            .slice(0, 4);
        const rawPass = opts.password || Storage.generateUuid();
        const nowIso = opts.updatedAt || new Date().toISOString();

        return {
            studentId,
            accountId: studentId,
            name: opts.name,
            contact: opts.contact,
            authSalt,
            passwordHash: opts.passwordHash || Storage.fallbackHashHex(`${authSalt}:${rawPass}`),
            pinHash: opts.pinHash || Storage.fallbackHashHex(`${authSalt}:${rawPin}`),
            university: opts.university || 'Université de Kinshasa (UNIKIN)',
            level: opts.level || 'L2 Sciences',
            matricule: opts.matricule || ('ETU-2026-' + Math.floor(15000 + Math.random() * 84999)),
            academicYear: opts.academicYear || '2026-2027',
            verificationStatus: opts.verificationStatus || 'verifie',
            isSynced: Boolean(opts.isSynced),
            updatedAt: nowIso,
            lastSyncAt: opts.lastSyncAt || null,
            simDay: 1,
            challenge: { streakDays: 0, bestStreak: 0, validatedDays: [], shield7dUnlocked: false },
            settings: {
                currency: refCurrency,
                rate: Math.max(100, Number(opts.rate) || 2800),
                rhythmThreshold: 0.80,
                weekDaysRemaining: 6,
                weeklyBudgetAnchor: 45
            },
            activePeriodId: 'per-s1-cours',
            periods: [
                { id: 'per-s1-cours', label: 'Semestre 1 - Cours', type: 'cours' },
                { id: 'per-examens', label: 'Session Examens', type: 'examens' },
                { id: 'per-vacances', label: 'Vacances', type: 'vacances' }
            ],
            channelBalances: {
                'M-Pesa': Number(opts.mpesaBalance ?? 0) || 0,
                'Airtel Money': Number(opts.airtelBalance ?? 0) || 0,
                'Espèces': Number(opts.cashBalance ?? 0) || 0
            },
            matelas: {
                id: Storage.generateUuid(),
                studentId,
                protected: true,
                balance: initialReserve,
                target: Number(opts.matelasTarget ?? defaultTarget) || defaultTarget,
                needsReconstitutionAlert: false,
                history: initialReserve > 0 ? [{
                    id: Storage.generateUuid(),
                    day: 1,
                    kind: 'topup',
                    amount: initialReserve,
                    currency: refCurrency,
                    channel: 'Matelas Unforeseen',
                    reason: 'Matelas unforeseen protégé initial'
                }] : []
            },
            entries: [],
            reminders: [],
            collections: [],
            isPro: Boolean(opts.isPro),
            proRequestStatus: opts.proRequestStatus || null,
            syncQueue: [],
            syncedKeys: []
        };
    }

    async function hydrateAccountHashes(acc, rawPin, rawPassword) {
        if (!acc.authSalt) acc.authSalt = Storage.generateSalt();
        if (rawPin) {
            acc.pinHash = await Storage.hashSecret(rawPin, acc.authSalt);
        }
        if (rawPassword) {
            acc.passwordHash = await Storage.hashSecret(rawPassword, acc.authSalt);
        }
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

        const state = {
            isOnline: false,
            isAuthenticated: false,
            isLocked: false,
            authToken: null,
            viewportMode: 'compact',
            theme: 'light',
            activeAccountId: initialAccount.studentId,
            accounts: {
                [initialAccount.studentId]: initialAccount
            }
        };
        return state;
    }

    function normalizeRootObject(parsed, fallback) {
        if (!parsed || typeof parsed !== 'object' || !parsed.accounts) return fallback;
        const normalized = {
            isOnline: typeof parsed.isOnline === 'boolean' ? parsed.isOnline : fallback.isOnline,
            isAuthenticated: typeof parsed.isAuthenticated === 'boolean' ? parsed.isAuthenticated : false,
            isLocked: Boolean(parsed.isLocked),
            viewportMode: parsed.viewportMode === 'fullscreen' ? 'fullscreen' : 'compact',
            theme: parsed.theme === 'dark' ? 'dark' : 'light',
            activeAccountId: parsed.accounts[parsed.activeAccountId] ? parsed.activeAccountId : fallback.activeAccountId,
            accounts: parsed.accounts,
        };
        for (const account of Object.values(normalized.accounts)) {
            if (account && typeof account === 'object') delete account.pinHint;
        }
        return normalized;
    }

    Storage.resetForRelease('homewise-fresh-start-2026-12-20');
    let root = Storage.loadFromLocalSync(createDefaultRootState, normalizeRootObject);
    if (SelfHeal) {
        root = SelfHeal.runFullSystemRepair(root, createDefaultRootState).repairedRoot;
    }
    let currentEntryTab = 'entree';
    let currentNavTab = 'accueil';
    let currentPortalPane = 0;
    let matelasActionMode = null;

    function saveRootState() {
        return Storage.saveToLocalAndIdb(root);
    }

    function applyTheme(themeName) {
        const mode = themeName === 'dark' ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', mode);
        document.querySelector('meta[name="theme-color"]')?.setAttribute(
            'content',
            mode === 'dark' ? '#090D16' : '#123A63'
        );
        root.theme = mode;
        const btnTheme = document.getElementById('btn-toggle-theme');
        if (btnTheme) btnTheme.textContent = mode === 'dark' ? 'Clair' : 'Sombre';
    }

    function setViewportMode(mode) {
        const appEl = document.getElementById('app');
        const btn = document.getElementById('btn-viewport-mode');
        const portalBtn = document.getElementById('portal-btn-viewport');
        const navInner = document.querySelector('#official-bottom-nav > div');
        if (!appEl) return;

        if (mode === 'fullscreen') {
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
        root.viewportMode = mode;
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
            if (el) {
                const show = key === tabName;
                el.classList.toggle('hidden', !show);
                if (show) {
                    el.classList.remove('tab-pane');
                    void el.offsetWidth;
                    el.classList.add('tab-pane');
                }
            }
        });
        document.querySelectorAll('.bottom-nav-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.navTab === tabName);
        });
    }

    function getActiveAccount() {
        if (!root.accounts[root.activeAccountId]) {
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
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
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
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 2500) : null;
        try {
            const res = await fetch(SYNC_ENDPOINT, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(getAuthToken() ? { Authorization: `Bearer ${getAuthToken()}` } : {})
                },
                body: JSON.stringify({
                    studentId: acc.studentId,
                    matricule: acc.matricule,
                    operations: batchItems,
                    snapshot: acc,
                    baseUpdatedAt: acc.remoteSnapshotUpdatedAt || null
                }),
                signal: controller ? controller.signal : undefined
            });
            if (timer) clearTimeout(timer);
            let data = {};
            try { data = await res.json(); } catch (_) {}
            if (!res.ok) return { ok: false, remote: false, reason: `http_${res.status}`, status: res.status, data };
            acc.remoteSnapshotUpdatedAt = data.updatedAt || data.snapshotUpdatedAt || new Date().toISOString();
            return { ok: true, remote: true, data };
        } catch (_) {
            if (timer) clearTimeout(timer);
            return { ok: false, remote: false, reason: 'network_or_api_unavailable' };
        }
    }

    async function runIdempotentSync() {
        const acc = getActiveAccount();
        if (!root.isOnline) {
            showToast('Mode hors ligne actif : active « En ligne » pour synchroniser.', 'warning');
            return;
        }
        const pending = acc.syncQueue.slice();
        let processedCount = 0;
        for (const item of pending) {
            if (!acc.syncedKeys.includes(item.syncKey)) {
                processedCount++;
            }
        }
        const backendResult = await tryPostBatchToBackend(acc, pending);
        if (!backendResult.ok) {
            acc.isSynced = false;
            saveRootState();
            render();
            if (backendResult.status === 409 && backendResult.data?.snapshot) {
                await restoreCloudAccount(
                    acc,
                    backendResult.data.snapshot,
                    null,
                    null,
                    backendResult.data.updatedAt
                );
                render();
                showToast('Conflit detecte : version distante chargee pour votre verification.', 'warning');
                return;
            }
            showToast('Synchronisation impossible : les opérations restent dans la file pour une nouvelle tentative.', 'warning');
            return;
        }
        for (const item of pending) {
            if (!acc.syncedKeys.includes(item.syncKey)) acc.syncedKeys.push(item.syncKey);
        }
        acc.syncQueue = [];
        acc.isSynced = true;
        acc.updatedAt = new Date().toISOString();
        acc.lastSyncAt = backendResult.remote ? `Jour ${acc.simDay} • Cloud PG OK` : `Jour ${acc.simDay} • IndexedDB OK`;

        saveRootState();
        render();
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
            syncQueue: acc.syncQueue,
            syncedKeys: acc.syncedKeys,
            isPro: Boolean(acc.isPro),
            proRequestStatus: acc.proRequestStatus
        };
        Object.assign(acc, snapshot);
        Object.assign(acc, preserved);
        acc.studentId = remoteUserId(acc, snapshot);
        acc.accountId = acc.studentId;
        acc.isSynced = true;
        acc.remoteSnapshotUpdatedAt = updatedAt || acc.remoteSnapshotUpdatedAt || null;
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
            launcher.classList.toggle('hidden', root.isAuthenticated ? false : true);
            launcher.querySelector('span:last-child').textContent = available
                ? JC_CONFIG.launcherLabel
                : 'JC — Réservée Prime';
            launcher.setAttribute('aria-disabled', available ? 'false' : 'true');
        }
        if (navJc) {
            navJc.classList.toggle('jc-disabled', !available);
            navJc.setAttribute('aria-disabled', available ? 'false' : 'true');
            navJc.querySelector('span:last-child').textContent = available ? JC_CONFIG.name : 'JC · Prime';
        }
        if (!available && panel) panel.classList.add('hidden');
    }

    function addJcMessage(message, sender = 'assistant') {
        const messages = document.getElementById('jc-assistant-messages');
        if (!messages) return;
        const item = document.createElement('div');
        item.className = `jc-message jc-message--${sender}`;
        item.textContent = String(message || '');
        messages.appendChild(item);
        messages.scrollTop = messages.scrollHeight;
    }

    function answerJcQuestion(question) {
        const acc = getActiveAccount();
        const rhythm = computeRhythm(acc);
        const ref = acc.settings.currency;
        const text = String(question || '').trim().toLowerCase();
        let answer = '';

        if (text.includes('acheter') || text.includes('achat') || text.includes('dépens')) {
            if (rhythm.available <= 0.009) {
                answer = `Pour l'instant, JC vous conseille de ne pas acheter : votre solde courant est épuisé. Protégez d'abord le matelas et les échéances à venir.`;
            } else {
                const daily = rhythm.available / rhythm.daysLeft;
                answer = `Oui, seulement si l'achat reste compatible avec votre limite quotidienne de ${formatMoney(daily, ref)}. Vous disposez actuellement de ${formatMoney(rhythm.available, ref)} pour ${rhythm.daysLeft} jour${rhythm.daysLeft > 1 ? 's' : ''}.`;
            }
        } else if (text.includes('rythme') || text.includes('budget') || text.includes('analyse')) {
            answer = `Votre rythme est ${rhythm.label.toLowerCase()}. Vous avez dépensé ${formatMoney(rhythm.spent, ref)} sur un repère de ${formatMoney(rhythm.anchor, ref)}. Il reste ${formatMoney(rhythm.available, ref)} et ${rhythm.daysLeft} jour${rhythm.daysLeft > 1 ? 's' : ''}.`;
        } else if (text.includes('échéance') || text.includes('rappel') || text.includes('prochain')) {
            const reminders = (acc.reminders || []).filter((item) => item.etat !== 'termine').sort((a, b) => (a.dueDay || 0) - (b.dueDay || 0)).slice(0, 3);
            if (!reminders.length) {
                answer = 'Vous n’avez aucune échéance active pour le moment. Vous pouvez en ajouter une depuis le carnet.';
            } else {
                answer = 'Vos prochaines échéances sont : ' + reminders.map((item) =>
                    `${item.title} dans ${Math.max(0, (item.dueDay || acc.simDay) - acc.simDay)} jour${Math.max(0, (item.dueDay || acc.simDay) - acc.simDay) > 1 ? 's' : ''}`
                ).join(', ') + '.';
            }
        } else if (text.includes('matelas') || text.includes('réserve')) {
            const reserve = acc.matelas?.balance || 0;
            answer = `Votre matelas protège actuellement ${formatMoney(reserve, ref)}. JC vous recommande de ne puiser dedans qu’après avoir confirmé qu’il s’agit d’un imprévu réel.`;
        } else if (text.includes('bonjour') || text.includes('merci') || text.includes('nom')) {
            answer = 'Je suis JC, l’assistante budgétaire Jécolia de HomeWise. Je peux analyser votre rythme, vos échéances et votre capacité d’achat.';
        } else {
            answer = `Je suis JC. Selon votre situation actuelle, votre solde disponible est ${formatMoney(rhythm.available, ref)} et votre rythme est ${rhythm.label.toLowerCase()}. Pour une réponse précise, demandez-moi si vous pouvez acheter, analyser votre rythme ou consulter vos échéances.`;
        }
        addJcMessage(answer, 'assistant');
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
        const open = typeof forceOpen === 'boolean'
            ? forceOpen
            : panel.classList.contains('hidden');
        panel.classList.toggle('hidden', !open);
        launcher.setAttribute('aria-expanded', open ? 'true' : 'false');
        launcher.classList.toggle('hidden', open);
        if (open) {
            setTimeout(() => document.getElementById('jc-assistant-input')?.focus(), 80);
        }
    }

    function computeWeeklyAvailableExcludedMatelas(acc) {
        let sum = 0;
        for (const ch of CHANNELS) {
            sum += Number(acc.channelBalances[ch]) || 0;
        }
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
        if (!Array.isArray(acc.challenge.validatedDays)) {
            acc.challenge.validatedDays = [];
        }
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
        const activePeriod = acc.periods.find(p => p.id === acc.activePeriodId);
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
            }
        }
        return triggered;
    }

    function computeAlerts(acc) {
        const alerts = [];
        const triggered = acc.reminders.filter(r => r.etat === 'declenche');
        if (triggered.length > 0) {
            alerts.push({
                title: `Échéance à traiter (${triggered.length})`,
                message: triggered.map(r => `« ${r.title} » (Jour ${r.dueDay})`).join(' • ')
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
        currentPortalPane = paneIndex === 1 ? 1 : 0;
        const loginTab = document.getElementById('portal-tab-login');
        const regTab = document.getElementById('portal-tab-register');
        const loginPanel = document.getElementById('portal-login-panel');
        const regPanel = document.getElementById('portal-register-panel');
        if (currentPortalPane === 0) {
            loginTab.classList.add('active');
            regTab.classList.remove('active');
            loginPanel.classList.remove('hidden');
            regPanel.classList.add('hidden');
        } else {
            regTab.classList.add('active');
            loginTab.classList.remove('active');
            regPanel.classList.remove('hidden');
            loginPanel.classList.add('hidden');
        }
        clearRegisterFieldErrors();
        hidePortalFeedback();
    }

    function clearRegisterFieldErrors() {
        ['err-reg-name', 'err-reg-contact', 'err-reg-password', 'err-reg-pin', 'err-reg-university'].forEach(id => {
            const el = document.getElementById(id);
            if (el) { el.textContent = ''; el.classList.add('hidden'); }
        });
    }

    function setRegisterFieldError(errId, message) {
        const el = document.getElementById(errId);
        if (el) { el.textContent = message; el.classList.remove('hidden'); }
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
        el.style.backgroundColor = type === 'error' ? '#FEF2F2' : '#EEF3F9';
        el.style.color = type === 'error' ? '#991B1B' : '#1B365D';
        el.style.borderColor = type === 'error' ? '#FCA5A5' : '#BFDBFE';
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
        for (const a of Object.values(root.accounts)) {
            const opt = document.createElement('option');
            opt.value = a.studentId;
            opt.textContent = `${a.name} (${a.matricule}) — ${formatStatusLabel(a.verificationStatus)}`;
            if (a.studentId === acc.studentId) opt.selected = true;
            switcher.appendChild(opt);
        }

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
        document.getElementById('weekly-secondary-display').textContent = `Équivalent : ${formatMoney(convertAmount(rhythm.available, ref, otherCurrency, rate), otherCurrency)} (taux : ${rate} FC / 1 $)`;

        const dot = document.getElementById('rhythm-dot');
        const bar = document.getElementById('rhythm-bar');
        const color = rhythm.status === 'sain' ? '#1B365D' : rhythm.status === 'tendu' ? '#D97706' : '#991B1B';
        dot.style.backgroundColor = color;
        bar.style.backgroundColor = color;
        document.getElementById('rhythm-label').textContent = rhythm.label;
        document.getElementById('rhythm-detail').textContent = rhythm.detail;
        document.getElementById('pace-summary').textContent = `Dépenses période : ${formatMoney(rhythm.spent, ref)}`;
        document.getElementById('days-left-summary').textContent = `${rhythm.daysLeft} jour${rhythm.daysLeft > 1 ? 's' : ''} restant${rhythm.daysLeft > 1 ? 's' : ''}`;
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
                li.innerHTML = `<span style="font-size:12px;"><strong style="color:var(--text-muted);">[J${h.day}]</strong> ${escapeHtml(h.reason || h.channel)}</span><span style="color:${isDraw ? '#991B1B' : '#0F766E'}; font-weight:700; font-size:12px;">${isDraw ? '−' : '+'}${formatMoney(h.amount, h.currency)}</span>`;
                mhList.appendChild(li);
            }
        }

        const alerts = computeAlerts(acc);
        document.getElementById('home-alerts-count').textContent = alerts.length;
        const openRemindersCount = acc.reminders.filter(r => r.etat !== 'confirme' && r.etat !== 'annule').length;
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

    function renderReminders(acc) {
        const container = document.getElementById('reminders-list');
        container.innerHTML = '';
        if (!acc.reminders.length) {
            container.innerHTML = '<p class="card-caption" style="font-style:italic;">Aucun rappel d’échéance enregistré.</p>';
            return;
        }
        for (const r of acc.reminders.slice().reverse()) {
            const card = document.createElement('div');
            card.className = 'soft-panel';
            const estText = r.estimatedAmount > 0 ? ` • Estimé : ${formatMoney(r.estimatedAmount, r.currency)}` : '';
            card.innerHTML = `<div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;"><div><strong style="font-size:12.5px;">${escapeHtml(r.title)}</strong><p class="card-caption tabular-nums" style="margin:2px 0 0;">Échéance : Jour ${r.dueDay}${estText}</p></div><span class="status-pill tabular-nums" style="background:var(--surface); border:1px solid var(--border); color:var(--text-main);">${escapeHtml(r.etat)}</span></div>`;
            if (r.etat === 'planifie' || r.etat === 'declenche' || r.etat === 'reporte') {
                const defaultAmt = r.estimatedAmount > 0 ? r.estimatedAmount : 10;
                const row = document.createElement('div');
                row.style.cssText = 'padding-top:8px; border-top:1px solid var(--border); display:flex; flex-wrap:wrap; align-items:center; gap:6px;';
                row.innerHTML = `<input type="number" min="0.01" step="0.01" value="${defaultAmt}" data-confirm-amt="${r.id}" class="field-input tabular-nums" style="width:76px; padding:6px 8px;" /><select data-confirm-ch="${r.id}" class="field-input" style="width:auto; padding:6px 8px;">${CHANNELS.map(c => `<option value="${c}">${c}</option>`).join('')}</select><button type="button" data-action="confirm-reminder" data-id="${r.id}" class="btn btn-primary btn-sm">Confirmer</button><button type="button" data-action="postpone-reminder" data-id="${r.id}" class="btn btn-secondary btn-sm">Reporter (+2j)</button><button type="button" data-action="cancel-reminder" data-id="${r.id}" class="btn btn-danger-outline btn-sm">Annuler</button>`;
                card.appendChild(row);
            }
            container.appendChild(card);
        }
    }

    function renderAlerts(alerts) {
        const container = document.getElementById('alerts-list');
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
        list.innerHTML = '';

        const filtered = acc.entries.filter(e => {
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

            row.innerHTML = `
                <div style="min-width:0; flex:1;">
                    <strong style="font-size:12px; display:block;">${escapeHtml(e.motif || 'Sans titre')}</strong>
                    <span class="card-caption" style="margin:0;">Jour ${e.day}${e.category ? ' • ' + escapeHtml(e.category) : ''}${e.channel ? ' • ' + escapeHtml(e.channel) : ''}</span>
                </div>
                <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
                    ${rightHtml}
                    <button type="button" data-delete-entry="${e.id}" class="btn btn-danger-outline btn-sm" style="padding:3px 7px; min-height:28px;" title="Supprimer et recalculer le solde">✕</button>
                </div>
            `;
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
            const card = document.createElement('section');
            card.className = 'soft-panel';
            const paidCount = collection.payers.filter(payer => payer.paidAt).length;
            const heading = document.createElement('div');
            heading.innerHTML = `<strong>${escapeHtml(collection.name)}</strong><p class="card-caption">${formatMoney(collection.amount, collection.currency)} par personne · ${paidCount}/${collection.payers.length} payé(s)</p>`;
            card.appendChild(heading);
            for (const payer of collection.payers) {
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

    function createCollectionReceipt(collection, payer) {
        const receipt = document.getElementById('collection-receipt');
        receipt.replaceChildren();
        receipt.classList.remove('hidden');
        const receiptNumber = `${collection.id.slice(0, 8).toUpperCase()}-${payer.id.slice(0, 6).toUpperCase()}`;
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
        details.innerHTML = `<p>Référence : ${receiptNumber}</p><p><strong>Collecte :</strong> ${escapeHtml(collection.name)}</p><p><strong>Payeur :</strong> ${escapeHtml(payer.name)}</p><p><strong>Montant reçu :</strong> ${formatMoney(collection.amount, collection.currency)}</p><p><strong>Date :</strong> ${new Date(payer.paidAt).toLocaleString('fr-FR')}</p><p>Enregistré par ${escapeHtml(getActiveAccount().name)}.</p>`;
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

    function normalizeWhatsappPhone(value) {
        let digits = String(value || '').replace(/\D/g, '');
        if (digits.startsWith('0')) digits = `243${digits.slice(1)}`;
        return digits.length >= 8 && digits.length <= 15 ? digits : '';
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
            recentEntries: acc.entries.slice(-8).reverse().map(entry => ({
                date: entry.date || entry.createdAt || '',
                label: entry.motif || entry.category || entry.type || 'Mouvement',
                amount: Number(entry.amount) || 0,
                currency: entry.currency || acc.settings.currency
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
        const idx = acc.entries.findIndex(item => item.id === entryId);
        if (idx === -1) return;

        const entry = acc.entries[idx];
        if (entry.channel && entry.amount > 0) {
            const amtInRef = convertAmount(entry.amount, entry.currency || ref, ref, entry.rateApplied || rate);
            if (entry.type === 'entree') {
                acc.channelBalances[entry.channel] = Math.max(0, (Number(acc.channelBalances[entry.channel]) || 0) - amtInRef);
            } else if (entry.type === 'depense' || entry.type === 'imprevu') {
                acc.channelBalances[entry.channel] = (Number(acc.channelBalances[entry.channel]) || 0) + amtInRef;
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
        document.querySelectorAll('.entry-tab').forEach(btn => {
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

    function bindEvents() {
        document.getElementById('portal-btn-install').addEventListener('click', triggerPwaInstall);
        document.getElementById('btn-install-pwa').addEventListener('click', triggerPwaInstall);
        document.getElementById('btn-enable-notifications').addEventListener('click', enableBudgetNotifications);
        document.getElementById('jc-assistant-launcher')?.addEventListener('click', () => toggleJcAssistant(true));
        document.getElementById('jc-assistant-close')?.addEventListener('click', () => toggleJcAssistant(false));
        document.getElementById('jc-assistant-form')?.addEventListener('submit', (event) => {
            event.preventDefault();
            const input = document.getElementById('jc-assistant-input');
            const question = input?.value.trim();
            if (!question) return;
            addJcMessage(question, 'user');
            input.value = '';
            answerJcQuestion(question);
        });
        document.querySelectorAll('.jc-quick').forEach((button) => {
            button.addEventListener('click', () => {
                const question = button.dataset.jcQuestion || button.textContent.trim();
                addJcMessage(question, 'user');
                answerJcQuestion(question);
            });
        });
        document.getElementById('btn-forgot-password').addEventListener('click', async () => {
            const contact = (document.getElementById('login-identifier').value || '').trim();
            if (!contact) {
                showPortalFeedback('Saisissez votre e-mail, téléphone ou matricule avant la demande.', 'error');
                return;
            }
            try {
                const result = await postApi('/api/v1/password-reset/request', { contact });
                if (!result.ok) {
                    showPortalFeedback(result.status === 404
                        ? 'Le service de récupération n’est pas déployé sur ce site. Vos identifiants n’ont pas été modifiés.'
                        : result.data.error || 'Demande impossible.', 'error');
                    return;
                }
                showPortalFeedback('Si le compte existe et que les services sont disponibles, les instructions seront envoyées.', 'success');
                if (result.data.resetToken) {
                    passwordResetToken = result.data.resetToken;
                    document.getElementById('password-reset-panel').classList.remove('hidden');
                }
            } catch (error) {
                showPortalFeedback(error.name === 'AbortError'
                    ? 'Le service de récupération ne répond pas. Réessayez plus tard.'
                    : 'Le service de récupération est inaccessible. Vos identifiants n’ont pas été modifiés.', 'error');
            }
        });
        document.getElementById('password-reset-panel').addEventListener('submit', async (event) => {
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
                const confirm = await postApi('/api/v1/password-reset/confirm', {
                    token: passwordResetToken,
                    password,
                    pin
                });
                if (confirm.ok) {
                    passwordResetToken = '';
                    document.getElementById('password-reset-panel').classList.add('hidden');
                    showPortalFeedback('Mot de passe réinitialisé. Vous pouvez vous connecter.', 'success');
                } else {
                    showPortalFeedback(confirm.status === 404
                        ? 'Le service de récupération n’est pas déployé sur ce site. Le mot de passe n’a pas été modifié.'
                        : confirm.data.error || 'Réinitialisation impossible.', 'error');
                }
            } catch (error) {
                showPortalFeedback(error.name === 'AbortError'
                    ? 'Le service de récupération ne répond pas. Réessayez plus tard.'
                    : 'Le service de récupération est inaccessible. Le mot de passe n’a pas été modifié.', 'error');
            }
        });
        document.getElementById('portal-tab-login').addEventListener('click', () => setPortalPane(0));
        document.getElementById('portal-tab-register').addEventListener('click', () => setPortalPane(1));

        document.getElementById('btn-toggle-theme').addEventListener('click', () => {
            applyTheme(root.theme === 'dark' ? 'light' : 'dark');
            saveRootState();
        });

        document.getElementById('btn-print-statement').addEventListener('click', printStatement);
        document.getElementById('btn-share-statement-whatsapp').addEventListener('click', shareStatementViaWhatsApp);

        document.getElementById('btn-generate-parent-link').addEventListener('click', async () => {
            const status = document.getElementById('parent-share-status');
            if (!getAuthToken()) {
                status.textContent = 'Connecte-toi avec un compte cloud pour créer un lien partageable.';
                showToast('Le partage Parent nécessite un compte cloud connecté.', 'warning');
                return;
            }
            try {
                const result = await postApi('/api/v1/parent-shares', {
                    snapshot: createParentSnapshot(getActiveAccount())
                }, true);
                if (!result.ok) throw new Error(result.data.error || 'Impossible de créer le lien de suivi.');
                const url = new URL('./parent.html', window.location.href);
                url.searchParams.set('token', result.data.token);
                const input = document.getElementById('parent-share-url');
                input.value = url.toString();
                input.classList.remove('hidden');
                status.textContent = `Lien copiable ci-dessus. Il expire dans ${result.data.expiresInDays} jours; sa génération invalide le précédent.`;
                try {
                    await navigator.clipboard.writeText(input.value);
                    status.textContent = `Lien copié. Il expire dans ${result.data.expiresInDays} jours; sa génération invalide le précédent.`;
                } catch (_) {
                    input.select();
                    status.textContent += ' Sélectionne le lien pour le copier.';
                }
            } catch (error) {
                status.textContent = error.message;
                showToast(error.message, 'error');
            }
        });

        document.getElementById('btn-revoke-parent-link').addEventListener('click', async () => {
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

        document.getElementById('pro-request-form').addEventListener('submit', async (event) => {
            event.preventDefault();
            const transactionReference = document.getElementById('pro-transaction-reference').value.trim();
            if (transactionReference.length < 4 || transactionReference.length > 120) {
                showToast('Le code de transaction doit contenir entre 4 et 120 caractères.', 'error');
                return;
            }
            if (!getAuthToken()) {
                showToast('Une connexion cloud est requise pour envoyer la demande Prime.', 'warning');
                return;
            }
            try {
                const result = await postApi('/api/v1/pro-requests', {
                    provider: 'M-Pesa',
                    transactionReference,
                    studentId: getActiveAccount().studentId
                }, true);
                if (!result.ok) throw new Error(result.data.error || 'Impossible d’envoyer la demande Prime.');
                const acc = getActiveAccount();
                acc.proRequestStatus = 'pending';
                saveRootState();
                render();
                document.getElementById('pro-transaction-reference').value = '';
                showToast('Demande envoyée. Le statut Prime sera activé après validation.');
            } catch (error) {
                showToast(error.message, 'error');
            }
        });

        document.getElementById('btn-refresh-pro').addEventListener('click', async () => {
            if (!getAuthToken()) {
                showToast('Une connexion cloud est requise pour vérifier le statut Prime.', 'warning');
                return;
            }
            try {
                const result = await getApi('/api/v1/account/status', true);
                if (!result.ok) throw new Error(result.data.error || 'Impossible de charger le statut Prime.');
                const acc = getActiveAccount();
                acc.isPro = Boolean(result.data.isPro);
                acc.proRequestStatus = result.data.requestStatus;
                verifiedPrimeAccountId = acc.isPro ? acc.studentId : null;
                saveRootState();
                render();
            } catch (error) {
                showToast(error.message, 'error');
            }
        });

        ['login-pin', 'reg-pin', 'unlock-pin-input', 'acc-pin'].forEach(id => {
            const input = document.getElementById(id);
            if (input) input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 4); });
        });

        document.getElementById('portal-btn-viewport').addEventListener('click', () => {
            setViewportMode(root.viewportMode === 'fullscreen' ? 'compact' : 'fullscreen');
            saveRootState();
        });

        document.getElementById('portal-login-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            hidePortalFeedback();
            const identifierRaw = (document.getElementById('login-identifier').value || '').trim();
            const identifier = identifierRaw.toLowerCase();
            const password = document.getElementById('login-password').value || '';
            const pin = (document.getElementById('login-pin').value || '').trim();

            if (!identifier || !password || !/^\d{4}$/.test(pin)) {
                showPortalFeedback('Saisissez votre identifiant, votre mot de passe et votre PIN à 4 chiffres.', 'error');
                return;
            }

            try {
                const apiResult = await postApi('/api/v1/login', {
                    contact: identifierRaw,
                    password,
                    pin
                });
                if (apiResult.status === 401) {
                    showPortalFeedback('Identifiant ou mot de passe incorrect.', 'error');
                    return;
                }
                if (apiResult.status === 503) throw new Error('API_DATABASE_UNAVAILABLE');
                if (!apiResult.ok) {
                    showPortalFeedback(apiResult.data.error || 'Connexion impossible.', 'error');
                    return;
                }

                const remoteUser = apiResult.data.user;
                let matched = Object.values(root.accounts || {}).find(a =>
                    normalizeContact(a.contact || '') === normalizeContact(remoteUser.contact)
                );
                if (!matched) {
                    const studentId = remoteUser.id;
                    matched = createAccountData({
                        studentId,
                        name: remoteUser.name,
                        contact: remoteUser.contact,
                        university: remoteUser.university,
                        matricule: remoteUser.matricule,
                        verificationStatus: 'en_attente',
                        isSynced: true,
                        isPro: Boolean(remoteUser.isPro)
                    });
                    root.accounts[studentId] = matched;
                }
                matched.isPro = Boolean(remoteUser.isPro);
                setAuthToken(apiResult.data.token);
                await hydrateAccountHashes(matched, pin || null, password);
                const statusResult = await getApi('/api/v1/account/status', true);
                if (statusResult.ok) {
                    matched.isPro = Boolean(statusResult.data.isPro);
                    matched.proRequestStatus = statusResult.data.requestStatus || null;
                    verifiedPrimeAccountId = matched.isPro ? matched.studentId : null;
                    saveRootState();
                }
                const jcStatusResult = await getApi('/api/v1/jc/status', true);
                if (jcStatusResult.ok) {
                    matched.isPro = Boolean(jcStatusResult.data.allowed);
                    verifiedPrimeAccountId = matched.isPro ? matched.studentId : null;
                    saveRootState();
                }
                const cloudResult = await getApi('/api/v1/sync', true);
                if (cloudResult.ok && cloudResult.data.snapshot) {
                    await restoreCloudAccount(
                        matched,
                        cloudResult.data.snapshot,
                        password,
                        pin,
                        cloudResult.data.updatedAt
                    );
                }
                enterOfficialWorkspace(matched, `Bienvenue ${matched.name}.`);
                return;
            } catch (_) {
                // Accès hors ligne uniquement pour un compte déjà créé sur cet appareil.
            }

            const accountsList = Object.values(root.accounts || {});
            let matched = null;
            if (identifier) {
                const candidates = Storage.findAccountsByIdentifier(root.accounts, identifierRaw);
                if (!candidates.length) {
                    showPortalFeedback('Serveur indisponible : aucun compte hors ligne trouvé sur cet appareil.', 'error');
                    return;
                }
                const authenticatedAccounts = [];
                for (const account of candidates) {
                    const passOk = await Storage.verifySecret(password, account.authSalt, account.passwordHash);
                    const pinOk = await Storage.verifySecret(pin, account.authSalt, account.pinHash);
                    if (passOk && pinOk) authenticatedAccounts.push(account);
                }
                if (!authenticatedAccounts.length) {
                    showPortalFeedback('Identifiant, mot de passe ou PIN incorrect.', 'error');
                    return;
                }
                if (authenticatedAccounts.length > 1) {
                    showPortalFeedback('Plusieurs comptes correspondent. Utilisez un e-mail, téléphone ou matricule unique.', 'error');
                    return;
                }
                matched = authenticatedAccounts[0];
            }
            enterOfficialWorkspace(matched, `Bienvenue ${matched.name}.`);
        });

        document.getElementById('portal-register-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            clearRegisterFieldErrors();
            hidePortalFeedback();

            const rawName = (document.getElementById('reg-name').value || '').trim();
            const rawContact = (document.getElementById('reg-contact').value || '').trim();
            const rawPassword = document.getElementById('reg-password').value || '';
            const rawPin = (document.getElementById('reg-pin').value || '').trim();
            const rawUniversity = (document.getElementById('reg-university').value || '').trim();
            const rawLevel = (document.getElementById('reg-level').value || '').trim() || 'Promotion en cours';
            const currency = document.getElementById('reg-currency').value === 'CDF' ? 'CDF' : 'USD';
            const rate = Math.max(100, Number(document.getElementById('reg-rate').value) || 2800);

            let hasError = false;
            if (rawName.length < 2) { setRegisterFieldError('err-reg-name', 'Nom ou pseudo requis.'); hasError = true; }
            if (!isValidContact(rawContact)) { setRegisterFieldError('err-reg-contact', 'E-mail ou téléphone valide requis.'); hasError = true; }
            if (!rawPassword || rawPassword.length < 8) { setRegisterFieldError('err-reg-password', '8 caractères minimum.'); hasError = true; }
            if (!/^\d{4}$/.test(rawPin)) { setRegisterFieldError('err-reg-pin', '4 chiffres requis.'); hasError = true; }
            if (rawUniversity.length < 2) { setRegisterFieldError('err-reg-university', 'Établissement requis.'); hasError = true; }
            if (hasError) { showPortalFeedback('Complétez les champs obligatoires (*).', 'error'); return; }

            const newUuid = Storage.generateUuid();
            const finalMatricule = 'ETU-2026-' + Math.floor(15000 + Math.random() * 84999);
            let remoteUser = null;
            try {
                const apiResult = await postApi('/api/v1/register', {
                    name: rawName,
                    contact: rawContact,
                    password: rawPassword,
                    pin: rawPin,
                    university: rawUniversity,
                    matricule: finalMatricule
                });
                if (apiResult.status === 409) {
                    showPortalFeedback(apiResult.data.error || 'Ce compte existe déjà.', 'error');
                    return;
                }
                if (apiResult.status === 404 || apiResult.status === 405) {
                    throw new Error('API_UNAVAILABLE');
                }
                if (apiResult.status === 503) throw new Error('API_DATABASE_UNAVAILABLE');
                if (!apiResult.ok) {
                    showPortalFeedback(apiResult.data.error || 'Création du compte impossible.', 'error');
                    return;
                }
                remoteUser = apiResult.data.user;
                setAuthToken(apiResult.data.token);
            } catch (_) {
                showPortalFeedback('Le serveur cloud est indisponible. Une copie locale sera créée sur cet appareil.', 'warning');
            }

            const authSalt = Storage.generateSalt();
            const newAccount = createAccountData({
                studentId: remoteUser?.id || newUuid,
                name: rawName,
                contact: rawContact,
                authSalt,
                passwordHash: await Storage.hashSecret(rawPassword || rawPin, authSalt),
                pinHash: await Storage.hashSecret(rawPin, authSalt),
                university: rawUniversity,
                level: rawLevel,
                matricule: remoteUser?.matricule || finalMatricule,
                verificationStatus: 'en_attente',
                isSynced: false,
                currency,
                rate
            });
            newAccount.isPro = Boolean(remoteUser?.isPro);
            if (newAccount.isPro) verifiedPrimeAccountId = newAccount.studentId;
            root.accounts[newAccount.studentId] = newAccount;
            enqueueSyncOperation(newAccount, 'student_registration', { studentId: newUuid, matricule: finalMatricule });
            saveRootState();
            setPortalPane(0);
            enterOfficialWorkspace(newAccount, `Compte créé pour ${rawName}.`);
        });

        document.getElementById('btn-validate-day').addEventListener('click', () => {
            validateCurrentDayChallenge(getActiveAccount());
            saveRootState();
            render();
        });

        document.getElementById('btn-header-logout').addEventListener('click', logoutToPortal);
        document.getElementById('btn-logout-portal').addEventListener('click', logoutToPortal);
        document.getElementById('btn-close-toast').addEventListener('click', () => document.getElementById('toast-banner').classList.add('hidden'));

        document.getElementById('btn-lock-pin').addEventListener('click', () => {
            root.isLocked = true;
            document.getElementById('unlock-pin-input').value = '';
            document.getElementById('unlock-pin-error').classList.add('hidden');
            saveRootState();
            render();
        });

        document.getElementById('unlock-pin-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const acc = getActiveAccount();
            if (await Storage.verifySecret(document.getElementById('unlock-pin-input').value.trim(), acc.authSalt, acc.pinHash)) {
                root.isLocked = false;
                saveRootState();
                render();
            } else {
                document.getElementById('unlock-pin-error').classList.remove('hidden');
            }
        });

        document.getElementById('btn-lock-switch-account').addEventListener('click', () => {
            root.isLocked = false;
            saveRootState();
            render();
            setBottomNavTab('compte');
        });
        document.getElementById('btn-lock-logout').addEventListener('click', logoutToPortal);
        document.getElementById('btn-viewport-mode').addEventListener('click', () => {
            setViewportMode(root.viewportMode === 'fullscreen' ? 'compact' : 'fullscreen');
            saveRootState();
        });

        document.querySelectorAll('.bottom-nav-btn').forEach(btn => btn.addEventListener('click', () => {
            if (btn.dataset.navTab === 'jc') {
                toggleJcAssistant(true);
                return;
            }
            setBottomNavTab(btn.dataset.navTab);
        }));
        document.getElementById('account-switcher').addEventListener('change', (e) => {
            root.activeAccountId = e.target.value;
            saveRootState();
            render();
        });
        document.getElementById('collection-form').addEventListener('submit', (e) => {
            e.preventDefault();
            const name = document.getElementById('collection-name').value.trim();
            const amount = Number(document.getElementById('collection-amount').value);
            const currency = document.getElementById('collection-currency').value;
            const payerLines = document.getElementById('collection-payers').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
            const payers = payerLines.map(line => {
                const [rawName, ...phoneParts] = line.split('|');
                const payerName = rawName.trim();
                const phone = phoneParts.join('|').trim();
                return { name: payerName, phone };
            });
            if (!name || !Number.isFinite(amount) || amount <= 0 || !payers.length ||
                payers.some(payer => !payer.name || !normalizeWhatsappPhone(payer.phone))) {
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
                payers: payers.map(payer => ({ ...payer, id: Storage.generateUuid(), paidAt: null }))
            });
            saveRootState();
            e.target.reset();
            document.getElementById('collection-currency').value = acc.settings.currency;
            render();
            showToast('Collecte créée.');
        });
        document.getElementById('collections-list').addEventListener('click', (e) => {
            const button = e.target.closest('button[data-action]');
            if (!button) return;
            const acc = getActiveAccount();
            const collection = (acc.collections || []).find(item => item.id === button.dataset.collectionId);
            const payer = collection && collection.payers.find(item => item.id === button.dataset.payerId);
            if (!collection || !payer) {
                showToast('Collecte ou payeur introuvable.', 'error');
                return;
            }
            if (button.dataset.action === 'confirm-collection-payment') {
                payer.paidAt = new Date().toISOString();
                saveRootState();
                render();
            }
            createCollectionReceipt(collection, payer);
        });
        document.getElementById('btn-verify-student').addEventListener('click', () => {
            const acc = getActiveAccount();
            acc.verificationStatus = 'verifie';
            enqueueSyncOperation(acc, 'student_verified', { matricule: acc.matricule });
            saveRootState();
            render();
        });
        document.getElementById('btn-renew-year').addEventListener('click', () => {
            const acc = getActiveAccount();
            acc.verificationStatus = 'a_renouveler';
            acc.simDay += 1;
            const nextId = 'per-' + Date.now();
            acc.periods.push({ id: nextId, label: `Nouvelle période (${acc.academicYear})`, type: 'cours' });
            acc.activePeriodId = nextId;
            saveRootState();
            render();
        });

        document.getElementById('btn-toggle-network').addEventListener('click', () => {
            root.isOnline = !root.isOnline;
            if (root.isOnline) {
                saveRootState();
                render();
                showToast('Mode en ligne activé.');
                if (getAuthToken()) setTimeout(() => { runIdempotentSync(); }, 300);
            } else {
                saveRootState();
                render();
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
                const summary = res.report.repairsCount > 0
                    ? `${res.report.repairsCount} anomalie(s) réparée(s) automatiquement.`
                    : `Système sain (${cacheActions.join(', ') || '0 anomalie détectée'}).`;
                showToast(summary);
            });
        }


        document.getElementById('account-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const mode = e.submitter ? e.submitter.value : 'update';
            const name = document.getElementById('acc-name').value.trim();
            const contact = document.getElementById('acc-contact').value.trim();
            const university = document.getElementById('acc-university').value.trim() || 'Université RDC';
            const matricule = document.getElementById('acc-matricule').value.trim() || ('ETU-2026-' + Math.floor(15000 + Math.random() * 9000));
            const academicYear = document.getElementById('acc-year').value.trim() || '2026-2027';
            const pinInput = document.getElementById('acc-pin').value.trim();
            if (!name) { showToast('Nom ou pseudo requis.', 'error'); return; }
            if (pinInput && !/^\d{4}$/.test(pinInput)) { showToast('PIN sur 4 chiffres requis.', 'error'); return; }
            if (mode === 'create') {
                if (!pinInput) { showToast('Choisis un PIN à 4 chiffres pour créer ce compte.', 'error'); return; }
                const newId = Storage.generateUuid();
                const chosenPin = pinInput;
                const salt = Storage.generateSalt();
                const newAcc = createAccountData({
                    studentId: newId, name, contact: contact || 'non-renseigne',
                    authSalt: salt, pinHash: await Storage.hashSecret(chosenPin, salt),
                    passwordHash: await Storage.hashSecret(chosenPin, salt),
                    university, matricule, academicYear, verificationStatus: 'en_attente'
                });
                root.accounts[newId] = newAcc;
                root.activeAccountId = newId;
                enqueueSyncOperation(newAcc, 'account_create', { studentId: newId });
            } else {
                const acc = getActiveAccount();
                acc.name = name;
                acc.contact = contact || acc.contact;
                acc.university = university;
                acc.matricule = matricule;
                acc.academicYear = academicYear;
                if (pinInput) await hydrateAccountHashes(acc, pinInput, null);
                enqueueSyncOperation(acc, 'account_update', { studentId: acc.studentId });
            }
            saveRootState();
            render();
            showToast('Compte enregistré.');
        });

        document.getElementById('btn-save-settings').addEventListener('click', () => {
            const acc = getActiveAccount();
            const oldCur = acc.settings.currency;
            const newCur = document.getElementById('setting-currency').value;
            const newRate = Math.max(100, Number(document.getElementById('setting-rate').value) || 2800);
            if (newCur !== oldCur) {
                for (const ch of CHANNELS) acc.channelBalances[ch] = convertAmount(acc.channelBalances[ch] || 0, oldCur, newCur, newRate);
                acc.matelas.balance = convertAmount(acc.matelas.balance || 0, oldCur, newCur, newRate);
                acc.matelas.target = convertAmount(acc.matelas.target || 0, oldCur, newCur, newRate);
                acc.settings.weeklyBudgetAnchor = convertAmount(acc.settings.weeklyBudgetAnchor || 45, oldCur, newCur, newRate);
            }
            acc.settings.currency = newCur;
            acc.settings.rate = newRate;
            acc.settings.rhythmThreshold = Math.min(1, Math.max(0.2, (Number(document.getElementById('setting-threshold').value) || 80) / 100));
            acc.settings.weekDaysRemaining = Math.min(14, Math.max(1, Number(document.getElementById('setting-week-days').value) || 6));
            saveRootState();
            render();
            showToast('Repères appliqués.');
        });

        document.getElementById('btn-sync-now').addEventListener('click', runIdempotentSync);
        document.getElementById('period-select').addEventListener('change', (e) => {
            getActiveAccount().activePeriodId = e.target.value;
            saveRootState();
            render();
        });
        document.getElementById('btn-new-period').addEventListener('click', () => document.getElementById('new-period-box').classList.toggle('hidden'));
        document.getElementById('btn-cancel-period').addEventListener('click', () => document.getElementById('new-period-box').classList.add('hidden'));
        document.getElementById('btn-create-period').addEventListener('click', () => {
            const acc = getActiveAccount();
            const label = document.getElementById('new-period-label').value.trim();
            if (!label) return;
            const pid = 'per-' + Date.now();
            acc.periods.push({ id: pid, label, type: document.getElementById('new-period-type').value });
            acc.activePeriodId = pid;
            document.getElementById('new-period-label').value = '';
            document.getElementById('new-period-box').classList.add('hidden');
            saveRootState();
            render();
        });

        document.getElementById('btn-load-demo').addEventListener('click', loadHomeWeekScenario);
        document.getElementById('btn-advance-day').addEventListener('click', () => {
            const acc = getActiveAccount();
            const ch = ensureChallengeState(acc);
            const rhythm = computeRhythm(acc);
            if (rhythm.status === 'depassement') ch.streakDays = 0;
            acc.simDay += 1;
            if (acc.settings.weekDaysRemaining > 1) acc.settings.weekDaysRemaining -= 1;
            triggerDueReminders(acc);
            saveRootState();
            render();
        });

        document.getElementById('btn-open-draw').addEventListener('click', () => {
            matelasActionMode = 'draw';
            document.getElementById('matelas-action-title').textContent = 'Puiser dans le matelas (vers canal courant)';
            document.getElementById('matelas-action-box').classList.remove('hidden');
        });
        document.getElementById('btn-open-topup').addEventListener('click', () => {
            matelasActionMode = 'topup';
            document.getElementById('matelas-action-title').textContent = 'Ajouter à la réserve unforeseen';
            document.getElementById('matelas-action-box').classList.remove('hidden');
        });
        document.getElementById('btn-close-matelas-box').addEventListener('click', () => {
            matelasActionMode = null;
            document.getElementById('matelas-action-box').classList.add('hidden');
        });

        document.getElementById('btn-confirm-matelas-action').addEventListener('click', () => {
            const acc = getActiveAccount();
            const ref = acc.settings.currency;
            const rate = acc.settings.rate;
            const amount = Number(document.getElementById('matelas-amount').value);
            const currency = document.getElementById('matelas-currency').value;
            const channel = document.getElementById('matelas-channel').value;
            const reason = document.getElementById('matelas-reason').value.trim() || (matelasActionMode === 'draw' ? 'Imprévu matelas' : 'Reconstitution réserve');
            if (!amount || amount <= 0) { showToast('Montant invalide.', 'error'); return; }
            const amtInRef = convertAmount(amount, currency, ref, rate);
            if (matelasActionMode === 'draw') {
                if (amtInRef > acc.matelas.balance + 1e-9) { showToast('Solde matelas insuffisant.', 'error'); return; }
                acc.matelas.balance = Math.max(0, acc.matelas.balance - amtInRef);
                acc.matelas.needsReconstitutionAlert = true;
                acc.channelBalances[channel] = (Number(acc.channelBalances[channel]) || 0) + amtInRef;
                acc.matelas.history.push({ id: Storage.generateUuid(), day: acc.simDay, kind: 'draw', amount, currency, channel, reason });
                acc.entries.push({ id: Storage.generateUuid(), day: acc.simDay, periodId: acc.activePeriodId, type: 'imprevu', amount, currency, rateApplied: rate, channel, category: 'matelas unforeseen', motif: reason, contextState: 'normal' });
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
            saveRootState();
            render();
            showToast('Mouvement de réserve enregistré.');
        });

        document.querySelectorAll('.entry-tab').forEach(btn => btn.addEventListener('click', () => setEntryTab(btn.dataset.entryType)));

        document.getElementById('quick-entry-form').addEventListener('submit', (e) => {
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
                acc.entries.push({ id: entryId, day: acc.simDay, periodId: acc.activePeriodId, type: 'a_venir', amount: estAmount || null, currency, rateApplied: rate, channel: null, category: 'à venir', motif: title, contextState: 'normal' });
                acc.reminders.push({ id: Storage.generateUuid(), sourceEntryId: entryId, title, estimatedAmount: estAmount, currency, dueDay: acc.simDay + daysOffset, etat: daysOffset === 0 ? 'declenche' : 'planifie' });
                document.getElementById('upcoming-title').value = '';
                document.getElementById('upcoming-amount').value = '';
            } else if (currentEntryTab === 'note') {
                const text = document.getElementById('note-text').value.trim();
                if (!text) { showToast('Texte requis.', 'error'); return; }
                acc.entries.push({ id: Storage.generateUuid(), day: acc.simDay, periodId: acc.activePeriodId, type: 'note', amount: null, currency: null, rateApplied: rate, channel: null, category: null, motif: text, contextState: document.getElementById('note-state').value });
                document.getElementById('note-text').value = '';
            } else {
                const amount = Number(document.getElementById('entry-amount').value);
                if (!amount || amount <= 0) { showToast('Montant invalide.', 'error'); return; }
                const currency = document.getElementById('entry-currency').value;
                const channel = document.getElementById('entry-channel').value;
                const category = document.getElementById('entry-category').value.trim() || (currentEntryTab === 'entree' ? 'entrée' : 'dépense');
                const motif = document.getElementById('entry-motif').value.trim() || category;
                const amtInRef = convertAmount(amount, currency, ref, rate);
                if (currentEntryTab === 'entree') {
                    acc.channelBalances[channel] = (Number(acc.channelBalances[channel]) || 0) + amtInRef;
                    if (amtInRef > acc.settings.weeklyBudgetAnchor) acc.settings.weeklyBudgetAnchor = amtInRef;
                } else {
                    acc.channelBalances[channel] = Math.max(0, (Number(acc.channelBalances[channel]) || 0) - amtInRef);
                }
                acc.entries.push({ id: Storage.generateUuid(), day: acc.simDay, periodId: acc.activePeriodId, type: currentEntryTab, amount, currency, rateApplied: rate, channel, category, motif, contextState: document.getElementById('movement-context').value });
                document.getElementById('entry-amount').value = '';
                document.getElementById('entry-motif').value = '';
            }
            saveRootState();
            render();
            showToast('Enregistré.');
        });

        document.getElementById('btn-trigger-due').addEventListener('click', () => {
            triggerDueReminders(getActiveAccount());
            saveRootState();
            render();
        });

        document.getElementById('reminders-list').addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-action]');
            if (!btn) return;
            const acc = getActiveAccount();
            const ref = acc.settings.currency;
            const rate = acc.settings.rate;
            const rem = acc.reminders.find(r => r.id === btn.dataset.id);
            if (!rem) return;
            if (btn.dataset.action === 'confirm-reminder') {
                const paidAmount = Number(document.querySelector(`input[data-confirm-amt="${rem.id}"]`)?.value);
                const channel = document.querySelector(`select[data-confirm-ch="${rem.id}"]`)?.value || 'M-Pesa';
                if (!paidAmount || paidAmount <= 0) return;
                acc.channelBalances[channel] = Math.max(0, (Number(acc.channelBalances[channel]) || 0) - convertAmount(paidAmount, rem.currency || ref, ref, rate));
                acc.entries.push({ id: Storage.generateUuid(), day: acc.simDay, periodId: acc.activePeriodId, type: 'depense', amount: paidAmount, currency: rem.currency || ref, rateApplied: rate, channel, category: 'échéance confirmée', motif: rem.title, contextState: 'normal' });
                rem.etat = 'confirme';
            } else if (btn.dataset.action === 'postpone-reminder') {
                rem.dueDay += 2;
                rem.etat = 'reporte';
            } else if (btn.dataset.action === 'cancel-reminder') {
                rem.etat = 'annule';
            }
            saveRootState();
            render();
        });

        document.getElementById('history-list').addEventListener('click', (e) => {
            const delBtn = e.target.closest('button[data-delete-entry]');
            if (delBtn) deleteEntryAndRecalculate(delBtn.dataset.deleteEntry);
        });

        document.getElementById('history-type-filter').addEventListener('change', () => renderHistory(getActiveAccount()));
        const searchInput = document.getElementById('history-search-input');
        if (searchInput) searchInput.addEventListener('input', () => renderHistory(getActiveAccount()));

        document.getElementById('btn-export-json').addEventListener('click', () => {
            const jsonStr = JSON.stringify(getActiveAccount(), null, 2);
            document.getElementById('export-box-title').textContent = 'Export JSON (Sauvegarde compte)';
            document.getElementById('export-textarea').value = jsonStr;
            document.getElementById('export-box').classList.remove('hidden');
            downloadTextFile(`homewise-backup-${getActiveAccount().matricule}.json`, jsonStr, 'application/json');
        });

        document.getElementById('btn-export-csv').addEventListener('click', () => {
            const lines = ['id;jour;type;categorie;montant;devise;canal;motif'];
            for (const item of getActiveAccount().entries) {
                lines.push([item.id, item.day, item.type, item.category ?? '', item.amount ?? '', item.currency ?? '', item.channel ?? '', item.motif ?? ''].join(';'));
            }
            const csvStr = lines.join('\n');
            document.getElementById('export-box-title').textContent = 'Export CSV (Tableur Excel)';
            document.getElementById('export-textarea').value = csvStr;
            document.getElementById('export-box').classList.remove('hidden');
            downloadTextFile(`homewise-carnet-${getActiveAccount().matricule}.csv`, csvStr, 'text/csv;charset=utf-8');
        });

        const importInput = document.getElementById('btn-import-json-file');
        if (importInput) {
            importInput.addEventListener('change', (e) => {
                const file = e.target.files && e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = () => {
                    try {
                        const imported = JSON.parse(String(reader.result || ''));
                        if (!imported || !imported.studentId || !imported.channelBalances) {
                            showToast('Fichier JSON invalide.', 'error');
                            return;
                        }
                        root.accounts[imported.studentId] = imported;
                        root.activeAccountId = imported.studentId;
                        saveRootState();
                        render();
                        showToast(`Sauvegarde restaurée pour ${imported.name}.`);
                    } catch (_) {
                        showToast('Impossible de lire le fichier JSON.', 'error');
                    }
                };
                reader.readAsText(file);
                e.target.value = '';
            });
        }

        document.getElementById('btn-copy-export').addEventListener('click', async () => {
            const ta = document.getElementById('export-textarea');
            if (!ta.value) return;
            if (navigator.clipboard) {
                try { await navigator.clipboard.writeText(ta.value); showToast('Copié dans le presse-papiers.'); return; } catch (_) {}
            }
            ta.focus();
            ta.select();
        });

        document.getElementById('btn-close-export').addEventListener('click', () => document.getElementById('export-box').classList.add('hidden'));
        document.getElementById('btn-reset-data').addEventListener('click', () => document.getElementById('reset-confirm-box').classList.remove('hidden'));
        document.getElementById('btn-cancel-reset').addEventListener('click', () => document.getElementById('reset-confirm-box').classList.add('hidden'));
        document.getElementById('btn-confirm-reset').addEventListener('click', async () => {
            root = createDefaultRootState();
            saveRootState();
            document.getElementById('reset-confirm-box').classList.add('hidden');
            render();
            showToast('Données réinitialisées.');
        });
    }

    bindEvents();
    const resetTokenFromUrl = new URL(window.location.href).searchParams.get('resetToken');
    if (resetTokenFromUrl) {
        passwordResetToken = resetTokenFromUrl;
        setPortalPane(0);
        document.getElementById('password-reset-panel').classList.remove('hidden');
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
    Storage.loadFromIdbOrLocal(createDefaultRootState, normalizeRootObject).then(async (loaded) => {
        root = SelfHeal ? SelfHeal.runFullSystemRepair(loaded, createDefaultRootState).repairedRoot : loaded;
        saveRootState();
        render();
    }).catch((error) => {
        console.error('[HomeWise] Fresh-start reset failed:', error);
        document.querySelectorAll('#portal-login-form input, #portal-login-form button, #portal-register-form input, #portal-register-form button')
            .forEach((control) => { control.disabled = true; });
        showPortalFeedback('La remise à zéro n’a pas pu se terminer. Fermez les autres onglets HomeWise puis rechargez.', 'error');
    });
})();
