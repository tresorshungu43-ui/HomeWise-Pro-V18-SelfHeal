/* ==========================================================================
   HOMEWISE — CONTRÔLEUR PRINCIPAL (assets/js/app.js)
   Intègre la file de publicités accumulées hors-écran + Mise à Jour Obligatoire
   ========================================================================== */

(function () {
    'use strict';

    const Storage = window.HomeWiseStorage;
    const Charts = window.HomeWiseCharts;
    const AdsUpdate = window.HomeWiseAdsUpdate;
    const SelfHeal = window.HomeWiseSelfHeal;

    const CHANNELS = ['M-Pesa', 'Airtel Money', 'Espèces'];

    let deferredInstallPrompt = null;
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
        const rawPin = String(opts.pin || '1234').slice(0, 4);
        const rawPass = opts.password || rawPin;
        const nowIso = opts.updatedAt || new Date().toISOString();

        return {
            studentId,
            accountId: studentId,
            name: opts.name,
            contact: opts.contact,
            authSalt,
            passwordHash: opts.passwordHash || Storage.fallbackHashHex(`${authSalt}:${rawPass}`),
            pinHash: opts.pinHash || Storage.fallbackHashHex(`${authSalt}:${rawPin}`),
            pinHint: opts.pinHint || rawPin,
            university: opts.university || 'Université de Kinshasa (UNIKIN)',
            level: opts.level || 'L2 Sciences',
            matricule: opts.matricule || ('ETU-2026-' + Math.floor(15000 + Math.random() * 84999)),
            academicYear: opts.academicYear || '2026-2027',
            verificationStatus: opts.verificationStatus || 'verifie',
            isSynced: Boolean(opts.isSynced),
            updatedAt: nowIso,
            lastSyncAt: opts.lastSyncAt || null,
            cloudSyncConsentAt: opts.cloudSyncConsentAt || null,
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
            syncQueue: [],
            syncedKeys: []
        };
    }

    async function hydrateAccountHashes(acc, rawPin, rawPassword) {
        if (!acc.authSalt) acc.authSalt = Storage.generateSalt();
        if (rawPin) {
            acc.pinHash = await Storage.hashSecret(rawPin, acc.authSalt);
            acc.pinHint = String(rawPin).slice(0, 4);
        }
        if (rawPassword) {
            acc.passwordHash = await Storage.hashSecret(rawPassword, acc.authSalt);
        }
    }

    function createDefaultRootState() {
        const acc1 = createAccountData({
            studentId: 'stu-15001',
            name: 'Grâce K.',
            contact: '+243 81 420 1190',
            password: 'homewise2026',
            pin: '1234',
            university: 'UNIKIN — Faculté des Sciences',
            level: 'L2 Informatique',
            matricule: 'UNIK-2026-15001',
            academicYear: '2026-2027',
            verificationStatus: 'verifie',
            isSynced: true,
            lastSyncAt: 'Jour 1 • 08:00',
            mpesaBalance: 20,
            matelasBalance: 15,
            matelasTarget: 20
        });

        const acc2 = createAccountData({
            studentId: 'stu-15002',
            name: 'Patrick M.',
            contact: 'patrick.m@etudiant-rdc.cd',
            password: 'homewise2026',
            pin: '5678',
            university: 'ISC Kinshasa',
            level: 'Bac 3 Finance',
            matricule: 'ISC-2026-15002',
            academicYear: '2026-2027',
            verificationStatus: 'en_attente',
            isSynced: false,
            currency: 'CDF',
            rate: 2800,
            mpesaBalance: 42000,
            cashBalance: 15000,
            matelasBalance: 28000,
            matelasTarget: 56000
        });

        const state = {
            isOnline: false,
            isAuthenticated: false,
            isLocked: false,
            viewportMode: 'compact',
            theme: 'light',
            activeAccountId: acc1.studentId,
            accounts: {
                [acc1.studentId]: acc1,
                [acc2.studentId]: acc2
            }
        };
        AdsUpdate.ensureAdQueueState(state);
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
            adSystem: parsed.adSystem || null
        };
        AdsUpdate.ensureAdQueueState(normalized);
        return normalized;
    }

    let root = Storage.loadFromLocalSync(createDefaultRootState, normalizeRootObject);
    if (SelfHeal) {
        root = SelfHeal.runFullSystemRepair(root, createDefaultRootState).repairedRoot;
    }
    let currentEntryTab = 'entree';
    let currentNavTab = 'accueil';
    let currentPortalPane = 0;
    let matelasActionMode = null;
    let appStateReady = false;

    function saveRootState() {
        return Storage.saveToLocalAndIdb(root);
    }

    async function initDefaultHashesIfNeeded() {
        const defaults = {
            'stu-15001': { pin: '1234', pass: 'homewise2026' },
            'stu-15002': { pin: '5678', pass: 'homewise2026' }
        };
        let updated = false;
        for (const [id, creds] of Object.entries(defaults)) {
            const acc = root.accounts[id];
            if (acc && (!acc.pinHash || !acc.passwordHash)) {
                await hydrateAccountHashes(acc, creds.pin, creds.pass);
                updated = true;
            }
        }
        if (updated) saveRootState();
    }

    function applyTheme(themeName) {
        const mode = themeName === 'dark' ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', mode);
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

    async function runIdempotentSync() {
        const acc = getActiveAccount();
        if (!root.isOnline) {
            showToast('Mode hors ligne actif : active « En ligne » pour synchroniser.', 'warning');
            return;
        }
        if (!acc.cloudSyncConsentAt) {
            showToast('Autorisez d’abord la synchronisation cloud dans votre profil.', 'warning');
            return;
        }
        const CloudAuth = window.HomeWiseCloudAuth;
        if (!CloudAuth) {
            showToast('Le module de connexion cloud est indisponible.', 'error');
            return;
        }
        try {
            const config = await CloudAuth.getConfig();
            let idToken = await CloudAuth.getIdToken('student');
            if (!idToken) {
                await CloudAuth.startLogin('student', { resumeSync: true });
                return;
            }

            const nowIso = new Date().toISOString();
            const snapshot = JSON.parse(JSON.stringify(acc));
            for (const field of ['authSalt', 'passwordHash', 'pinHash', 'pinHint']) delete snapshot[field];
            snapshot.syncQueue = [];
            snapshot.isSynced = true;
            snapshot.updatedAt = nowIso;
            snapshot.lastSyncAt = nowIso;
            const response = await fetch(`${config.apiBaseUrl}/student/sync`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${idToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ account: snapshot, consentAccepted: true }),
                cache: 'no-store',
                credentials: 'omit'
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result.error || 'La synchronisation sécurisée a échoué.');

            for (const item of acc.syncQueue) {
                if (!acc.syncedKeys.includes(item.syncKey)) acc.syncedKeys.push(item.syncKey);
            }
            const processedCount = acc.syncQueue.length;
            acc.syncQueue = [];
            acc.isSynced = true;
            acc.updatedAt = nowIso;
            acc.lastSyncAt = nowIso;
            AdsUpdate.accumulateSilentAdWhenOnline(root, 'sync_batch');
            saveRootState();
            render();
            showToast(processedCount > 0
                ? `Synchronisé en toute sécurité : ${processedCount} opération(s).`
                : 'Compte synchronisé en toute sécurité.');
        } catch (error) {
            showToast(`Synchronisation impossible : ${error.message}`, 'error');
        }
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
        setPasswordResetVisible(false);
        clearRegisterFieldErrors();
        hidePortalFeedback();
    }

    function setPasswordResetVisible(visible) {
        const loginForm = document.getElementById('portal-login-form');
        const resetForm = document.getElementById('portal-password-reset-form');
        const resetButton = document.getElementById('btn-show-password-reset');
        const demoSection = document.getElementById('portal-demo-section');
        if (!loginForm || !resetForm || !resetButton || !demoSection) return;
        loginForm.classList.toggle('hidden', visible);
        resetForm.classList.toggle('hidden', !visible);
        resetButton.classList.toggle('hidden', visible);
        demoSection.classList.toggle('hidden', visible);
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
        saveRootState();
        document.getElementById('auth-portal').classList.add('hidden');
        document.getElementById('official-workspace').classList.remove('hidden');
        document.getElementById('official-bottom-nav').classList.remove('hidden');
        setBottomNavTab('accueil');
        render();
        if (welcomeMessage) showToast(welcomeMessage);
    }

    function logoutToPortal() {
        root.isAuthenticated = false;
        root.isLocked = false;
        saveRootState();
        document.getElementById('toast-banner').classList.add('hidden');
        document.getElementById('official-workspace').classList.add('hidden');
        document.getElementById('official-bottom-nav').classList.add('hidden');
        document.getElementById('auth-portal').classList.remove('hidden');
        renderPortalQuickAccounts();
        setPortalPane(0);
    }

    function renderPortalQuickAccounts() {
        const box = document.getElementById('portal-quick-accounts');
        if (!box) return;
        box.innerHTML = '';
        for (const a of Object.values(root.accounts)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'demo-account-btn touch-min';
            btn.innerHTML = `
                <span style="min-width:0;">
                    <strong style="font-size:12.5px; font-weight:700; display:block;">${escapeHtml(a.name)} • ${escapeHtml(a.matricule)}</strong>
                    <span style="font-size:11px; color:var(--text-muted); display:block;">${escapeHtml(a.university)}</span>
                </span>
                <span class="pin-chip tabular-nums">PIN ${escapeHtml(a.pinHint || '••••')}</span>
            `;
            btn.addEventListener('click', () => enterOfficialWorkspace(a, `Connecté à ${a.name}.`));
            box.appendChild(btn);
        }
    }

    function renderMandatoryUpdateModal() {
        const sys = AdsUpdate.ensureAdQueueState(root);
        const modal = document.getElementById('mandatory-update-modal');
        if (!modal) return;

        // Afficher les statistiques du moteur de publicités accumulées dans l'onglet Compte
        const verEl = document.getElementById('app-installed-version-label');
        const queueEl = document.getElementById('ads-queued-count-label');
        const delivEl = document.getElementById('ads-delivered-total-label');
        if (verEl) verEl.textContent = `v${sys.installedVersion}`;
        if (queueEl) queueEl.textContent = `${sys.queuedAds.length} / ${AdsUpdate.MAX_ADS_CAP} en réserve`;
        if (delivEl) delivEl.textContent = `${sys.totalAdsDelivered} diffusée(s) lors des mises à jour`;

        if (!sys.updateMandatory) {
            modal.classList.add('hidden');
            return;
        }

        modal.classList.remove('hidden');
        const verTargetEl = document.getElementById('update-target-version');
        const notesEl = document.getElementById('update-release-notes');
        const countBadgeEl = document.getElementById('update-queued-ads-badge');

        if (verTargetEl) verTargetEl.textContent = `Mise à jour obligatoire v${sys.requiredVersion}`;
        if (notesEl) notesEl.textContent = sys.releaseNotes;
        if (countBadgeEl) {
            countBadgeEl.textContent = `${sys.queuedAds.length} annonce(s) accumulée(s) prête(s)`;
        }
    }

    function render() {
        const acc = getActiveAccount();
        const ref = acc.settings.currency;
        const rate = Math.max(100, Number(acc.settings.rate) || 2800);
        const otherCurrency = ref === 'USD' ? 'CDF' : 'USD';

        applyTheme(root.theme || 'light');

        if (!root.isAuthenticated) {
            document.getElementById('auth-portal').classList.remove('hidden');
            document.getElementById('official-workspace').classList.add('hidden');
            document.getElementById('official-bottom-nav').classList.add('hidden');
            renderPortalQuickAccounts();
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
        document.getElementById('acc-name').value = acc.name;
        document.getElementById('acc-contact').value = acc.contact;
        document.getElementById('acc-university').value = acc.university;
        document.getElementById('acc-matricule').value = acc.matricule;
        document.getElementById('acc-year').value = acc.academicYear;
        document.getElementById('acc-pin').value = '';
        const cloudConsent = document.getElementById('cloud-sync-consent');
        if (cloudConsent) cloudConsent.checked = Boolean(acc.cloudSyncConsentAt);

        document.getElementById('setting-currency').value = ref;
        document.getElementById('setting-rate').value = rate;
        document.getElementById('setting-threshold').value = Math.round((Number(acc.settings.rhythmThreshold) || 0.8) * 100);
        document.getElementById('setting-week-days').value = Number(acc.settings.weekDaysRemaining) || 6;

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

        renderMandatoryUpdateModal();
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
        document.getElementById('portal-tab-login').addEventListener('click', () => setPortalPane(0));
        document.getElementById('portal-tab-register').addEventListener('click', () => setPortalPane(1));

        document.getElementById('btn-toggle-theme').addEventListener('click', () => {
            applyTheme(root.theme === 'dark' ? 'light' : 'dark');
            saveRootState();
        });

        document.getElementById('btn-print-statement').addEventListener('click', () => window.print());

        ['login-pin', 'reg-pin', 'reset-pin', 'unlock-pin-input', 'acc-pin'].forEach(id => {
            const input = document.getElementById(id);
            if (input) input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 4); });
        });

        document.getElementById('btn-show-password-reset').addEventListener('click', () => {
            document.getElementById('reset-identifier').value = document.getElementById('login-identifier').value.trim();
            document.getElementById('reset-pin').value = '';
            document.getElementById('reset-new-password').value = '';
            document.getElementById('reset-confirm-password').value = '';
            hidePortalFeedback();
            setPasswordResetVisible(true);
        });
        document.getElementById('btn-cancel-password-reset').addEventListener('click', () => {
            setPasswordResetVisible(false);
            hidePortalFeedback();
        });
        document.getElementById('portal-password-reset-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            hidePortalFeedback();
            if (!appStateReady) {
                showPortalFeedback('Les données du compte chargent encore. Réessayez dans un instant.', 'error');
                return;
            }

            const identifierRaw = document.getElementById('reset-identifier').value.trim();
            const pin = document.getElementById('reset-pin').value.trim();
            const newPassword = document.getElementById('reset-new-password').value;
            const confirmPassword = document.getElementById('reset-confirm-password').value;
            if (!identifierRaw || !/^\d{4}$/.test(pin) || newPassword.length < 4 || newPassword !== confirmPassword) {
                const message = !identifierRaw
                    ? 'Saisissez l’identifiant de votre compte.'
                    : !/^\d{4}$/.test(pin)
                        ? 'Saisissez le code PIN de 4 chiffres de votre compte.'
                        : newPassword.length < 4
                            ? 'Le nouveau mot de passe doit contenir au moins 4 caractères.'
                            : 'Les deux mots de passe ne correspondent pas.';
                showPortalFeedback(message, 'error');
                return;
            }

            const matchingAccounts = await Storage.findAccountsBySecret(
                root.accounts,
                identifierRaw,
                pin,
                'pinHash'
            );
            if (!matchingAccounts.length) {
                showPortalFeedback('Identifiant ou code PIN incorrect.', 'error');
                return;
            }
            if (matchingAccounts.length > 1) {
                showPortalFeedback('Plusieurs comptes correspondent. Utilisez un e-mail, téléphone ou matricule propre à votre compte.', 'error');
                return;
            }
            const account = matchingAccounts[0];

            account.passwordHash = await Storage.hashSecret(newPassword, account.authSalt);
            saveRootState();
            document.getElementById('login-identifier').value = identifierRaw;
            document.getElementById('login-password').value = '';
            document.getElementById('login-pin').value = '';
            setPasswordResetVisible(false);
            showPortalFeedback('Mot de passe réinitialisé. Connectez-vous avec votre nouveau mot de passe.');
        });

        document.getElementById('portal-btn-viewport').addEventListener('click', () => {
            setViewportMode(root.viewportMode === 'fullscreen' ? 'compact' : 'fullscreen');
            saveRootState();
        });

        document.getElementById('portal-login-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            hidePortalFeedback();
            if (!appStateReady) {
                showPortalFeedback('Les données du compte chargent encore. Réessayez dans un instant.', 'error');
                return;
            }
            const identifierRaw = (document.getElementById('login-identifier').value || '').trim();
            const identifier = identifierRaw.toLowerCase();
            const password = document.getElementById('login-password').value || '';
            const pin = (document.getElementById('login-pin').value || '').trim();

            if (!identifier && !pin) {
                showPortalFeedback('Saisissez votre identifiant ou votre code PIN à 4 chiffres.', 'error');
                return;
            }
            const accountsList = Object.values(root.accounts || {});
            let matched = null;
            if (identifier) {
                const candidates = Storage.findAccountsByIdentifier(root.accounts, identifierRaw);
                if (!candidates.length) {
                    showPortalFeedback('Aucun compte trouvé pour cet identifiant.', 'error');
                    return;
                }
                const pinMatches = pin
                    ? await Storage.findAccountsBySecret(root.accounts, identifierRaw, pin, 'pinHash')
                    : [];
                const passwordMatches = password
                    ? await Storage.findAccountsBySecret(root.accounts, identifierRaw, password, 'passwordHash')
                    : [];
                const authenticatedAccounts = [...new Set([...pinMatches, ...passwordMatches])];
                if (!authenticatedAccounts.length) {
                    showPortalFeedback('Mot de passe ou code PIN incorrect.', 'error');
                    return;
                }
                if (authenticatedAccounts.length > 1) {
                    showPortalFeedback('Plusieurs comptes correspondent. Utilisez un e-mail, téléphone ou matricule propre à votre compte.', 'error');
                    return;
                }
                matched = authenticatedAccounts[0];
            } else if (pin) {
                for (const a of accountsList) {
                    if (await Storage.verifySecret(pin, a.authSalt, a.pinHash)) {
                        matched = a;
                        break;
                    }
                }
                if (!matched) {
                    showPortalFeedback('Code PIN inconnu.', 'error');
                    return;
                }
            }
            enterOfficialWorkspace(matched, `Bienvenue ${matched.name}.`);
        });

        document.getElementById('portal-register-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            clearRegisterFieldErrors();
            hidePortalFeedback();
            if (!appStateReady) {
                showPortalFeedback('Les données du compte chargent encore. Réessayez dans un instant.', 'error');
                return;
            }

            const rawName = (document.getElementById('reg-name').value || '').trim();
            const rawContact = (document.getElementById('reg-contact').value || '').trim();
            const rawPassword = (document.getElementById('reg-password').value || '').trim();
            const rawPin = (document.getElementById('reg-pin').value || '').trim();
            const rawUniversity = (document.getElementById('reg-university').value || '').trim();
            const rawLevel = (document.getElementById('reg-level').value || '').trim() || 'Promotion en cours';
            const currency = document.getElementById('reg-currency').value === 'CDF' ? 'CDF' : 'USD';
            const rate = Math.max(100, Number(document.getElementById('reg-rate').value) || 2800);

            let hasError = false;
            if (rawName.length < 2) { setRegisterFieldError('err-reg-name', 'Nom ou pseudo requis.'); hasError = true; }
            if (!isValidContact(rawContact)) { setRegisterFieldError('err-reg-contact', 'E-mail ou téléphone valide requis.'); hasError = true; }
            if (rawPassword && rawPassword.length < 4) { setRegisterFieldError('err-reg-password', '4 caractères minimum.'); hasError = true; }
            if (!/^\d{4}$/.test(rawPin)) { setRegisterFieldError('err-reg-pin', '4 chiffres requis.'); hasError = true; }
            if (rawUniversity.length < 2) { setRegisterFieldError('err-reg-university', 'Établissement requis.'); hasError = true; }
            if (hasError) { showPortalFeedback('Complétez les champs obligatoires (*).', 'error'); return; }

            const newUuid = Storage.generateUuid();
            const finalMatricule = 'ETU-2026-' + Math.floor(15000 + Math.random() * 84999);
            const authSalt = Storage.generateSalt();
            const newAccount = createAccountData({
                studentId: newUuid,
                name: rawName,
                contact: rawContact,
                authSalt,
                passwordHash: await Storage.hashSecret(rawPassword || rawPin, authSalt),
                pinHash: await Storage.hashSecret(rawPin, authSalt),
                pinHint: rawPin,
                university: rawUniversity,
                level: rawLevel,
                matricule: finalMatricule,
                verificationStatus: 'en_attente',
                isSynced: false,
                currency,
                rate
            });
            root.accounts[newUuid] = newAccount;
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

        document.querySelectorAll('.bottom-nav-btn').forEach(btn => btn.addEventListener('click', () => setBottomNavTab(btn.dataset.navTab)));
        document.getElementById('account-switcher').addEventListener('change', (e) => {
            root.activeAccountId = e.target.value;
            saveRootState();
            render();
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

        // Contrôles du système de publicités accumulées & mise à jour obligatoire
        document.getElementById('btn-toggle-network').addEventListener('click', () => {
            root.isOnline = !root.isOnline;
            if (root.isOnline) {
                const res = AdsUpdate.accumulateSilentAdWhenOnline(root, 'online_toggle');
                saveRootState();
                render();
                showToast(`En ligne : aucune pub affichée maintenant (1 annonce mise en réserve pour la prochaine mise à jour : ${res.count}/${AdsUpdate.MAX_ADS_CAP}).`);
            } else {
                saveRootState();
                render();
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

        document.getElementById('btn-simulate-mandatory-update').addEventListener('click', () => {
            AdsUpdate.triggerMandatoryUpdateCheck(root);
            saveRootState();
            render();
        });

        document.getElementById('btn-start-mandatory-update').addEventListener('click', () => {
            AdsUpdate.startMandatoryUpdateSequence(root, saveRootState, () => {
                render();
                showToast('Application à jour ! Profite de ton espace sans publicité.');
            });
        });

        document.getElementById('btn-next-queued-ad').addEventListener('click', () => {
            AdsUpdate.advanceToNextQueuedAd();
        });

        document.getElementById('btn-finish-update-modal').addEventListener('click', () => {
            AdsUpdate.closeCompletedUpdateModal();
        });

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
                const newId = Storage.generateUuid();
                const chosenPin = pinInput || '1234';
                const salt = Storage.generateSalt();
                const newAcc = createAccountData({
                    studentId: newId, name, contact: contact || 'non-renseigne',
                    authSalt: salt, pinHash: await Storage.hashSecret(chosenPin, salt),
                    passwordHash: await Storage.hashSecret(chosenPin, salt), pinHint: chosenPin,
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

        document.getElementById('cloud-sync-consent').addEventListener('change', (e) => {
            const acc = getActiveAccount();
            acc.cloudSyncConsentAt = e.target.checked ? new Date().toISOString() : null;
            saveRootState();
            showToast(e.target.checked
                ? 'Consentement enregistré. Les données seront envoyées uniquement lorsque vous lancerez la synchronisation.'
                : 'La synchronisation cloud est désactivée pour ce compte.');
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
            if (root.isOnline) AdsUpdate.accumulateSilentAdWhenOnline(root, 'quick_entry');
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
            await initDefaultHashesIfNeeded();
            saveRootState();
            document.getElementById('reset-confirm-box').classList.add('hidden');
            render();
            showToast('Données réinitialisées.');
        });
    }

    bindEvents();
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
        await initDefaultHashesIfNeeded();
        saveRootState();
        appStateReady = true;
        render();
        const cloudCallback = new URLSearchParams(window.location.search);
        if (window.HomeWiseCloudAuth && (cloudCallback.has('code') || cloudCallback.has('error'))) {
            try {
                await window.HomeWiseCloudAuth.initialize('student');
                if (window.HomeWiseCloudAuth.consumePendingSync()) await runIdempotentSync();
            } catch (error) {
                showToast(`Connexion cloud impossible : ${error.message}`, 'error');
            }
        }
    }).catch((error) => {
        console.error('HomeWise account data could not be initialized.', error);
        showPortalFeedback('Impossible de charger les données du compte. Rechargez la page et réessayez.', 'error');
    });
})();
