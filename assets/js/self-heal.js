/* HomeWise — auto-diagnostic et réparation (assets/js/self-heal.js).
   Règle : aucune valeur financière n’est écrasée sans être conservée dans acc.repairBackup. */
(function (global) {
    'use strict';

    const CHANNELS = Object.freeze(['M-Pesa', 'Airtel Money', 'Espèces']);
    const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const MAX_BACKUP_ENTRIES = 200;
    const CRASH_COOLDOWN_MS = 3000;

    let lastReport = { checkedAt: null, repairsCount: 0, fixes: [], status: 'Sain' };
    let guardCallback = null;
    let guardInstalled = false;
    let errorHandlerRef = null;
    let rejectionHandlerRef = null;

    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    const isSafeKey = (key) => typeof key === 'string' && key.length > 0 && !DANGEROUS_KEYS.has(key);
    const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    const newId = (prefix) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const defaultPeriod = () => ({ id: 'per-s1-cours', label: 'Semestre 1 - Cours', type: 'cours' });

    // Accepte aussi la saisie française : "1 250,50" ou "1\u00a0250,50".
    function toNumber(value) {
        if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
        if (typeof value !== 'string') return NaN;
        const normalized = value.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.').trim();
        if (!normalized || !/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(normalized)) {
            return NaN;
        }
        const parsed = Number(normalized);
        return Number.isFinite(parsed) ? parsed : NaN;
    }

    function cloneSafeForBackup(value) {
        if (value === null || typeof value !== 'object') return value;
        try {
            if (typeof structuredClone === 'function') return structuredClone(value);
            return JSON.parse(JSON.stringify(value));
        } catch (_) {
            return String(value);
        }
    }

    function repairAccountIntegrity(acc) {
        const fixes = [];
        if (!isObject(acc)) return fixes;

        const backup = (field, value) => {
            if (value === undefined) return;
            if (!Array.isArray(acc.repairBackup)) acc.repairBackup = [];
            acc.repairBackup.push({
                field,
                value: cloneSafeForBackup(value),
                at: new Date().toISOString()
            });
            if (acc.repairBackup.length > MAX_BACKUP_ENTRIES) {
                acc.repairBackup.splice(0, acc.repairBackup.length - MAX_BACKUP_ENTRIES);
            }
        };

        const fixNumber = (target, key, isValid, fallback, label, options = {}) => {
            if (!isObject(target) || !isSafeKey(key)) return;
            const raw = hasOwn(target, key) ? target[key] : undefined;
            const value = toNumber(raw);
            if (Number.isFinite(value) && isValid(value)) {
                const normalized = options.integer ? Math.trunc(value) : value;
                if (raw !== normalized) target[key] = normalized;
                return;
            }
            backup(label, raw);
            target[key] = options.integer ? Math.trunc(fallback) : fallback;
            fixes.push(`${label} corrigé`);
        };

        const fixList = (target, key, label) => {
            if (!isObject(target) || !isSafeKey(key)) return;
            const current = hasOwn(target, key) ? target[key] : undefined;
            if (!Array.isArray(current)) {
                backup(label, current);
                target[key] = [];
                fixes.push(`${label} : liste réparée`);
                return;
            }
            const valid = current.filter(isObject);
            if (valid.length !== current.length) {
                backup(`${label} (éléments invalides)`, current.filter((item) => !isObject(item)));
                target[key] = valid;
                fixes.push(`${label} : éléments invalides retirés`);
            }
        };

        if (typeof acc.studentId !== 'string' || !acc.studentId.trim()) {
            if (acc.studentId !== undefined) backup('Identifiant étudiant', acc.studentId);
            acc.studentId = newId('stu-repaired');
            fixes.push('Identifiant étudiant régénéré');
        }
        if (typeof acc.accountId !== 'string' || !acc.accountId.trim()) {
            acc.accountId = acc.studentId;
        }
        if (typeof acc.name !== 'string' || !acc.name.trim()) {
            if (acc.name !== undefined) backup('Nom du profil', acc.name);
            acc.name = 'Étudiant HomeWise';
            fixes.push('Nom du profil restauré');
        }

        if (!isObject(acc.settings)) {
            backup('Paramètres', acc.settings);
            acc.settings = {
                currency: 'USD',
                rate: 2800,
                rhythmThreshold: 0.8,
                weekDaysRemaining: 6,
                weeklyBudgetAnchor: 45
            };
            fixes.push('Paramètres monétaires restaurés');
        }
        const settings = acc.settings;
        if (settings.currency !== 'USD' && settings.currency !== 'CDF') {
            backup('Devise', settings.currency);
            settings.currency = 'USD';
            fixes.push('Devise de référence corrigée (USD)');
        }
        fixNumber(settings, 'rate', (n) => n >= 100, 2800, 'Taux de change');
        fixNumber(settings, 'rhythmThreshold', (n) => n > 0 && n <= 1, 0.8, 'Seuil de rythme');
        fixNumber(settings, 'weekDaysRemaining', (n) => n >= 1 && n <= 31, 6, 'Jours restants', { integer: true });
        if (settings.weeklyBudgetAnchor !== undefined) {
            const anchor = settings.currency === 'USD' ? 45 : Math.round(45 * settings.rate);
            fixNumber(settings, 'weeklyBudgetAnchor', (n) => n >= 0, anchor, 'Budget hebdomadaire');
        }

        if (!isObject(acc.channelBalances)) {
            backup('Canaux', acc.channelBalances);
            acc.channelBalances = {};
        }
        for (const channel of CHANNELS) {
            if (!hasOwn(acc.channelBalances, channel) || acc.channelBalances[channel] === undefined) {
                acc.channelBalances[channel] = 0;
            }
            fixNumber(acc.channelBalances, channel, (n) => n >= 0, 0, `Solde ${channel}`);
        }

        const defaultTarget = settings.currency === 'USD' ? 20 : Math.round(20 * settings.rate);
        if (!isObject(acc.matelas)) {
            backup('Matelas', acc.matelas);
            acc.matelas = {
                id: newId('mat'),
                studentId: acc.studentId,
                protected: true,
                balance: 0,
                target: defaultTarget,
                needsReconstitutionAlert: false,
                history: []
            };
            fixes.push('Réserve Matelas restaurée');
        }
        fixNumber(acc.matelas, 'balance', (n) => n >= 0, 0, 'Solde Matelas');
        fixNumber(acc.matelas, 'target', (n) => n > 0, defaultTarget, 'Objectif Matelas');
        fixList(acc.matelas, 'history', 'Historique Matelas');

        fixList(acc, 'periods', 'Périodes');
        acc.periods = acc.periods.filter((p) => typeof p.id === 'string' && p.id.trim().length > 0);
        const periodsLost = acc.periods.length === 0;
        if (periodsLost) {
            acc.periods = [defaultPeriod()];
            fixes.push('Période académique par défaut recréée');
        }
        if (!acc.periods.some((p) => p.id === acc.activePeriodId)) {
            acc.activePeriodId = acc.periods[0].id;
            fixes.push('Période active rattachée');
        }

        fixList(acc, 'entries', 'Carnet');
        const seenIds = new Set();
        for (const entry of acc.entries) {
            if (typeof entry.id !== 'string' || !entry.id.trim() || seenIds.has(entry.id)) {
                entry.id = newId('ent');
                fixes.push('Identifiant d’écriture régénéré');
            }
            seenIds.add(entry.id);
            if (typeof entry.periodId !== 'string' || !entry.periodId.trim() || periodsLost) {
                entry.periodId = acc.activePeriodId;
            }
            if (entry.amount !== null && entry.amount !== undefined) {
                fixNumber(entry, 'amount', () => true, 0, `Montant ${entry.motif || entry.id}`);
            }
        }

        fixList(acc, 'reminders', 'Rappels');
        fixList(acc, 'syncQueue', 'File de synchronisation');
        const rawKeys = Array.isArray(acc.syncedKeys) ? acc.syncedKeys : [];
        const uniqueKeys = [...new Set(rawKeys.filter((k) => typeof k === 'string' && k.trim().length > 0))];
        if (uniqueKeys.length !== rawKeys.length) {
            backup('Clés de synchronisation', rawKeys);
            fixes.push('Clés de synchronisation nettoyées');
        }
        acc.syncedKeys = uniqueKeys;

        fixNumber(acc, 'simDay', (n) => n >= 1, 1, 'Jour de simulation', { integer: true });
        return fixes;
    }

    function runFullSystemRepair(rootState, defaultFactory) {
        const factory = typeof defaultFactory === 'function'
            ? defaultFactory
            : () => ({ accounts: {}, activeAccountId: null });
        const fixes = [];
        let root = rootState;

        if (!isObject(root)) {
            const previousRoot = root;
            root = factory();
            if (!isObject(root)) root = { accounts: {}, activeAccountId: null };
            if (previousRoot !== undefined && previousRoot !== null) {
                root.quarantine = Array.isArray(root.quarantine) ? root.quarantine : [];
                root.quarantine.push({ id: '__root__', value: cloneSafeForBackup(previousRoot), at: new Date().toISOString() });
            }
            fixes.push('État global corrompu remplacé par une structure saine');
        }
        if (!isObject(root.accounts)) {
            root.accounts = {};
            fixes.push('Table des comptes recréée');
        }

        // Les comptes illisibles sont mis de côté, jamais détruits.
        for (const id of Object.keys(root.accounts)) {
            if (!hasOwn(root.accounts, id)) continue;
            const accountValue = root.accounts[id];
            if (isSafeKey(id) && isObject(accountValue)) continue;
            if (!Array.isArray(root.quarantine)) root.quarantine = [];
            root.quarantine.push({ id, value: cloneSafeForBackup(accountValue), at: new Date().toISOString() });
            delete root.accounts[id];
            fixes.push('Compte illisible mis en quarantaine');
        }

        if (Object.keys(root.accounts).length === 0) {
            const fresh = factory();
            if (isObject(fresh) && isObject(fresh.accounts)) {
                for (const id of Object.keys(fresh.accounts)) {
                    if (isSafeKey(id) && isObject(fresh.accounts[id])) {
                        root.accounts[id] = fresh.accounts[id];
                    }
                }
                if (fresh.activeAccountId) root.activeAccountId = fresh.activeAccountId;
                if (Object.keys(root.accounts).length) fixes.push('Comptes par défaut restaurés');
            }
        }

        const ids = Object.keys(root.accounts);
        if (ids.length && !ids.includes(root.activeAccountId)) {
            root.activeAccountId = ids[0];
            fixes.push('Compte actif réassigné');
        }
        for (const id of ids) {
            fixes.push(...repairAccountIntegrity(root.accounts[id]));
        }

        lastReport = {
            checkedAt: new Date().toLocaleTimeString('fr-FR'),
            repairsCount: fixes.length,
            fixes,
            status: fixes.length ? `Réparé (${fixes.length})` : 'Optimal • 0 erreur'
        };
        return { repairedRoot: root, report: getLastHealthReport() };
    }

    async function repairServiceWorkerAndCaches(saveStateFn) {
        const actions = [];
        try {
            if (typeof saveStateFn === 'function') {
                await saveStateFn();
                actions.push('Données financières sauvegardées');
            }
        } catch (_) {
            return ['Sauvegarde impossible : réparation annulée'];
        }

        // Vider le cache hors ligne rendrait l’application inaccessible.
        if (global.navigator && global.navigator.onLine === false) {
            actions.push('Hors ligne : cache conservé');
            return actions;
        }

        try {
            if (global.caches && typeof global.caches.keys === 'function') {
                const keys = (await global.caches.keys()).filter(
                    (key) => typeof key === 'string' && key.startsWith('homewise-')
                );
                await Promise.all(keys.map((key) => global.caches.delete(key)));
                if (keys.length) actions.push(`${keys.length} cache(s) nettoyé(s)`);
            }
            const sw = global.navigator && global.navigator.serviceWorker;
            if (sw && typeof sw.getRegistrations === 'function') {
                const registrations = await sw.getRegistrations();
                await Promise.all(registrations.map((r) => r.update()));
                if (registrations.length) actions.push('Service Worker actualisé');
            }
        } catch (_) {
            actions.push('Nettoyage du cache incomplet');
        }
        return actions;
    }

    function installGlobalCrashGuard(onAutoRecoverCallback) {
        if (typeof global.addEventListener !== 'function') return;
        guardCallback = onAutoRecoverCallback;
        if (guardInstalled) return;
        guardInstalled = true;

        let lastSignature = '';
        let lastAt = 0;
        let running = false;

        const triggerRecovery = (signature, logLabel, payload) => {
            if (/ResizeObserver loop|^Script error\.?$/i.test(signature)) return;
            console.warn(`[HomeWise] ${logLabel} :`, payload);
            const now = Date.now();
            if (running || typeof guardCallback !== 'function') return;
            if (signature === lastSignature && now - lastAt < CRASH_COOLDOWN_MS) return;
            lastSignature = signature;
            lastAt = now;
            running = true;
            try {
                guardCallback(signature);
            } catch (error) {
                console.error('[HomeWise] Échec de la récupération :', error);
            } finally {
                running = false;
            }
        };

        errorHandlerRef = (event) => {
            const message = (event && event.message) || 'Erreur inattendue';
            triggerRecovery(`err:${message}`, 'Exception interceptée', message);
        };
        rejectionHandlerRef = (event) => {
            const reason = event && event.reason;
            const message = reason && reason.message ? reason.message : String(reason || 'Promesse rejetée');
            triggerRecovery(`rej:${message}`, 'Promesse rejetée', reason);
        };

        global.addEventListener('error', errorHandlerRef);
        global.addEventListener('unhandledrejection', rejectionHandlerRef);
    }

    function uninstallGlobalCrashGuard() {
        if (typeof global.removeEventListener !== 'function') return;
        if (errorHandlerRef) global.removeEventListener('error', errorHandlerRef);
        if (rejectionHandlerRef) global.removeEventListener('unhandledrejection', rejectionHandlerRef);
        errorHandlerRef = null;
        rejectionHandlerRef = null;
        guardCallback = null;
        guardInstalled = false;
    }

    function getLastHealthReport() {
        return { ...lastReport, fixes: lastReport.fixes.slice() };
    }

    const api = Object.freeze({
        repairAccountIntegrity,
        runFullSystemRepair,
        repairServiceWorkerAndCaches,
        installGlobalCrashGuard,
        uninstallGlobalCrashGuard,
        getLastHealthReport
    });

    global.HomeWiseSelfHeal = api;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);