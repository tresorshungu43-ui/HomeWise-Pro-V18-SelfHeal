
(function (global) {
  'use strict';

  const KEYS = {
    inbox: 'homewise_command_inbox_v1',
    decisions: 'homewise_command_decisions_v1',
    directives: 'homewise_command_directives_v1',
    snapshots: 'homewise_command_snapshots_v1'
  };

  const CHANNEL_NAME = 'homewise_command_channel';

  function safeParse(raw, fallback) {
    try {
      const value = JSON.parse(raw);
      return value ?? fallback;
    } catch (_) {
      return fallback;
    }
  }

  function read(key, fallback) {
    try {
      return safeParse(global.localStorage.getItem(key), fallback);
    } catch (_) {
      return fallback;
    }
  }

  function write(key, value) {
    try {
      global.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      console.error('HomeWise storage error:', error);
      return false;
    }
  }

  function studentKey(account = {}) {
    return String(
      account.studentId ||
      account.id ||
      account.matricule ||
      account.contact ||
      account.name ||
      'unknown'
    ).trim().toLowerCase();
  }

  function broadcast(message) {
    if (!('BroadcastChannel' in global)) return;

    try {
      const channel = new global.BroadcastChannel(CHANNEL_NAME);
      channel.postMessage(message);
      channel.close();
    } catch (error) {
      console.error('HomeWise broadcast error:', error);
    }
  }

  function sanitizeStudent(account = {}) {
    return {
      id: account.id || null,
      matricule: account.matricule || null,
      name: account.name || 'Étudiant',
      university: account.university || null,
      year: account.year || null,
      verified: Boolean(account.verified ?? true),
      isPrime: Boolean(account.isPrime || account.primeActive)
    };
  }

  function cloudCall(method, ...args) {
    try {
      const cloud = global.HomeWiseCloud;
      if (!cloud || typeof cloud[method] !== 'function') {
        return;
      }

      Promise.resolve(cloud[method](...args)).catch((error) => {
        console.error(`HomeWise cloud ${method}:`, error);
      });
    } catch (error) {
      console.error(`HomeWise cloud ${method}:`, error);
    }
  }

  function pushAppSnapshot(account = {}, snapshot = {}, merit = null) {
    const key = studentKey(account);

    if (key === 'unknown') {
      throw new Error('Identifiant étudiant manquant.');
    }

    const now = new Date().toISOString();

    const record = {
      key,
      updatedAt: now,
      student: sanitizeStudent(account),
      appVersion:
        snapshot.appVersion ||
        merit?.appVersion ||
        'unknown',
      networkOnline: Boolean(snapshot.networkOnline),
      syncQueueCount: Number(snapshot.syncQueueCount ?? 0),
      lastSyncAt: snapshot.lastSyncAt || null,
      health: snapshot.health || {
        status: 'Non renseigné',
        errors: 0
      },
      period: snapshot.period || null,
      budget: snapshot.budget || null,
      challenge: snapshot.challenge || null,
      matelas: snapshot.matelas || null,
      carnet: snapshot.carnet || null,
      merit: merit || null
    };

    const snapshots = read(KEYS.snapshots, {});
    snapshots[key] = record;
    write(KEYS.snapshots, snapshots);

    const inbox = read(KEYS.inbox, []);

    inbox.push({
      id: `snap_${Date.now()}_${Math.random()
        .toString(36).slice(2, 7)}`,
      type: 'app_snapshot',
      createdAt: now,
      studentKey: key,
      student: record.student,
      merit: merit || null,
      summary: {
        available: record.budget?.available ?? null,
        spent: record.budget?.spent ?? null,
        streak: record.challenge?.streak ?? null,
        syncQueueCount: record.syncQueueCount
      }
    });

    write(KEYS.inbox, inbox.slice(-400));

    broadcast({
      kind: 'app_snapshot',
      key,
      snapshot: record
    });

    cloudCall('pushSnapshot', record);

    return record;
  }

  function pushMeritEvent(type, account = {}, merit = {}) {
    const key = studentKey(account);

    if (key === 'unknown') {
      throw new Error('Identifiant étudiant manquant.');
    }

    const event = {
      id: `evt_${Date.now()}_${Math.random()
        .toString(36).slice(2, 7)}`,
      type,
      createdAt: new Date().toISOString(),
      studentKey: key,
      student: sanitizeStudent(account),
      merit
    };

    const inbox = read(KEYS.inbox, []);
    inbox.push(event);
    write(KEYS.inbox, inbox.slice(-400));

    if (type === 'merit_claim') {
      const decisions = read(KEYS.decisions, {});

      if (
        !decisions[key] ||
        decisions[key].status !== 'approved'
      ) {
        decisions[key] = {
          status: 'pending',
          override: false,
          updatedAt: event.createdAt,
          student: event.student
        };

        write(KEYS.decisions, decisions);
      }
    }

    broadcast({
      kind: 'merit_event',
      event
    });

    cloudCall('pushMeritEvent', event);

    return event;
  }

  function getDecisionForStudent(account = {}) {
    return read(KEYS.decisions, {})[studentKey(account)] || null;
  }

  function setDecisionForStudent(key, status, options = {}) {
    if (
      !key ||
      !['pending', 'approved', 'rejected', 'revoked'].includes(status)
    ) {
      throw new Error('Décision ou identifiant invalide.');
    }

    const normalizedKey = String(key).trim().toLowerCase();

    const decisions = read(KEYS.decisions, {});

    decisions[normalizedKey] = {
      ...(decisions[normalizedKey] || {}),
      status,
      override: Boolean(options.override),
      note: String(options.note || '').slice(0, 240),
      updatedAt: new Date().toISOString()
    };

    write(KEYS.decisions, decisions);

    broadcast({
      kind: 'merit_decision',
      key: normalizedKey,
      decision: decisions[normalizedKey]
    });

    cloudCall(
      'pushDecision',
      normalizedKey,
      decisions[normalizedKey]
    );

    return decisions[normalizedKey];
  }

  function sendDirective(key, action, message = '') {
    if (
      !key ||
      !['request_sync', 'run_repair', 'notice'].includes(action)
    ) {
      throw new Error('Directive ou identifiant invalide.');
    }

    const normalizedKey = String(key).trim().toLowerCase();

    const directives = read(KEYS.directives, {});
    const list = Array.isArray(directives[normalizedKey])
      ? directives[normalizedKey]
      : [];

    const item = {
      id: `dir_${Date.now()}_${Math.random()
        .toString(36).slice(2, 6)}`,
      action,
      message: String(message || '').slice(0, 240),
      createdAt: new Date().toISOString(),
      acknowledgedAt: null
    };

    list.push(item);

    directives[normalizedKey] = list.slice(-30);
    write(KEYS.directives, directives);

    broadcast({
      kind: 'directive',
      key: normalizedKey,
      directive: item
    });

    cloudCall('pushDirective', normalizedKey, item);

    return item;
  }

  function getPendingDirectives(account = {}) {
    const key = studentKey(account);
    const list = read(KEYS.directives, {})[key];

    return (Array.isArray(list) ? list : [])
      .filter((item) => !item.acknowledgedAt);
  }

  function acknowledgeDirective(account = {}, directiveId) {
    const key = studentKey(account);

    const directives = read(KEYS.directives, {});
    const list = Array.isArray(directives[key])
      ? directives[key]
      : [];

    directives[key] = list.map((item) =>
      item.id === directiveId
        ? {
            ...item,
            acknowledgedAt: new Date().toISOString()
          }
        : item
    );

    write(KEYS.directives, directives);

    const acknowledged = directives[key].find(
      (item) => item.id === directiveId
    );

    if (acknowledged) {
      cloudCall('pushDirective', key, acknowledged);

      broadcast({
        kind: 'directive_acknowledged',
        key,
        directive: acknowledged
      });
    }

    return acknowledged || null;
  }

  function subscribe(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('Un callback valide est requis.');
    }

    const onStorage = (event) => {
      if (Object.values(KEYS).includes(event.key)) {
        callback(event);
      }
    };

    global.addEventListener('storage', onStorage);

    let channel = null;

    if ('BroadcastChannel' in global) {
      try {
        channel = new global.BroadcastChannel(CHANNEL_NAME);
        channel.onmessage = callback;
      } catch (error) {
        console.error('HomeWise channel error:', error);
      }
    }

    return function unsubscribe() {
      global.removeEventListener('storage', onStorage);

      if (channel) {
        channel.close();
        channel = null;
      }
    };
  }

  global.HomeWiseCommandBridge = {
    CHANNEL_NAME,
    studentKey,
    readInbox: () => read(KEYS.inbox, []),
    readSnapshots: () => read(KEYS.snapshots, {}),
    readDecisions: () => read(KEYS.decisions, {}),
    readDirectives: () => read(KEYS.directives, {}),
    pushAppSnapshot,
    pushMeritEvent,
    getDecisionForStudent,
    setDecisionForStudent,
    sendDirective,
    getPendingDirectives,
    acknowledgeDirective,
    subscribe
  };

})(window);
