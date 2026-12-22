(function () {
  'use strict';

  const SUPABASE_URL = window.HOMEWISE_SUPABASE_URL || '';
  const SUPABASE_ANON_KEY = window.HOMEWISE_SUPABASE_ANON_KEY || '';
  const CACHE_KEY = 'homewise_admin_cache_v1';

  const hasSupabaseConfig =
    Boolean(window.supabase && typeof window.supabase.createClient === 'function') &&
    Boolean(SUPABASE_URL) &&
    !SUPABASE_URL.includes('TON-PROJET') &&
    Boolean(SUPABASE_ANON_KEY) &&
    !SUPABASE_ANON_KEY.includes('TA_CLE_ANON_PUBLIQUE');

  const supabase = hasSupabaseConfig
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
    : null;

  let currentSystemMode = 'online';
  let realtimeChannel = null;

  const dom = {
    revenus: document.getElementById('revenus-mois'),
    revenusMeta: document.getElementById('revenus-meta'),
    statusPill: document.getElementById('system-status-pill'),
    statusText: document.getElementById('system-status'),
    lastCheck: document.getElementById('last-check'),
    auditList: document.getElementById('audit-logs-list'),
    searchInput: document.querySelector('input[type="search"], input[placeholder*="Rechercher"]'),
    lockBtn: document.getElementById('btn-lock'),
    lockOverlay: document.getElementById('lock-overlay'),
    unlockBtn: document.getElementById('btn-unlock'),
    toasts: document.getElementById('toast-container')
  };

  const formatUSD = (n) =>
    new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'USD' })
      .format(Number(n || 0))
      .replace('$', '$US');

  function notify(message, type = 'info') {
    if (!dom.toasts) return;
    const el = document.createElement('div');
    el.className = 'toast-item';
    el.style.borderLeftColor =
      type === 'error' ? '#dc2626' : type === 'warn' ? '#d97706' : '#16a34a';
    el.textContent = message;
    dom.toasts.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function saveCache(patch) {
    try {
      const prev = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
      localStorage.setItem(CACHE_KEY, JSON.stringify({ ...prev, ...patch }));
    } catch (_) {}
  }

  function restoreCache() {
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (!cached) return;
      if (dom.revenus && cached.revenusTotal != null) {
        dom.revenus.textContent = formatUSD(cached.revenusTotal);
      }
      if (dom.revenusMeta && cached.syncedAt) {
        dom.revenusMeta.textContent = `Cache local · ${cached.syncedAt}`;
      }
    } catch (_) {}
  }

  function setSystemVisual(mode, pingMs = null) {
    currentSystemMode = mode;
    const labels = { online: 'En ligne', maintenance: 'Maintenance', offline: 'Hors ligne' };
    if (dom.statusText) dom.statusText.textContent = labels[mode] || 'En ligne';
    if (dom.statusPill) {
      dom.statusPill.classList.remove('is-offline', 'is-maintenance');
      if (mode === 'offline') dom.statusPill.classList.add('is-offline');
      if (mode === 'maintenance') dom.statusPill.classList.add('is-maintenance');
    }
    if (dom.lastCheck) {
      const time = new Date().toLocaleTimeString('fr-FR');
      dom.lastCheck.textContent =
        pingMs !== null
          ? `Dernière vérification : ${time} (${pingMs} ms)`
          : `Dernière vérification : ${time}`;
    }
  }

  async function fetchRevenusMois() {
    if (!supabase) return;
    const start = new Date();
    start.setDate(1);
    start.setHours(0, 0, 0, 0);

    const { data, error } = await supabase
      .from('payments')
      .select('amount')
      .eq('status', 'paid')
      .gte('created_at', start.toISOString());

    if (error) {
      if (dom.revenusMeta) dom.revenusMeta.textContent = 'Sync impossible (vérifier RLS)';
      return;
    }

    const total = (data || []).reduce((sum, r) => sum + Number(r.amount || 0), 0);
    const nowStr = new Date().toLocaleTimeString('fr-FR');
    if (dom.revenus) dom.revenus.textContent = formatUSD(total);
    if (dom.revenusMeta) dom.revenusMeta.textContent = `${data.length} paiement(s) · Sync ${nowStr}`;
    saveCache({ revenusTotal: total, syncedAt: nowStr });
  }

  function renderAuditRow(log, prepend = false) {
    if (!dom.auditList) return;
    const li = document.createElement('li');
    li.dataset.search = `${log.action || ''} ${log.details || ''} ${log.actor || ''}`.toLowerCase();
    const time = new Date(log.created_at || Date.now()).toLocaleTimeString('fr-FR');
    const strong = document.createElement('strong');
    strong.textContent = `[${time}] `;
    const span = document.createElement('span');
    span.textContent = log.details || '';
    li.append(strong, document.createTextNode(`${log.action} — `), span);

    if (prepend) {
      dom.auditList.prepend(li);
      while (dom.auditList.children.length > 30) dom.auditList.lastElementChild.remove();
    } else {
      dom.auditList.appendChild(li);
    }
  }

  async function fetchAuditLogs() {
    if (!supabase || !dom.auditList) return;
    const { data, error } = await supabase
      .from('audit_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(20);
    if (error) return;
    dom.auditList.replaceChildren();
    (data || []).forEach((row) => renderAuditRow(row, false));
  }

  async function pingSystem() {
    if (!supabase) {
      setSystemVisual('online');
      return;
    }
    const t0 = performance.now();
    const { data, error } = await supabase.from('system_state').select('mode').eq('id', 1).single();
    const pingMs = Math.round(performance.now() - t0);
    if (error) {
      setSystemVisual('offline', pingMs);
      return;
    }
    setSystemVisual(data?.mode || 'online', pingMs);
  }

  async function toggleSystemMode() {
    const next = currentSystemMode === 'online' ? 'maintenance' : 'online';
    if (!supabase) {
      setSystemVisual(next);
      notify(`Mode local basculé en ${next}`);
      return;
    }
    const { error } = await supabase
      .from('system_state')
      .update({ mode: next, updated_at: new Date().toISOString() })
      .eq('id', 1);
    if (error) {
      notify('Impossible de basculer le mode système', 'error');
      return;
    }
    setSystemVisual(next);
    await supabase.from('audit_logs').insert({
      actor: 'command_center',
      action: 'SYSTEM_MODE',
      details: `Passage en mode ${next}`
    });
    notify(`Système passé en mode ${next}`);
  }

  function subscribeRealtime() {
    if (!supabase) return;
    if (realtimeChannel) supabase.removeChannel(realtimeChannel);
    realtimeChannel = supabase
      .channel('homewise-admin-pro')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payments' }, () => {
        fetchRevenusMois();
        notify('Nouvelle mise à jour financière reçue');
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'audit_logs' }, (p) => {
        renderAuditRow(p.new, true);
        notify(`Audit : ${p.new.action}`);
      })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'system_state' }, (p) => {
        setSystemVisual(p.new.mode);
      })
      .subscribe();
  }

  function bindUI() {
    document.getElementById('card-system')?.addEventListener('click', toggleSystemMode);
    dom.searchInput?.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      document.querySelectorAll('#audit-logs-list li').forEach((li) => {
        li.style.display = !q || (li.dataset.search || '').includes(q) ? '' : 'none';
      });
    });

    const lock = () => dom.lockOverlay?.classList.add('is-locked');
    const unlock = () => dom.lockOverlay?.classList.remove('is-locked');
    dom.lockBtn?.addEventListener('click', lock);
    dom.unlockBtn?.addEventListener('click', unlock);
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        lock();
      }
    });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    restoreCache();
    bindUI();
    if (!supabase) {
      setSystemVisual('online');
      return;
    }
    await Promise.all([fetchRevenusMois(), fetchAuditLogs(), pingSystem()]);
    subscribeRealtime();
    setInterval(pingSystem, 20000);
  });
})();