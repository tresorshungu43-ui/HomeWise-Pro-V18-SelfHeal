(function () {
  'use strict';

  function mountPrimeCommandBlock() {
    const primeSection = document.querySelector('[aria-labelledby="prime-settings-title"]');
    if (!primeSection || document.getElementById('prime-command-pro-card')) return;

    const proCard = document.createElement('div');
    proCard.id = 'prime-command-pro-card';
    proCard.className = 'soft-panel form-stack';
    proCard.style.gap = '8px';
    proCard.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <div>
          <strong style="font-size:12.5px;">Certification &amp; Gouvernance Gérant</strong>
          <div class="card-caption" style="margin:0;">Palier : <strong id="prime-tier-label">Prime Étudiant</strong></div>
        </div>
        <span class="status-pill" style="background:var(--mint-card);color:var(--accent);">Centrale vérifiée</span>
      </div>
      <div id="prime-cert-hash" class="card-caption tabular-nums" style="margin:0;font-family:ui-monospace,monospace;">En attente de certification par le gérant</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="btn-sync-prime-central" type="button" class="btn btn-soft btn-sm touch-min">Vérifier dossier centrale</button>
        <button id="btn-open-central-hint" type="button" class="btn btn-soft btn-sm touch-min">Copier clé élève</button>
      </div>
    `;

    const statusEl = document.getElementById('pro-request-status');
    if (statusEl) primeSection.insertBefore(proCard, statusEl);
    else primeSection.appendChild(proCard);

    document.getElementById('btn-sync-prime-central')?.addEventListener('click', () => {
      const acc = typeof getActiveAccount === 'function' ? getActiveAccount() : null;
      if (!acc) return;
      const merit = window.HomeWisePrimeMerit?.computeMerit(acc) || {};
      window.HomeWiseCommandBridge?.pushMeritEvent('merit_telemetry', acc, merit);
      if (typeof refreshPrimeWithCommand === 'function') {
        refreshPrimeWithCommand(acc, 'Télémétrie transmise à la centrale gérant.');
      }
    });

    document.getElementById('btn-open-central-hint')?.addEventListener('click', () => {
      const acc = typeof getActiveAccount === 'function' ? getActiveAccount() : null;
      if (!acc || !window.HomeWiseCommandBridge) return;
      const key = window.HomeWiseCommandBridge.studentKey(acc);
      navigator.clipboard?.writeText(key);
      if (typeof showToast === 'function') showToast(`Clé élève copiée : ${key}`);
    });
  }

  function refreshPrimeWithCommand(acc, message = '') {
    if (!acc) return;
    mountPrimeCommandBlock();
    const dec = window.HomeWiseCommandBridge?.getDecisionForStudent(acc);
    if (dec?.status === 'approved') {
      acc.isPrime = true;
      acc.primeTier = dec.tier || acc.primeTier || 'Prime Étudiant';
      acc.primeUnlockedAt = dec.updatedAt || new Date().toISOString();
    } else if (dec?.status === 'revoked') {
      acc.isPrime = false;
    }
    const merit = window.HomeWisePrimeMerit?.renderPrimeMeritUI(acc, { message });
    return { merit, dec };
  }

  function pushSupervisionSnapshot(account, extra = {}) {
    const bridge = window.HomeWiseCommandBridge;
    if (!bridge || !account) return;

    const merit = window.HomeWisePrimeMerit?.computeMerit(account) || null;
    const activePeriod = typeof getActivePeriod === 'function' ? getActivePeriod(account) : null;
    const entries = Array.isArray(activePeriod?.entries) ? activePeriod.entries : [];
    const reminders = Array.isArray(account.reminders) ? account.reminders : [];
    const dueReminders = reminders.filter((r) => r.status === 'triggered' || r.due).length;

    bridge.pushAppSnapshot(
      account,
      {
        appVersion: 'v18.1.8',
        networkOnline: Boolean(state?.online ?? navigator.onLine),
        syncQueueCount: Number(state?.syncQueue?.length ?? 0),
        lastSyncAt: account.lastSyncAt || null,
        health: {
          status: state?.healthErrors ? 'Dégradé' : 'Optimal',
          errors: Number(state?.healthErrors ?? 0)
        },
        period: {
          label: activePeriod?.label || 'Semaine active',
          day: Number(state?.simDay ?? 1),
          daysLeft: Number(account.settings?.weekDays ?? 6)
        },
        budget: {
          currency: account.settings?.currency || 'USD',
          rate: Number(account.settings?.rate || 2800),
          available: Number(extra.available ?? 0),
          spent: Number(extra.spent ?? 0),
          anchor: Number(extra.anchor ?? 45),
          rhythmLabel: extra.rhythmLabel || 'Sain',
          rhythmPct: Number(extra.rhythmPct ?? 0)
        },
        challenge: {
          streak: Number(account.challenge?.streak ?? 0),
          best: Number(account.challenge?.best ?? 0),
          shieldUnlocked: Boolean(account.challenge?.streak >= 7)
        },
        matelas: {
          balance: Number(account.matelas?.balance ?? 15),
          target: Number(account.matelas?.target ?? 20),
          drawsCount: Array.isArray(account.matelas?.history) ? account.matelas.history.length : 0
        },
        carnet: {
          entriesCount: entries.length,
          dueRemindersCount: dueReminders,
          collectionsCount: Array.isArray(account.collections) ? account.collections.length : 0,
          alertsCount: Number(extra.alertsCount ?? 0)
        }
      },
      merit
    );
  }

  function consumeCommandDirectives(account) {
    const bridge = window.HomeWiseCommandBridge;
    if (!bridge || !account) return;

    const pending = bridge.getPendingDirectives(account);
    for (const dir of pending) {
      if (dir.action === 'request_sync' && typeof syncNow === 'function') {
        syncNow();
      } else if (dir.action === 'run_repair' && typeof runAutoRepair === 'function') {
        runAutoRepair();
      } else if (dir.action === 'notice' && dir.message && typeof showToast === 'function') {
        showToast(`Gérant : ${dir.message}`);
      }
      bridge.acknowledgeDirective(account, dir.id);
    }
  }

  window.refreshPrimeWithCommand = refreshPrimeWithCommand;
  window.pushSupervisionSnapshot = pushSupervisionSnapshot;

  document.getElementById('btn-refresh-pro')?.addEventListener('click', () => {
    const acc = typeof getActiveAccount === 'function' ? getActiveAccount() : null;
    if (!acc) return;
    const merit = window.HomeWisePrimeMerit?.computeMerit(acc);
    window.HomeWiseCommandBridge?.pushMeritEvent('merit_telemetry', acc, merit);
    pushSupervisionSnapshot(acc);
    refreshPrimeWithCommand(acc, 'Télémétrie envoyée à la centrale et statut vérifié.');
  });

  document.getElementById('btn-upgrade-pro')?.addEventListener('click', () => {
    const acc = typeof getActiveAccount === 'function' ? getActiveAccount() : null;
    if (!acc) return;
    const merit = window.HomeWisePrimeMerit?.computeMerit(acc);
    if (!merit || merit.status !== 'eligible') {
      refreshPrimeWithCommand(acc, 'Critères non atteints pour la certification Prime.');
      return;
    }
    window.HomeWiseCommandBridge?.pushMeritEvent('merit_claim', acc, merit);
    pushSupervisionSnapshot(acc);
    refreshPrimeWithCommand(acc, 'Dossier Prime transmis au gérant.');
  });

  window.HomeWiseCommandBridge?.subscribe(() => {
    const acc = typeof getActiveAccount === 'function' ? getActiveAccount() : null;
    if (!acc) return;
    consumeCommandDirectives(acc);
    refreshPrimeWithCommand(acc, 'Statut Prime synchronisé avec la centrale.');
  });

  function startRealtimeBridgeLoop() {
    const sendNow = () => {
      const acc = typeof getActiveAccount === 'function' ? getActiveAccount() : null;
      if (!acc) return;
      mountPrimeCommandBlock();
      consumeCommandDirectives(acc);
      pushSupervisionSnapshot(acc);
      refreshPrimeWithCommand(acc);
    };

    sendNow();
    setInterval(sendNow, 5000);
    window.addEventListener('online', sendNow);
    window.addEventListener('offline', sendNow);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) sendNow();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startRealtimeBridgeLoop);
  } else {
    startRealtimeBridgeLoop();
  }
})();
