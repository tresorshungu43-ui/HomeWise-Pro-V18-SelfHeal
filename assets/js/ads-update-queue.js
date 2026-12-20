/* ==========================================================================
   HOMEWISE — SYSTÈME DE PUBLICITÉS ACCUMULÉES & MISE À JOUR OBLIGATOIRE
   (assets/js/ads-update-queue.js)
   Principe :
   1. Zéro publicité intrusive pendant l'utilisation quotidienne en ligne.
   2. Chaque session en ligne accumule silencieusement des annonces ciblées
      étudiants dans IndexedDB / localStorage (jusqu'à un plafond configurable).
   3. Lorsqu'une mise à jour obligatoire est publiée, l'installation de la
      mise à jour diffuse séquentiellement les annonces accumulées pendant le
      téléchargement des nouveaux fichiers, puis débloque la nouvelle version.
   ========================================================================== */

(function (global) {
    'use strict';

    const CURRENT_APP_VERSION = '1.6.0';
    const TARGET_REQUIRED_VERSION = '1.7.0';
    const MAX_ADS_CAP = 5; // Plafond maximum d'annonces accumulées par cycle de mise à jour

    // Catalogue de campagnes sponsorisées locales / partenaires étudiants (RDC)
    const SPONSOR_CAMPAIGNS = [
        {
            id: 'ad-forfait-etudiant',
            sponsor: 'Vodacom / Airtel Campus RDC',
            badge: 'Offre Étudiante • Data',
            title: 'Pack Internet Nuit & Cours 5 Go à prix étudiant',
            description: 'Révise tes cours et synchronise ShunguMoney001 sans épuiser ton budget hebdomadaire.',
            ctaLabel: 'Découvrir le forfait campus',
            ctaUrl: '#sponsor-forfait',
            durationSec: 4,
            gradient: 'linear-gradient(135deg, #1B365D 0%, #2563EB 100%)'
        },
        {
            id: 'ad-librairie-unikin',
            sponsor: 'Librairie & Impression Campus',
            badge: 'Partenaire Académique',
            title: '-20% sur l’impression de syllabus et mémoires',
            description: 'Présente ton matricule étudiant ShunguMoney001 aux points partenaires de Kinshasa.',
            ctaLabel: 'Voir les points partenaires',
            ctaUrl: '#sponsor-librairie',
            durationSec: 4,
            gradient: 'linear-gradient(135deg, #0F766E 0%, #059669 100%)'
        },
        {
            id: 'ad-mobile-money',
            sponsor: 'Transfert Sans Frais Étudiant',
            badge: 'Finance & Épargne',
            title: 'Alimente ton Matelas Unforeseen à 0 FC de frais',
            description: 'Dépôts directs vers ton épargne de sécurité chaque début de semaine.',
            ctaLabel: 'Activer l’avantage',
            ctaUrl: '#sponsor-epargne',
            durationSec: 4,
            gradient: 'linear-gradient(135deg, #4338CA 0%, #6D28D9 100%)'
        },
        {
            id: 'ad-transport-campus',
            sponsor: 'Navette Express Campus',
            badge: 'Mobilité Étudiante',
            title: 'Abonnement hebdomadaire campus à tarif fixe',
            description: 'Maîtrise ton poste transport toute la semaine sans imprévus.',
            ctaLabel: 'Consulter les lignes',
            ctaUrl: '#sponsor-transport',
            durationSec: 4,
            gradient: 'linear-gradient(135deg, #92400E 0%, #D97706 100%)'
        },
        {
            id: 'ad-formation-tech',
            sponsor: 'Académie Numérique RDC',
            badge: 'Compétences & Emploi',
            title: 'Atelier pratique Développement Web & IA le samedi',
            description: 'Apprends à monétiser tes compétences techniques dès la fac.',
            ctaLabel: 'Réserver une place',
            ctaUrl: '#sponsor-formation',
            durationSec: 4,
            gradient: 'linear-gradient(135deg, #1E293B 0%, #0F766E 100%)'
        }
    ];

    function ensureAdQueueState(rootState) {
        if (!rootState.adSystem || typeof rootState.adSystem !== 'object') {
            rootState.adSystem = {
                installedVersion: CURRENT_APP_VERSION,
                requiredVersion: CURRENT_APP_VERSION,
                updateMandatory: false,
                releaseNotes: '',
                queuedAds: [],
                totalAdsDelivered: 0,
                totalAdClicks: 0,
                lastAccumulatedAt: null
            };
        }
        if (!Array.isArray(rootState.adSystem.queuedAds)) {
            rootState.adSystem.queuedAds = [];
        }
        return rootState.adSystem;
    }

    /**
     * Appelé silencieusement lorsque l'étudiant passe ou agit en ligne :
     * Aucune popup ne s'affiche ! On ajoute simplement une publicité pertinente
     * dans la file d'attente locale (jusqu'à MAX_ADS_CAP).
     */
    function accumulateSilentAdWhenOnline(rootState, contextTag) {
        const sys = ensureAdQueueState(rootState);
        if (!rootState.isOnline) return { added: false, count: sys.queuedAds.length };
        if (sys.queuedAds.length >= MAX_ADS_CAP) {
            return { added: false, count: sys.queuedAds.length, capped: true };
        }

        // Choisir une campagne pas encore présente dans la file actuelle
        const existingIds = new Set(sys.queuedAds.map(a => a.campaignId));
        const candidate = SPONSOR_CAMPAIGNS.find(c => !existingIds.has(c.id))
            || SPONSOR_CAMPAIGNS[sys.queuedAds.length % SPONSOR_CAMPAIGNS.length];

        sys.queuedAds.push({
            queueId: 'qad-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
            campaignId: candidate.id,
            sponsor: candidate.sponsor,
            badge: candidate.badge,
            title: candidate.title,
            description: candidate.description,
            ctaLabel: candidate.ctaLabel,
            ctaUrl: candidate.ctaUrl,
            durationSec: candidate.durationSec,
            gradient: candidate.gradient,
            accumulatedAt: new Date().toISOString(),
            sourceContext: contextTag || 'online_session'
        });
        sys.lastAccumulatedAt = new Date().toISOString();
        return { added: true, count: sys.queuedAds.length };
    }

    /**
     * Déclenche une mise à jour obligatoire (simule la réception d'un manifeste serveur
     * exigeant la nouvelle version). Si la file est vide, pré-charge au moins 2 annonces
     * accumulées lors des connexions précédentes.
     */
    function triggerMandatoryUpdateCheck(rootState, customVersion, notes) {
        const sys = ensureAdQueueState(rootState);
        if (sys.queuedAds.length === 0) {
            // Simuler que 3 sessions en ligne précédentes avaient déjà accumulé des annonces
            const wasOnline = rootState.isOnline;
            rootState.isOnline = true;
            accumulateSilentAdWhenOnline(rootState, 'session_sync_1');
            accumulateSilentAdWhenOnline(rootState, 'session_sync_2');
            accumulateSilentAdWhenOnline(rootState, 'session_sync_3');
            rootState.isOnline = wasOnline;
        }
        sys.requiredVersion = customVersion || TARGET_REQUIRED_VERSION;
        sys.updateMandatory = true;
        sys.releaseNotes = notes || 'Nouveau moteur graphique, sauvegarde cloud renforcée et optimisations batterie.';
        return sys;
    }

    // État interne du lecteur séquentiel pendant l'installation de la mise à jour
    let playbackTimer = null;
    let currentAdIndex = 0;
    let remainingSeconds = 0;
    let onCompleteCallback = null;
    let activeRootRef = null;
    let saveCallbackRef = null;

    function clearPlaybackTimer() {
        if (playbackTimer) {
            clearInterval(playbackTimer);
            playbackTimer = null;
        }
    }

    function startMandatoryUpdateSequence(rootState, saveFn, onFinish) {
        const sys = ensureAdQueueState(rootState);
        activeRootRef = rootState;
        saveCallbackRef = saveFn;
        onCompleteCallback = onFinish;

        const queue = sys.queuedAds;
        currentAdIndex = 0;

        const introBox = document.getElementById('update-intro-pane');
        const playerBox = document.getElementById('update-ads-player-pane');
        const doneBox = document.getElementById('update-complete-pane');

        if (introBox) introBox.classList.add('hidden');
        if (doneBox) doneBox.classList.add('hidden');
        if (playerBox) playerBox.classList.remove('hidden');

        if (!queue.length) {
            finalizeUpdateInstallation();
            return;
        }

        renderCurrentAdSlide();
    }

    function renderCurrentAdSlide() {
        clearPlaybackTimer();
        const sys = ensureAdQueueState(activeRootRef);
        const queue = sys.queuedAds;

        if (currentAdIndex >= queue.length) {
            finalizeUpdateInstallation();
            return;
        }

        const ad = queue[currentAdIndex];
        const total = queue.length;
        remainingSeconds = Math.max(2, Number(ad.durationSec) || 4);

        const cardEl = document.getElementById('ad-spotlight-container');
        const counterEl = document.getElementById('ad-sequence-counter');
        const sponsorEl = document.getElementById('ad-sponsor-name');
        const badgeEl = document.getElementById('ad-sponsor-badge');
        const titleEl = document.getElementById('ad-sponsor-title');
        const descEl = document.getElementById('ad-sponsor-desc');
        const ctaEl = document.getElementById('ad-sponsor-cta');
        const nextBtn = document.getElementById('btn-next-queued-ad');
        const progBar = document.getElementById('update-overall-progress');
        const progLabel = document.getElementById('update-overall-label');

        if (cardEl) cardEl.style.background = ad.gradient || 'linear-gradient(135deg, #1B365D 0%, #0F766E 100%)';
        if (counterEl) counterEl.textContent = `Annonce ${currentAdIndex + 1} / ${total}`;
        if (sponsorEl) sponsorEl.textContent = ad.sponsor;
        if (badgeEl) badgeEl.textContent = ad.badge;
        if (titleEl) titleEl.textContent = ad.title;
        if (descEl) descEl.textContent = ad.description;
        if (ctaEl) {
            ctaEl.textContent = ad.ctaLabel;
            ctaEl.onclick = (e) => {
                e.preventDefault();
                sys.totalAdClicks += 1;
                if (saveCallbackRef) saveCallbackRef();
                ctaEl.textContent = 'Offre enregistrée ✓';
            };
        }

        const basePct = Math.round(((currentAdIndex + 0.35) / total) * 100);
        if (progBar) progBar.style.width = `${basePct}%`;
        if (progLabel) progLabel.textContent = `Téléchargement mise à jour v${sys.requiredVersion} (${basePct}%)...`;

        const updateCountdownButton = () => {
            if (!nextBtn) return;
            if (remainingSeconds > 0) {
                nextBtn.disabled = true;
                nextBtn.textContent = `Installation en cours (${remainingSeconds}s)...`;
            } else {
                nextBtn.disabled = false;
                nextBtn.textContent = (currentAdIndex + 1 < total)
                    ? `Annonce suivante (${currentAdIndex + 2}/${total}) →`
                    : 'Finaliser la mise à jour ✓';
            }
        };

        updateCountdownButton();

        playbackTimer = setInterval(() => {
            remainingSeconds -= 1;
            updateCountdownButton();
            if (remainingSeconds <= 0) {
                clearPlaybackTimer();
                const stepPct = Math.round(((currentAdIndex + 1) / total) * 100);
                if (progBar) progBar.style.width = `${stepPct}%`;
            }
        }, 1000);
    }

    function advanceToNextQueuedAd() {
        if (remainingSeconds > 0) return;
        const sys = ensureAdQueueState(activeRootRef);
        sys.totalAdsDelivered += 1;
        currentAdIndex += 1;
        if (saveCallbackRef) saveCallbackRef();
        renderCurrentAdSlide();
    }

    function finalizeUpdateInstallation() {
        clearPlaybackTimer();
        const sys = ensureAdQueueState(activeRootRef);
        const deliveredNow = sys.queuedAds.length;

        // Vider la file d'annonces accumulées et valider la nouvelle version
        sys.queuedAds = [];
        sys.installedVersion = sys.requiredVersion;
        sys.updateMandatory = false;

        if (saveCallbackRef) saveCallbackRef();

        const playerBox = document.getElementById('update-ads-player-pane');
        const doneBox = document.getElementById('update-complete-pane');
        const summaryEl = document.getElementById('update-done-summary');

        if (playerBox) playerBox.classList.add('hidden');
        if (doneBox) doneBox.classList.remove('hidden');
        if (summaryEl) {
            summaryEl.textContent = `Version ${sys.installedVersion} installée avec succès (${deliveredNow} annonce(s) diffusée(s) pendant la mise à jour). Aucune publicité ne t'interrompra pendant tes prochaines sessions !`;
        }
    }

    function closeCompletedUpdateModal() {
        const modal = document.getElementById('mandatory-update-modal');
        if (modal) modal.classList.add('hidden');
        if (typeof onCompleteCallback === 'function') {
            onCompleteCallback();
        }
    }

    global.HomeWiseAdsUpdate = {
        CURRENT_APP_VERSION,
        TARGET_REQUIRED_VERSION,
        MAX_ADS_CAP,
        ensureAdQueueState,
        accumulateSilentAdWhenOnline,
        triggerMandatoryUpdateCheck,
        startMandatoryUpdateSequence,
        advanceToNextQueuedAd,
        closeCompletedUpdateModal
    };
})(window);
