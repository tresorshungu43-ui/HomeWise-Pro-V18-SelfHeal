
(function (global) {
  'use strict';

  let supabaseUrl = '';
  let supabaseAnonKey = '';
  let configPromise = null;

  const TABLE = 'homewise_live_bridge';

  const STORAGE_KEYS = {
    snapshots: 'homewise_command_snapshots_v1',
    decisions: 'homewise_command_decisions_v1',
    directives: 'homewise_command_directives_v1'
  };

  const bridge = global.HomeWiseCommandBridge;

  let client = null;
  let channel = null;
  let initializationPromise = null;

  function canUseCloud() {
    return Boolean(
      supabaseUrl &&
      supabaseAnonKey &&
      global.supabase &&
      typeof global.supabase.createClient === 'function' &&
      bridge
    );
  }

  async function loadCloudConfig() {
    if (supabaseUrl && supabaseAnonKey) return true;
    if (configPromise) return configPromise;

    configPromise = (async () => {
      try {
        const endpoint = global.HomeWiseApi?.resolve('/api/v1/public-config') || '/api/v1/public-config';
        const response = await global.fetch(endpoint, { cache: 'no-store', headers: { Accept: 'application/json' } });
        if (!response.ok) return false;
        const config = await response.json();
        supabaseUrl = typeof config.supabaseUrl === 'string' ? config.supabaseUrl.trim() : '';
        supabaseAnonKey = typeof config.supabaseAnonKey === 'string' ? config.supabaseAnonKey.trim() : '';
        return Boolean(supabaseUrl && supabaseAnonKey);
      } catch (_) {
        return false;
      } finally {
        configPromise = null;
      }
    })();

    return configPromise;
  }

  function safeRead(key) {
    try {
      const value = JSON.parse(
        global.localStorage.getItem(key) || '{}'
      );

      return value && typeof value === 'object' ? value : {};
    } catch (_) {
      return {};
    }
  }

  function safeWrite(key, value) {
    try {
      global.localStorage.setItem(
        key,
        JSON.stringify(value)
      );

      return true;
    } catch (error) {
      console.error('HomeWise local storage:', error);
      return false;
    }
  }

  function notifyLocal(key) {
    if (!('BroadcastChannel' in global)) return;

    try {
      const bc = new global.BroadcastChannel(
        bridge.CHANNEL_NAME
      );

      bc.postMessage({
        kind: 'cloud_sync',
        key
      });

      bc.close();
    } catch (error) {
      console.error('HomeWise broadcast:', error);
    }
  }

  function applyRemoteRow(row) {
    if (!row || !row.student_key) return;

    const key = String(row.student_key)
      .trim()
      .toLowerCase();

    if (!key) return;

    // Synchronisation du snapshot étudiant.
    if (
      row.payload &&
      typeof row.payload === 'object' &&
      Object.keys(row.payload).length
    ) {
      const snapshots = safeRead(STORAGE_KEYS.snapshots);

      snapshots[key] = {
        ...row.payload,
        key,
        updatedAt:
          row.updated_at ||
          row.payload.updatedAt ||
          new Date().toISOString()
      };

      safeWrite(STORAGE_KEYS.snapshots, snapshots);
    }

    // Synchronisation de la décision Prime.
    if (
      row.decision &&
      typeof row.decision === 'object'
    ) {
      const decisions = safeRead(STORAGE_KEYS.decisions);

      decisions[key] = row.decision;

      safeWrite(STORAGE_KEYS.decisions, decisions);
    }

    // Synchronisation des directives.
    if (
      row.directive &&
      row.directive.id
    ) {
      const directives = safeRead(STORAGE_KEYS.directives);

      const list = Array.isArray(directives[key])
        ? directives[key]
        : [];

      const index = list.findIndex(
        item => item.id === row.directive.id
      );

      if (index >= 0) {
        // Actualise aussi les accusés de réception.
        list[index] = {
          ...list[index],
          ...row.directive
        };
      } else {
        list.push(row.directive);
      }

      directives[key] = list.slice(-30);

      safeWrite(STORAGE_KEYS.directives, directives);
    }

    notifyLocal(key);
  }

  async function initRealtime() {
    if (!(await loadCloudConfig())) return false;
    if (!canUseCloud()) {
      return false;
    }

    if (channel) return true;

    if (initializationPromise) {
      return initializationPromise;
    }

    initializationPromise = (async function () {
      try {
        if (!client) {
          client = global.supabase.createClient(
            supabaseUrl,
            supabaseAnonKey
          );
        }

        channel = client
          .channel('homewise-live-bridge')
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: TABLE
            },
            change => {
              if (change.eventType === 'DELETE') {
                return;
              }

              applyRemoteRow(change.new);
            }
          );

        await new Promise((resolve, reject) => {
          channel.subscribe(status => {
            if (status === 'SUBSCRIBED') {
              resolve(true);
            }

            if (
              status === 'CHANNEL_ERROR' ||
              status === 'TIMED_OUT'
            ) {
              reject(
                new Error(
                  'Connexion Supabase Realtime impossible : ' +
                  status
                )
              );
            }
          });
        });

        return true;

      } catch (error) {
        console.error(
          'HomeWise Realtime initialization:',
          error
        );

        if (channel && client) {
          try {
            await client.removeChannel(channel);
          } catch (_) {}
        }

        channel = null;

        return false;

      } finally {
        initializationPromise = null;
      }
    })();

    return initializationPromise;
  }

  async function upsert(patch) {
    if (!client) {
      const ready = await initRealtime();

      if (!ready || !client) {
        throw new Error(
          'Supabase non configuré ou connexion indisponible.'
        );
      }
    }

    if (!patch || !patch.student_key) {
      throw new Error(
        'Identifiant étudiant manquant.'
      );
    }

    const key = String(patch.student_key)
      .trim()
      .toLowerCase();

    // Récupération des données existantes pour
    // préserver les autres colonnes.
    const { data: existing, error: readError } =
      await client
        .from(TABLE)
        .select('*')
        .eq('student_key', key)
        .maybeSingle();

    if (readError) {
      throw readError;
    }

    const merged = {
      ...(existing || {}),
      ...patch,
      student_key: key,
      updated_at: new Date().toISOString()
    };

    const { error } = await client
      .from(TABLE)
      .upsert(
        merged,
        { onConflict: 'student_key' }
      );

    if (error) {
      throw error;
    }

    return merged;
  }

  function pushSnapshot(record) {
    if (!record || !record.key) {
      return Promise.reject(
        new Error('Snapshot étudiant invalide.')
      );
    }

    return upsert({
      student_key: record.key,
      student_name: record.student?.name || null,
      matricule: record.student?.matricule || null,
      payload: record
    });
  }

  function pushDecision(key, decision) {
    return upsert({
      student_key: key,
      decision
    });
  }

  function pushDirective(key, directive) {
    return upsert({
      student_key: key,
      directive
    });
  }

  function pushMeritEvent(event) {
    if (!event || !event.studentKey) {
      return Promise.reject(
        new Error('Événement de mérite invalide.')
      );
    }

    return upsert({
      student_key: event.studentKey,
      last_merit_event: event
    });
  }

  global.HomeWiseCloud = {
    initRealtime,
    pushSnapshot,
    pushDecision,
    pushDirective,
    pushMeritEvent,
    applyRemoteRow
  };

  // Initialisation automatique.
  initRealtime();

})(window);
