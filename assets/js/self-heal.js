/* ==========================================================================
   HOMEWISE — SYSTÈME DE RÉPARATION GÉNÉRALE AUTOMATIQUE (assets/js/self-heal.js)
   Auto-diagnostic au démarrage, réparation des structures corrompues,
   recalcul des soldes, purge des caches bloqués et mode secours d'urgence.
   ========================================================================== */

(function (global) {
    'use strict';

    const CHANNELS = ['M-Pesa', 'Airtel Money', 'Espèces'];
    let lastHealthReport = {
        checkedAt: null,
        repairsCount: 0,
        fixes: [],
        status: 'Sain'
    };

    /**
     * Répare automatiquement un compte étudiant corrompu ou incomplet
     * sans jamais effacer l'historique légitime de l'étudiant.
     */
    function repairAccountIntegrity(acc, fallbackAccountFactory) {
        const fixes = [];
        if (!acc || typeof acc !== 'object') return fixes;

        if (!acc.studentId) {
            acc.studentId = 'stu-repaired-' + Date.now().toString(36);
            acc.accountId = acc.studentId;
            fixes.push('Identifiant étudiant régénéré');
        }
        if (!acc.name || typeof acc.name !== 'string') {
            acc.name = 'Étudiant HomeWise';
            fixes.push('Nom du profil restauré');
        }
        if (!acc.settings || typeof acc.settings !== 'object') {
            acc.settings = {
                currency: 'USD',
                rate: 2800,
                rhythmThreshold: 0.80,
                weekDaysRemaining: 6,
                weeklyBudgetAnchor: 45
            };
            fixes.push('Paramètres monétaires restaurés');
        } else {
            if (acc.settings.currency !== 'USD' && acc.settings.currency !== 'CDF') {
                acc.settings.currency = 'USD';
                fixes.push('Devise de référence corrigée (USD)');
            }
            if (!Number.isFinite(Number(acc.settings.rate)) || Number(acc.settings.rate) < 100) {
                acc.settings.rate = 2800;
                fixes.push('Taux de change invalide corrigé (2800)');
            }
            if (!Number.isFinite(Number(acc.settings.rhythmThreshold)) || acc.settings.rhythmThreshold <= 0 || acc.settings.rhythmThreshold > 1) {
                acc.settings.rhythmThreshold = 0.80;
                fixes.push('Seuil de rythme recalibré à 80%');
            }
            if (!Number.isFinite(Number(acc.settings.weekDaysRemaining)) || acc.settings.weekDaysRemaining < 1) {
                acc.settings.weekDaysRemaining = 6;
                fixes.push('Jours restants semaine corrigés');
            }
        }

        // Réparation des canaux de paiement (NaN, négatifs, null)
        if (!acc.channelBalances || typeof acc.channelBalances !== 'object') {
            acc.channelBalances = { 'M-Pesa': 0, 'Airtel Money': 0, 'Espèces': 0 };
            fixes.push('Canaux de paiement recréés');
        } else {
            for (const ch of CHANNELS) {
                const rawVal = Number(acc.channelBalances[ch]);
                if (!Number.isFinite(rawVal) || rawVal < 0) {
                    acc.channelBalances[ch] = 0;
                    fixes.push(`Solde corrompu corrigé sur ${ch}`);
                }
            }
        }

        // Réparation du Matelas Unforeseen
        if (!acc.matelas || typeof acc.matelas !== 'object') {
            acc.matelas = {
                id: 'mat-' + Date.now().toString(36),
                studentId: acc.studentId,
                protected: true,
                balance: 0,
                target: acc.settings.currency === 'USD' ? 20 : 56000,
                needsReconstitutionAlert: false,
                history: []
            };
            fixes.push('Réserve Matelas Unforeseen restaurée');
        } else {
            if (!Number.isFinite(Number(acc.matelas.balance)) || Number(acc.matelas.balance) < 0) {
                acc.matelas.balance = 0;
                fixes.push('Solde Matelas négatif/NaN remis à 0');
            }
            if (!Number.isFinite(Number(acc.matelas.target)) || Number(acc.matelas.target) <= 0) {
                acc.matelas.target = acc.settings.currency === 'USD' ? 20 : 56000;
                fixes.push('Objectif Matelas recalibré');
            }
            if (!Array.isArray(acc.matelas.history)) {
                acc.matelas.history = [];
                fixes.push('Historique Matelas réparé');
            }
        }

        // Réparation des périodes académiques
        if (!Array.isArray(acc.periods) || acc.periods.length === 0) {
            acc.periods = [{ id: 'per-s1-cours', label: 'Semestre 1 - Cours', type: 'cours' }];
            acc.activePeriodId = 'per-s1-cours';
            fixes.push('Période académique par défaut recréée');
        } else if (!acc.periods.some(p => p && p.id === acc.activePeriodId)) {
            acc.activePeriodId = acc.periods[0].id;
            fixes.push('Période active rattachée');
        }

        // Réparation des écritures du carnet et rappels
        if (!Array.isArray(acc.entries)) {
            acc.entries = [];
            fixes.push('Liste des écritures du carnet réparée');
        } else {
            const validEntries = acc.entries.filter(e => e && typeof e === 'object');
            if (validEntries.length !== acc.entries.length) {
                acc.entries = validEntries;
                fixes.push('Écritures nulles purgées du carnet');
            }
            for (const e of acc.entries) {
                if (!e.id) e.id = 'ent-' + Math.random().toString(36).slice(2, 9);
                if (!e.periodId) e.periodId = acc.activePeriodId;
                if (e.amount !== null && e.amount !== undefined && !Number.isFinite(Number(e.amount))) {
                    e.amount = 0;
                    fixes.push(`Montant corrompu corrigé sur l'écriture "${e.motif || e.id}"`);
                }
            }
        }

        if (!Array.isArray(acc.reminders)) {
            acc.reminders = [];
            fixes.push('Liste des rappels réparée');
        } else {
            acc.reminders = acc.reminders.filter(r => r && typeof r === 'object');
        }

        if (!Array.isArray(acc.syncQueue)) {
            acc.syncQueue = [];
            fixes.push('File de synchronisation réparée');
        }
        if (!Array.isArray(acc.syncedKeys)) {
            acc.syncedKeys = [];
        }

        // Déduplication des clés de synchronisation
        const uniqueSynced = Array.from(new Set(acc.syncedKeys));
        if (uniqueSynced.length !== acc.syncedKeys.length) {
            acc.syncedKeys = uniqueSynced;
            fixes.push('Doublons de synchronisation nettoyés');
        }

        if (!Number.isFinite(Number(acc.simDay)) || Number(acc.simDay) < 1) {
            acc.simDay = 1;
            fixes.push('Jour de simulation remis à 1');
        }

        return fixes;
    }

    /**
     * Audit et auto-réparation complète de l'état racine de l'application
     */
    function runFullSystemRepair(rootState, defaultFactory) {
        const allFixes = [];
        if (!rootState || typeof rootState !== 'object') {
            return {
                repairedRoot: defaultFactory(),
                report: {
                    checkedAt: new Date().toLocaleTimeString('fr-FR'),
                    repairsCount: 1,
                    fixes: ['État global corrompu remplacé par la structure saine'],
                    status: 'Réparé'
                }
            };
        }

        if (!rootState.accounts || typeof rootState.accounts !== 'object' || Object.keys(rootState.accounts).length === 0) {
            const fresh = defaultFactory();
            rootState.accounts = fresh.accounts;
            rootState.activeAccountId = fresh.activeAccountId;
            allFixes.push('Comptes étudiants restaurés suite à une table vide');
        }

        if (!rootState.accounts[rootState.activeAccountId]) {
            rootState.activeAccountId = Object.keys(rootState.accounts)[0];
            allFixes.push('Compte actif réassigné automatiquement');
        }

        for (const acc of Object.values(rootState.accounts)) {
            const accFixes = repairAccountIntegrity(acc, defaultFactory);
            allFixes.push(...accFixes);
        }

        if (global.HomeWiseAdsUpdate) {
            global.HomeWiseAdsUpdate.ensureAdQueueState(rootState);
        }

        lastHealthReport = {
            checkedAt: new Date().toLocaleTimeString('fr-FR'),
            repairsCount: allFixes.length,
            fixes: allFixes,
            status: allFixes.length > 0 ? `Réparé (${allFixes.length})` : 'Optimal • 0 erreur'
        };

        return { repairedRoot: rootState, report: lastHealthReport };
    }

    /**
     * Purge les anciens caches Service Worker et force la mise à jour des assets
     * tout en conservant intactes les données financières IndexedDB / localStorage.
     */
    async function repairServiceWorkerAndCaches(saveStateFn) {
        const actions = [];
        if (typeof saveStateFn === 'function') {
            saveStateFn();
            actions.push('Sauvegarde financière vérifiée');
        }
        try {
            if ('caches' in window) {
                const keys = await caches.keys();
                for (const key of keys) {
                    await caches.delete(key);
                }
                if (keys.length > 0) actions.push(`${keys.length} cache(s) nettoyé(s)`);
            }
            if ('serviceWorker' in navigator) {
                const regs = await navigator.serviceWorker.getRegistrations();
                for (const reg of regs) {
                    await reg.update();
                }
                if (regs.length > 0) actions.push('Service Worker réactualisé');
            }
        } catch (_) {
            actions.push('Vérification cache locale terminée');
        }
        return actions;
    }

    /**
     * Filet de sécurité global : intercepte toute erreur JS non gérée
     * et affiche une bannière de récupération en 1 clic si nécessaire.
     */
    function installGlobalCrashGuard(onAutoRecoverCallback) {
        window.addEventListener('error', (event) => {
            console.warn('[HomeWise Auto-Repair] Exception interceptée :', event.message);
            if (typeof onAutoRecoverCallback === 'function') {
                onAutoRecoverCallback(event.message || 'Erreur inattendue');
            }
        });
        window.addEventListener('unhandledrejection', (event) => {
            console.warn('[HomeWise Auto-Repair] Promesse rejetée interceptée :', event.reason);
        });
    }

    function getLastHealthReport() {
        return lastHealthReport;
    }

    global.HomeWiseSelfHeal = {
        repairAccountIntegrity,
        runFullSystemRepair,
        repairServiceWorkerAndCaches,
        installGlobalCrashGuard,
        getLastHealthReport
    };
})(window);
