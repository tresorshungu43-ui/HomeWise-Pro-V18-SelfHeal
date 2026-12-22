(function (global) {
  'use strict';

  function createBridge(state, callbacks = {}) {
    const url = global.HOMEWISE_SUPABASE_URL || '';
    const anonKey = global.HOMEWISE_SUPABASE_ANON_KEY || '';
    let client = null;
    let channel = null;

    if (global.supabase && url && anonKey) {
      client = global.supabase.createClient(url, anonKey);
    }

    async function pullRemoteSnapshot() {
      if (!client) return { ok: false, reason: 'local_only' };

      const [paymentsRes, auditRes, sysRes, meritRes] = await Promise.all([
        client.from('payments').select('amount,status,created_at').eq('status', 'paid').limit(200),
        client.from('audit_logs').select('actor,action,details,created_at').order('created_at', { ascending: false }).limit(50),
        client.from('system_state').select('mode,updated_at').eq('id', 1).maybeSingle(),
        client.from('merit_telemetry').select('*').order('updated_at', { ascending: false }).limit(100)
      ]);

      if (paymentsRes.error || auditRes.error || sysRes.error) {
        return { ok: false, reason: 'rls_or_network' };
      }

      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);

      state.spendUsd = (paymentsRes.data || [])
        .filter((p) => new Date(p.created_at) >= monthStart)
        .reduce((acc, p) => acc + Number(p.amount || 0), 0);

      if (sysRes.data?.mode) {
        state.env = sysRes.data.mode === 'maintenance' ? 'test' : 'live';
      }
      if (Array.isArray(auditRes.data) && auditRes.data.length) {
        state.audit = auditRes.data.map(
          (r) => `${r.action} (${r.actor}) · ${r.details || ''} · ${new Date(r.created_at).toLocaleString('fr-FR')}`
        );
      }
      if (Array.isArray(meritRes.data)) {
        state.meritTelemetry = meritRes.data;
      }

      callbacks.onSync?.(state);
      return { ok: true };
    }

    async function pushAudit(action, details, severity = 'info') {
      if (!client) return;
      await client.from('audit_logs').insert({ actor: 'command_center', action, details, severity });
    }

    async function setSystemMode(mode) {
      if (!client) return false;
      const { error } = await client
        .from('system_state')
        .update({ mode, updated_at: new Date().toISOString() })
        .eq('id', 1);
      if (error) return false;
      await pushAudit('SYSTEM_MODE', `Mode -> ${mode}`);
      return true;
    }

    function subscribeRealtime() {
      if (!client) return;
      if (channel) client.removeChannel(channel);
      channel = client
        .channel('homewise-command-bridge')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'payments' }, () => pullRemoteSnapshot())
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'audit_logs' }, () => pullRemoteSnapshot())
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'system_state' }, () => pullRemoteSnapshot())
        .on('postgres_changes', { event: '*', schema: 'public', table: 'merit_telemetry' }, () => pullRemoteSnapshot())
        .subscribe();
    }

    return {
      pullRemoteSnapshot,
      pushAudit,
      setSystemMode,
      subscribeRealtime,
      isConnected: () => Boolean(client)
    };
  }

  global.HomeWiseCommandBridge = { createBridge };
})(typeof window !== 'undefined' ? window : this);