(function (global) {
  'use strict';

  const AUTH_STORAGE_KEY = 'homewise_manager_passport_v2';
  const SESSION_KEY = 'homewise_manager_session_v2';
  const SESSION_TTL_MS = 1000 * 60 * 60 * 4; // 4 heures

  async function sha256Hex(input) {
    const clean = String(input || '').trim().toUpperCase();
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clean));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) {
      diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
  }

  function readStoredPassport() {
    try {
      return JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || 'null');
    } catch (_) {
      return null;
    }
  }

  function readSession() {
    try {
      const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      if (!s || !s.expiresAt || Date.now() > s.expiresAt) {
        sessionStorage.removeItem(SESSION_KEY);
        return null;
      }
      return s;
    } catch (_) {
      return null;
    }
  }

  async function enrollPassport({ managerName, role = 'Gérant Principal', passportNumber, scope = 'full_write' }) {
    const salt = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const hash = await sha256Hex(`${salt}:${passportNumber}`);
    const fingerprint = (await sha256Hex(`FP:${passportNumber}`)).slice(0, 12).toUpperCase();

    const record = {
      managerName: String(managerName || '').trim(),
      role,
      scope,
      salt,
      hash,
      fingerprint,
      enrolledAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(record));
    return createSession(record);
  }

  async function verifyPassport(passportNumber, overrideName = '') {
    const stored = readStoredPassport();
    if (!stored) return { ok: false, reason: 'NO_PASSPORT_ENROLLED' };

    const candidateHash = await sha256Hex(`${stored.salt}:${passportNumber}`);
    if (!constantTimeEqual(candidateHash, stored.hash)) {
      return { ok: false, reason: 'INVALID_PASSPORT' };
    }

    if (overrideName.trim()) {
      stored.managerName = overrideName.trim();
      stored.updatedAt = new Date().toISOString();
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(stored));
    }

    const session = createSession(stored);
    return { ok: true, session, profile: stored };
  }

  function createSession(record) {
    const session = {
      managerName: record.managerName,
      role: record.role,
      scope: record.scope,
      fingerprint: record.fingerprint,
      issuedAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS
    };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    return session;
  }

  function updateModificationProfile({ managerName, role, scope }) {
    const stored = readStoredPassport();
    if (!stored) return null;
    if (managerName) stored.managerName = String(managerName).trim();
    if (role) stored.role = String(role).trim();
    if (scope) stored.scope = String(scope).trim();
    stored.updatedAt = new Date().toISOString();
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(stored));

    const current = readSession();
    if (current) {
      createSession(stored);
    }
    return stored;
  }

  function lockSession() {
    sessionStorage.removeItem(SESSION_KEY);
  }

  function getActiveEditorSignature() {
    const session = readSession();
    const stored = readStoredPassport();
    if (!session || !stored) return null;
    return {
      editorName: session.managerName,
      role: session.role,
      scope: session.scope,
      passportFingerprint: session.fingerprint,
      signedAt: new Date().toISOString()
    };
  }

  global.HomeWisePassportAuth = {
    readStoredPassport,
    readSession,
    enrollPassport,
    verifyPassport,
    updateModificationProfile,
    lockSession,
    getActiveEditorSignature
  };
})(typeof window !== 'undefined' ? window : this);