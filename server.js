require('dotenv').config();
/* global require, process, Buffer, console, __dirname, fetch, URL, URLSearchParams */

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');
const { createPrimePhoneAllowlist, hasPrimeAccess } = require('./prime-access');

const app = express();
const port = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';
const primePhoneAllowlist = createPrimePhoneAllowlist(process.env.PRIME_ALLOWLIST_PHONES);
const JWT_ISSUER = 'homewise-api';
const JWT_AUDIENCE = 'homewise-client';
const SHIELD_WINDOW_MS = 15 * 60 * 1000;
const SHIELD_THRESHOLD = 8;
const SHIELD_MAX_TRACKED = 20000;
const PRIME_MERIT_DAILY_CAP = 30;
const PRIME_MERIT_POINTS = Object.freeze({
  entry_saved: 10,
  challenge_day_validated: 8,
  collection_created: 5,
  collection_payment: 3,
  matelas_moved: 3,
  reminder_updated: 2
});
const ADMIN_ROLES = new Set(['owner', 'reviewer', 'support']);
const shieldState = {
  identities: new Map(),
  events: [],
  totalSignals: 0,
  totalBlocks: 0
};
const shieldFingerprintKey = crypto.randomBytes(32);
const cspConnectSources = ["'self'", 'https://*.supabase.co', 'wss://*.supabase.co'];
if (!isProduction) cspConnectSources.push('http://localhost:3000', 'http://127.0.0.1:3000');

function getRequestFingerprint(req) {
  const address = String(req.ip || req.socket.remoteAddress || 'unknown');
  return crypto.createHmac('sha256', shieldFingerprintKey).update(address).digest('hex').slice(0, 20);
}

function decodeBase32(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(value || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  if (clean.length < 16 || /[^A-Z2-7]/.test(clean)) return null;
  const bytes = [];
  let accumulator = 0;
  let bits = 0;
  for (const character of clean) {
    accumulator = (accumulator << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 255);
      accumulator &= (1 << bits) - 1;
    }
  }
  return Buffer.from(bytes);
}

function encodeBase32(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let result = '';
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(accumulator >> bits) & 31];
      accumulator &= (1 << bits) - 1;
    }
  }
  if (bits > 0) result += alphabet[(accumulator << (5 - bits)) & 31];
  return result;
}

function encryptAdminTotpSecret(secret) {
  const key = Buffer.from(process.env.ADMIN_TOTP_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) throw new Error('ADMIN_TOTP_ENCRYPTION_KEY must decode to exactly 32 bytes.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
  return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

function decryptAdminTotpSecret(row) {
  const key = Buffer.from(process.env.ADMIN_TOTP_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(row.totp_secret_iv, 'base64'));
    decipher.setAuthTag(Buffer.from(row.totp_secret_tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(row.totp_secret_ciphertext, 'base64')),
      decipher.final()
    ]).toString('utf8');
  } catch (_) {
    return null;
  }
}

function matchAdminTotpCounter(secret, suppliedCode, now = Date.now()) {
  const key = decodeBase32(secret);
  if (!key || !/^\d{6}$/.test(String(suppliedCode || ''))) return null;
  const supplied = Buffer.from(String(suppliedCode));
  const counter = Math.floor(now / 30000);
  for (let offset = -1; offset <= 1; offset += 1) {
    const message = Buffer.alloc(8);
    message.writeBigUInt64BE(BigInt(counter + offset));
    const digest = crypto.createHmac('sha1', key).update(message).digest();
    const index = digest[digest.length - 1] & 0x0f;
    const binary = digest.readUInt32BE(index) & 0x7fffffff;
    const expected = Buffer.from(String(binary % 1000000).padStart(6, '0'));
    if (crypto.timingSafeEqual(expected, supplied)) return counter + offset;
  }
  return null;
}

function pruneShieldState(now = Date.now()) {
  for (const [fingerprint, state] of shieldState.identities) {
    if (now - state.lastSeenAt > SHIELD_WINDOW_MS && state.blockedUntil <= now) {
      shieldState.identities.delete(fingerprint);
    }
  }
  if (shieldState.identities.size > SHIELD_MAX_TRACKED) {
    const oldest = [...shieldState.identities.entries()]
      .sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)
      .slice(0, shieldState.identities.size - SHIELD_MAX_TRACKED);
    for (const [fingerprint] of oldest) shieldState.identities.delete(fingerprint);
  }
  const cutoff = now - 24 * 60 * 60 * 1000;
  shieldState.events = shieldState.events.filter((event) => event.at >= cutoff).slice(-500);
}

function recordSecuritySignal(req, category) {
  const now = Date.now();
  pruneShieldState(now);
  const fingerprint = getRequestFingerprint(req);
  let state = shieldState.identities.get(fingerprint);
  if (!state) {
    if (shieldState.identities.size >= SHIELD_MAX_TRACKED) return;
    state = { score: 0, level: 0, lastSeenAt: now, blockedUntil: 0, lastLoggedAt: 0 };
  }
  if (now - state.lastSeenAt > SHIELD_WINDOW_MS) state.score = 0;
  state.score += 1;
  state.lastSeenAt = now;
  shieldState.totalSignals += 1;
  shieldState.events.push({ at: now, category });
  if (shieldState.events.length > 500) shieldState.events.shift();

  let blockedSeconds = 0;
  if (state.score >= SHIELD_THRESHOLD) {
    blockedSeconds = Math.min(3600, 60 * (2 ** Math.min(state.level, 6)));
    state.level += 1;
    state.score = 0;
    state.blockedUntil = now + blockedSeconds * 1000;
    shieldState.totalBlocks += 1;
    shieldState.events.push({ at: now, category: 'automatic_cooldown' });
  }
  shieldState.identities.set(fingerprint, state);
  if (now - state.lastLoggedAt >= 60 * 1000 || blockedSeconds) {
    state.lastLoggedAt = now;
    console.warn(JSON.stringify({
      type: 'homewise_security_signal',
      category,
      fingerprint,
      action: blockedSeconds ? 'temporary_ip_cooldown' : 'observed',
      blockedSeconds: blockedSeconds || undefined,
      at: new Date(now).toISOString()
    }));
  }
}

function adaptiveShield(req, res, next) {
  const now = Date.now();
  const fingerprint = getRequestFingerprint(req);
  const state = shieldState.identities.get(fingerprint);
  if (state?.blockedUntil > now) {
    res.set('Retry-After', String(Math.max(1, Math.ceil((state.blockedUntil - now) / 1000))));
    return res.status(429).json({ error: 'Protection HomeWise active. Réessaie après la période de sécurité.' });
  }
  return next();
}

function validateProductionConfig() {
  const missing = [];
  if (!String(process.env.ADMIN_USERNAME || '').trim()) missing.push('ADMIN_USERNAME');
  if (!/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/.test(process.env.ADMIN_PASSWORD_HASH || '')) missing.push('ADMIN_PASSWORD_HASH bcrypt cost 12');
  if (!decodeBase32(process.env.ADMIN_TOTP_SECRET || '')) missing.push('ADMIN_TOTP_SECRET base32');
  if (Buffer.from(process.env.ADMIN_TOTP_ENCRYPTION_KEY || '', 'base64').length !== 32) missing.push('ADMIN_TOTP_ENCRYPTION_KEY (32 octets en base64)');
  if (Buffer.from(process.env.BACKUP_ENCRYPTION_KEY || '', 'base64').length !== 32) missing.push('BACKUP_ENCRYPTION_KEY (32 octets en base64)');
  if (!/^\d+$/.test(process.env.TRUST_PROXY_HOPS || '')) missing.push('TRUST_PROXY_HOPS (nombre exact de proxys de confiance, souvent 0 ou 1)');
  if (!process.env.DATABASE_URL) missing.push('DATABASE_URL');
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32 ||
      process.env.JWT_SECRET === 'change-this-secret-in-production') {
    missing.push('JWT_SECRET aléatoire (32 caractères minimum)');
  }
  if (!process.env.RESET_BASE_URL) {
    missing.push('RESET_BASE_URL (URL HTTPS publique)');
  } else {
    try {
      const resetUrl = new URL(process.env.RESET_BASE_URL);
      if (resetUrl.protocol !== 'https:' || ['localhost', '127.0.0.1'].includes(resetUrl.hostname)) {
        missing.push('RESET_BASE_URL (URL HTTPS publique)');
      }
    } catch (_) {
      missing.push('RESET_BASE_URL (URL HTTPS publique)');
    }
  }
  if (process.env.CORS_ORIGIN) {
    const invalidOrigins = process.env.CORS_ORIGIN.split(',').some((value) => {
      try {
        const origin = new URL(value.trim());
        return origin.protocol !== 'https:' || ['localhost', '127.0.0.1'].includes(origin.hostname);
      } catch (_) {
        return true;
      }
    });
    if (invalidOrigins) missing.push('CORS_ORIGIN (origines HTTPS valides)');
  }
  if (process.env.SMS_PROVIDER === 'twilio' &&
      (!process.env.SMS_ACCOUNT_SID || !process.env.SMS_AUTH_TOKEN || !process.env.SMS_FROM)) {
    missing.push('identifiants Twilio complets');
  }
  if (!process.env.SMTP_HOST || !process.env.SMTP_FROM) missing.push('SMTP_HOST et SMTP_FROM');
  if (process.env.SMS_PROVIDER !== 'twilio' ||
      !process.env.SMS_ACCOUNT_SID || !process.env.SMS_AUTH_TOKEN || !process.env.SMS_FROM) {
    missing.push('SMS_PROVIDER=twilio et identifiants Twilio complets');
  }
  if (Boolean(process.env.SMTP_USER) !== Boolean(process.env.SMTP_PASS)) {
    missing.push('SMTP_USER et SMTP_PASS définis ensemble');
  }
  if (missing.length) {
    throw new Error(`Configuration de production invalide : ${missing.join(', ')}.`);
  }
}

if (isProduction) validateProductionConfig();

const jwtSecret = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : null;
let databaseReady = Boolean(pool);
const JC_CONFIG = Object.freeze({
  name: 'JC',
  fullName: 'Assistante budgétaire Jécolia',
  primeOnly: true,
  requiredStatus: 'Prime'
});
const JC_PROVIDERS = Object.freeze({
  openai: {
    key: 'OPENAI_API_KEY',
    model: process.env.OPENAI_MODEL || 'gpt-6.3-astra'
  },
  claude: {
    key: 'ANTHROPIC_API_KEY',
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6'
  },
  gemini: {
    key: 'GEMINI_API_KEY',
    model: process.env.GEMINI_MODEL || 'gemini-helium'
  }
});

const JC_SYSTEM_INSTRUCTIONS = [
  'Tu es JC, une assistante budgétaire pédagogique pour étudiants.',
  'Réponds en français simple, avec un raisonnement prudent, des étapes vérifiables et une recommandation courte.',
  'Utilise uniquement les données fournies. Ne prétends jamais avoir effectué un paiement, une synchronisation ou une action.',
  'N’exige jamais de mot de passe, PIN, code OTP, numéro de carte ni identifiant bancaire.',
  'Ne promets pas de résultat financier. Signale les incertitudes et recommande de vérifier les montants avant une décision importante.',
  'Si le contexte budgétaire est absent, réponds à la question sans inventer de chiffres.'
].join(' ');

function getConfiguredJcProviders() {
  return Object.entries(JC_PROVIDERS)
    .filter(([, config]) => Boolean(String(process.env[config.key] || '').trim()))
    .map(([id, config]) => ({ id, model: config.model }));
}

function sanitizeJcBudgetContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return null;
  const currency = context.currency === 'USD' ? 'USD' : context.currency === 'CDF' ? 'CDF' : null;
  const numberInRange = (value, min, max) => {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= min && number <= max ? number : null;
  };
  const available = numberInRange(context.available, 0, 1e12);
  const spent = numberInRange(context.spent, 0, 1e12);
  const dailyLimit = numberInRange(context.dailyLimit, 0, 1e12);
  const daysLeft = numberInRange(context.daysLeft, 0, 366);
  const reminderCount = numberInRange(context.reminderCount, 0, 500);
  const nearestReminderDays = numberInRange(context.nearestReminderDays, 0, 366);
  if (!currency || available === null || spent === null || dailyLimit === null || daysLeft === null) return null;
  return {
    currency,
    available,
    spent,
    dailyLimit,
    daysLeft,
    reminderCount: reminderCount ?? 0,
    nearestReminderDays
  };
}

async function requestJcProvider(providerId, question, budgetContext, depth) {
  const provider = JC_PROVIDERS[providerId];
  const apiKey = provider ? String(process.env[provider.key] || '').trim() : '';
  if (!provider || !apiKey) throw Object.assign(new Error('Fournisseur indisponible.'), { code: 'provider_unavailable' });

  const userInput = budgetContext
    ? `Question : ${question}\n\nRésumé budgétaire anonymisé fourni avec consentement : ${JSON.stringify(budgetContext)}`
    : question;
  const signal = AbortSignal.timeout(35000);
  let response;
  let answer = '';

  if (providerId === 'openai') {
    response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: provider.model,
        instructions: JC_SYSTEM_INSTRUCTIONS,
        input: userInput,
        reasoning: { effort: depth === 'deep' ? 'high' : 'medium' },
        max_output_tokens: 1200,
        store: false
      }),
      signal
    });
    const data = await response.json().catch(() => ({}));
    answer = data.output_text || (data.output || [])
      .flatMap((item) => item.content || [])
      .filter((item) => item.type === 'output_text' && typeof item.text === 'string')
      .map((item) => item.text).join('\n');
  } else if (providerId === 'claude') {
    response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: provider.model,
        max_tokens: 1200,
        system: JC_SYSTEM_INSTRUCTIONS + (depth === 'deep' ? ' Prends le temps d’examiner les hypothèses avant de conclure.' : ''),
        output_config: { effort: depth === 'deep' ? 'high' : 'medium' },
        messages: [{ role: 'user', content: userInput }]
      }),
      signal
    });
    const data = await response.json().catch(() => ({}));
    answer = (data.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
  } else {
    response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json', 'Api-Revision': '2026-05-20' },
      body: JSON.stringify({
        model: provider.model,
        system_instruction: JC_SYSTEM_INSTRUCTIONS,
        input: userInput,
        generation_config: { thinking_level: depth === 'deep' ? 'high' : 'medium', max_output_tokens: 1200 }
      }),
      signal
    });
    const data = await response.json().catch(() => ({}));
    answer = data.output_text || '';
  }

  if (!response.ok) {
    const error = new Error('Le fournisseur IA a refusé la demande.');
    error.code = response.status === 429 ? 'provider_rate_limited' : 'provider_request_failed';
    throw error;
  }
  if (typeof answer !== 'string' || !answer.trim()) {
    throw Object.assign(new Error('Réponse IA vide.'), { code: 'provider_empty_response' });
  }
  return answer.trim().slice(0, 8000);
}

app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://cdn.jsdelivr.net'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: cspConnectSources,
      workerSrc: ["'self'", 'blob:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: isProduction ? [] : null
    }
  },
  strictTransportSecurity: isProduction ? { maxAge: 31536000 } : false
}));
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);

    if (!isProduction) {
      try {
        const hostname = new URL(origin).hostname.toLowerCase();
        if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
          return callback(null, true);
        }
      } catch (_) {}
    }

    const configuredOrigins = process.env.CORS_ORIGIN
      ? process.env.CORS_ORIGIN.split(',').map((value) => value.trim())
      : [];
    if (configuredOrigins.length) return callback(null, configuredOrigins.includes(origin));
    return callback(null, !isProduction);
  },
  methods: ['GET', 'POST', 'OPTIONS']
}));
app.use(express.json({ limit: '512kb', strict: true }));
app.use('/api/v1', adaptiveShield);
app.use('/api/v1/admin', (_req, res, next) => {
  res.set('Cache-Control', 'no-store, private');
  res.set('Pragma', 'no-cache');
  next();
});
if (isProduction) app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS));
if (isProduction) {
  app.use((req, res, next) => {
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') return next();
    return res.status(426).json({ error: 'HTTPS requis en production.' });
  });
}

function createIpRateLimiter(windowMs, maxRequests) {
  const requestsByIp = new Map();
  const maxTrackedIps = 10000;

  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    let record = requestsByIp.get(ip);

    if (!record || now >= record.resetAt) {
      if (!record && requestsByIp.size >= maxTrackedIps) {
        for (const [trackedIp, trackedRecord] of requestsByIp) {
          if (now >= trackedRecord.resetAt) requestsByIp.delete(trackedIp);
        }
        if (requestsByIp.size >= maxTrackedIps) {
          return res.status(429).json({ error: 'Trop de demandes. Réessayez plus tard.' });
        }
      }
      record = { count: 0, resetAt: now + windowMs };
      requestsByIp.set(ip, record);
    }

    record.count += 1;
    if (record.count > maxRequests) {
      recordSecuritySignal(req, 'rate_limit');
      res.set('Retry-After', String(Math.max(1, Math.ceil((record.resetAt - now) / 1000))));
      return res.status(429).json({ error: 'Trop de demandes. Réessayez plus tard.' });
    }
    return next();
  };
}

function createUserRateLimiter(windowMs, maxRequests) {
  const requestsByUser = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const userId = String(req.user?.sub || 'anonymous');
    let record = requestsByUser.get(userId);
    if (!record || now >= record.resetAt) {
      if (!record && requestsByUser.size >= 10000) {
        for (const [key, value] of requestsByUser) {
          if (now >= value.resetAt) requestsByUser.delete(key);
        }
      }
      record = { count: 0, resetAt: now + windowMs };
      requestsByUser.set(userId, record);
    }
    record.count += 1;
    if (record.count > maxRequests) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((record.resetAt - now) / 1000))));
      return res.status(429).json({ error: 'Limite JC atteinte. Réessaie dans une minute.' });
    }
    return next();
  };
}

const jcUserRateLimiter = createUserRateLimiter(60 * 1000, 8);

function authRequired(req, res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Authentification requise.' });
  try {
    req.user = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      clockTolerance: 5
    });
    if (req.user.admin === true) {
      return res.status(403).json({ error: 'Jeton administrateur non utilisable pour cette fonction.' });
    }
    if (typeof req.user.sub !== 'string' || !req.user.sub) {
      recordSecuritySignal(req, 'invalid_token');
      return res.status(401).json({ error: 'Session invalide ou expiree.' });
    }
    return next();
  } catch (_) {
    recordSecuritySignal(req, 'invalid_token');
    return res.status(401).json({ error: 'Session invalide ou expiree.' });
  }
}

async function ensureDatabase() {
  if (!pool) return false;
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      contact TEXT NOT NULL UNIQUE,
      university TEXT,
      matricule TEXT UNIQUE,
      academic_status TEXT NOT NULL DEFAULT 'en_attente' CHECK (academic_status IN ('en_attente', 'verifie', 'a_renouveler')),
      password_hash TEXT NOT NULL,
      pin_hash TEXT NOT NULL,
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ');
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS academic_status TEXT NOT NULL DEFAULT 'en_attente'");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subscription JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sync_operations (
      id BIGSERIAL PRIMARY KEY,
      sync_key TEXT NOT NULL UNIQUE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      operation_type TEXT NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS account_snapshots (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS merit_daily_activity (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      activity_date DATE NOT NULL DEFAULT CURRENT_DATE,
      points INTEGER NOT NULL DEFAULT 0 CHECK (points BETWEEN 0 AND ${PRIME_MERIT_DAILY_CAP}),
      PRIMARY KEY (user_id, activity_date)
    );
  `);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_pro BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS parent_shares (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      snapshot JSONB NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pro_payment_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      student_id TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('M-Pesa', 'Airtel Money')),
      transaction_reference TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      admin_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reviewed_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      totp_secret_ciphertext TEXT NOT NULL,
      totp_secret_iv TEXT NOT NULL,
      totp_secret_tag TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner', 'reviewer', 'support')),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      last_totp_counter BIGINT,
      locked_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_audit_log (
      id BIGSERIAL PRIMARY KEY,
      admin_user_id UUID REFERENCES admin_users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS last_totp_counter BIGINT');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      jti UUID PRIMARY KEY,
      admin_user_id UUID NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  if (process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD_HASH && process.env.ADMIN_TOTP_SECRET && process.env.ADMIN_TOTP_ENCRYPTION_KEY) {
    const encryptedTotp = encryptAdminTotpSecret(process.env.ADMIN_TOTP_SECRET);
    const seededOwner = await pool.query(
      `INSERT INTO admin_users (username, password_hash, totp_secret_ciphertext, totp_secret_iv, totp_secret_tag, role)
       VALUES ($1, $2, $3, $4, $5, 'owner')
       ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash,
         totp_secret_ciphertext = EXCLUDED.totp_secret_ciphertext, totp_secret_iv = EXCLUDED.totp_secret_iv,
         totp_secret_tag = EXCLUDED.totp_secret_tag, role = 'owner', is_active = TRUE,
         last_totp_counter = NULL, updated_at = NOW()
       RETURNING id`,
      [String(process.env.ADMIN_USERNAME).trim().toLowerCase(), process.env.ADMIN_PASSWORD_HASH,
        encryptedTotp.ciphertext, encryptedTotp.iv, encryptedTotp.tag]
    );
    await pool.query('UPDATE admin_sessions SET revoked_at = NOW() WHERE admin_user_id = $1 AND revoked_at IS NULL', [seededOwner.rows[0].id]);
  }
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS pro_payment_requests_pending_user_idx
    ON pro_payment_requests (user_id) WHERE status = 'pending'
  `);
  return true;
}

async function adminRequired(req, res, next) {
  const authorization = String(req.get('authorization') || '');
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Connexion administrateur requise.' });
  try {
    const claims = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'], issuer: JWT_ISSUER, audience: JWT_AUDIENCE, clockTolerance: 5
    });
    if (claims.admin !== true || typeof claims.sub !== 'string' || !ADMIN_ROLES.has(claims.role) || typeof claims.jti !== 'string') {
      recordSecuritySignal(req, 'admin_auth_failure');
      return res.status(403).json({ error: 'Rôle administrateur invalide.' });
    }
    if (!pool || !databaseReady) return res.status(503).json({ error: 'Base de donnees non configuree.' });
    const result = await pool.query(
      `SELECT a.role, a.is_active FROM admin_users a JOIN admin_sessions s ON s.admin_user_id = a.id
       WHERE a.id = $1 AND s.jti = $2 AND s.revoked_at IS NULL AND s.expires_at > NOW()`,
      [claims.sub, claims.jti]
    );
    if (!result.rows.length || !result.rows[0].is_active || result.rows[0].role !== claims.role) {
      return res.status(401).json({ error: 'Session administrateur révoquée.' });
    }
    req.admin = { id: claims.sub, role: result.rows[0].role, jti: claims.jti };
    return next();
  } catch (_) {
    recordSecuritySignal(req, 'admin_auth_failure');
    return res.status(401).json({ error: 'Session administrateur invalide ou expirée.' });
  }
}

function adminRoleRequired(...roles) {
  return (req, res, next) => roles.includes(req.admin?.role)
    ? next()
    : res.status(403).json({ error: 'Ton rôle ne permet pas cette action.' });
}

function sanitizeAccountSnapshot(snapshot, userId) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const safe = JSON.parse(JSON.stringify(snapshot));
  delete safe.authSalt;
  delete safe.passwordHash;
  delete safe.pinHash;
  delete safe.pinHint;
  delete safe.authToken;
  delete safe.syncQueue;
  delete safe.syncedKeys;
  delete safe.isPro;
  delete safe.proRequestStatus;
  safe.studentId = userId;
  safe.accountId = userId;
  safe.isSynced = true;
  return safe;
}

async function sendPasswordResetMessage(contact, token) {
  const resetUrl = `${process.env.RESET_BASE_URL || 'http://localhost:3000'}?resetToken=${encodeURIComponent(token)}`;

  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) && process.env.SMTP_HOST) {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      } : undefined
    });
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: contact,
      subject: 'Réinitialisation de votre compte HomeWise',
      text: `Utilisez ce lien pour réinitialiser votre compte : ${resetUrl}\nCe lien expire dans 30 minutes.`,
      html: `<p>Utilisez ce lien pour réinitialiser votre compte :</p><p><a href="${resetUrl}">Réinitialiser mon compte</a></p><p>Ce lien expire dans 30 minutes.</p>`
    });
    return;
  }

  if (/^\+?\d[\d\s-]{7,}$/.test(contact)) {
    const sid = process.env.SMS_ACCOUNT_SID;
    const tokenAuth = process.env.SMS_AUTH_TOKEN;
    if (process.env.SMS_PROVIDER !== 'twilio' || !sid || !tokenAuth || !process.env.SMS_FROM) {
      throw new Error('Fournisseur SMS non configuré pour ce contact.');
    }
    const digits = contact.replace(/\D/g, '');
    const phoneNumber = contact.trim().startsWith('+')
      ? `+${digits}`
      : digits.startsWith('243')
        ? `+${digits}`
        : digits.startsWith('0')
          ? `+243${digits.slice(1)}`
          : `+243${digits}`;
    const params = new URLSearchParams({
      To: phoneNumber,
      From: process.env.SMS_FROM,
      Body: `HomeWise: lien de réinitialisation valable 30 min: ${resetUrl}`
    });
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${tokenAuth}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params
    });
    if (!response.ok) throw new Error(`Échec d’envoi SMS Twilio (${response.status}).`);
    return;
  }

  throw new Error('Aucun fournisseur de réinitialisation ne prend en charge ce contact.');
}

app.get('/api/v1/health', (_req, res) => {
  res.json({ status: 'ok', service: 'homewise', version: '1.8.0' });
});

app.get('/api/v1/public-config', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    supabaseUrl: process.env.SUPABASE_URL || '',
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY || ''
  });
});

app.post('/api/v1/register', createIpRateLimiter(15 * 60 * 1000, 10), async (req, res) => {
  if (!pool || !databaseReady) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const { name, contact, password, pin, university, matricule } = req.body || {};
  const normalizedContact = String(contact || '').trim().includes('@')
    ? String(contact).trim().toLowerCase()
    : String(contact || '').trim().replace(/[\s().-]/g, '');
  const normalizedMatricule = String(matricule || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!String(name || '').trim() || !normalizedContact || !normalizedMatricule) {
    return res.status(400).json({ error: 'Nom, contact et matricule officiel requis.' });
  }
  if (!String(password || '').trim() || String(password).length < 8) {
    return res.status(400).json({ error: 'Mot de passe requis (8 caracteres minimum).' });
  }
  if (!/^\d{4}$/.test(String(pin || ''))) {
    return res.status(400).json({ error: 'PIN sur 4 chiffres requis.' });
  }
  try {
    const passwordHash = await bcrypt.hash(String(password), 12);
    const pinHash = await bcrypt.hash(String(pin), 12);
    const result = await pool.query(
      `INSERT INTO users (name, contact, university, matricule, password_hash, pin_hash, academic_status)
       VALUES ($1, $2, $3, $4, $5, $6, 'en_attente')
       RETURNING id, name, contact, university, matricule, academic_status`,
      [String(name).trim(), normalizedContact, university || null, normalizedMatricule, passwordHash, pinHash]
    );
    const user = result.rows[0];
    const token = jwt.sign({ sub: user.id }, jwtSecret, { expiresIn: '12h', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: 'HS256' });
    return res.status(201).json({
      user: { ...user, academicStatus: user.academic_status, isPro: hasPrimeAccess(user, primePhoneAllowlist) },
      token
    });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Un compte existe déjà avec ce contact ou ce matricule.' });
    console.error('Register error:', error);
    return res.status(500).json({ error: 'Impossible de creer le compte.' });
  }
});

app.post('/api/v1/login', createIpRateLimiter(15 * 60 * 1000, 10), async (req, res) => {
  if (!pool || !databaseReady) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const { contact, password, pin } = req.body || {};
  const identifier = String(contact || '').trim();
  if (!identifier || !password) return res.status(400).json({ error: 'Identifiants requis.' });
  if (!/^\d{4}$/.test(String(pin || ''))) return res.status(400).json({ error: 'PIN sur 4 chiffres requis.' });
  try {
    const result = await pool.query(
      `SELECT id, name, contact, university, matricule, academic_status, password_hash, pin_hash, is_pro,
              failed_login_attempts, locked_until
       FROM users
       WHERE LOWER(contact) = LOWER($1)
          OR (POSITION('@' IN contact) = 0 AND POSITION('@' IN $1) = 0
              AND REGEXP_REPLACE(contact, '[^0-9]', '', 'g') = REGEXP_REPLACE($1, '[^0-9]', '', 'g'))
          OR UPPER(matricule) = UPPER($1)
       LIMIT 1`,
      [identifier]
    );
    const user = result.rows[0];
    if (user?.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      return res.status(423).json({ error: 'Compte temporairement verrouille. Reessayez plus tard.' });
    }
    const passwordValid = Boolean(user) && await bcrypt.compare(String(password), user.password_hash);
    const pinValid = Boolean(user) && await bcrypt.compare(String(pin), user.pin_hash);
    if (!passwordValid || !pinValid) {
      if (user) {
        const attempts = Number(user.failed_login_attempts || 0) + 1;
        if (attempts >= 5) {
          await pool.query(
            'UPDATE users SET failed_login_attempts = $1, locked_until = NOW() + INTERVAL \'15 minutes\', updated_at = NOW() WHERE id = $2',
            [attempts, user.id]
          );
        } else {
          await pool.query('UPDATE users SET failed_login_attempts = $1, updated_at = NOW() WHERE id = $2', [attempts, user.id]);
        }
      }
      recordSecuritySignal(req, 'login_failure');
      return res.status(401).json({ error: 'Identifiants incorrects.' });
    }
    shieldState.identities.delete(getRequestFingerprint(req));
    await pool.query('UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $1', [user.id]);
    const token = jwt.sign({ sub: user.id }, jwtSecret, { expiresIn: '12h', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: 'HS256' });
    return res.json({
      user: {
        id: user.id,
        name: user.name,
        contact: user.contact,
        university: user.university,
        matricule: user.matricule,
        academicStatus: user.academic_status || 'en_attente',
        isPro: hasPrimeAccess(user, primePhoneAllowlist)
      },
      token
    });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: 'Impossible de se connecter.' });
  }
});

app.post('/api/v1/student-verification/request', authRequired, async (req, res) => {
  if (!pool || !databaseReady) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  try {
    const result = await pool.query(
      `UPDATE users SET academic_status = 'en_attente', updated_at = NOW()
       WHERE id = $1 AND academic_status <> 'verifie'
       RETURNING academic_status`,
      [req.user.sub]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Compte introuvable ou déjà vérifié.' });
    return res.json({ academicStatus: result.rows[0].academic_status });
  } catch (error) {
    console.error('Student verification request error:', error);
    return res.status(500).json({ error: 'Impossible d’enregistrer la demande académique.' });
  }
});

app.post('/api/v1/account/pin/verify', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const pin = String(req.body?.pin || '');
  if (!/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'PIN sur 4 chiffres requis.' });
  try {
    const result = await pool.query('SELECT pin_hash FROM users WHERE id = $1', [req.user.sub]);
    if (!result.rows.length) return res.status(404).json({ error: 'Compte introuvable.' });
    const valid = await bcrypt.compare(pin, result.rows[0].pin_hash);
    return res.json({ valid });
  } catch (error) {
    console.error('PIN verification error:', error);
    return res.status(500).json({ error: 'Impossible de verifier le PIN.' });
  }
});

app.post('/api/v1/password-reset/request', createIpRateLimiter(60 * 60 * 1000, 5), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const contact = String(req.body?.contact || '').trim();
  try {
    if (contact) {
      const result = await pool.query('SELECT id FROM users WHERE contact = $1 OR matricule = $1 LIMIT 1', [contact]);
      if (result.rows.length) {
        const token = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        await pool.query(
          'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
          [result.rows[0].id]
        );
        await pool.query(
          'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL \'30 minutes\')',
          [result.rows[0].id, tokenHash]
        );
        try {
          await sendPasswordResetMessage(contact, token);
        } catch (error) {
          console.error('Password reset delivery error:', error);
        }
        return res.status(202).json({
          accepted: true,
          resetToken: process.env.NODE_ENV === 'production' ? undefined : token
        });
      }
    }
  } catch (error) {
    console.error('Password reset request error:', error);
  }
  return res.status(202).json({ accepted: true });
});

app.post('/api/v1/password-reset/confirm', createIpRateLimiter(15 * 60 * 1000, 10), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const token = String(req.body?.token || '');
  const password = String(req.body?.password || '');
  const pin = String(req.body?.pin || '');
  if (!/^[a-f0-9]{64}$/i.test(token)) return res.status(400).json({ error: 'Jeton de reinitialisation invalide.' });
  if (password.length < 8) return res.status(400).json({ error: 'Mot de passe requis (8 caracteres minimum).' });
  if (pin && !/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'PIN sur 4 chiffres requis.' });
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `SELECT user_id FROM password_reset_tokens
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
         LIMIT 1`,
        [tokenHash]
      );
      if (!result.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Jeton invalide ou expire.' });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const pinHash = pin ? await bcrypt.hash(pin, 12) : null;
      await client.query(
        pinHash
          ? 'UPDATE users SET password_hash = $1, pin_hash = $2, failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $3'
          : 'UPDATE users SET password_hash = $1, failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $2',
        pinHash
          ? [passwordHash, pinHash, result.rows[0].user_id]
          : [passwordHash, result.rows[0].user_id]
      );
      await client.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE token_hash = $1', [tokenHash]);
      await client.query('COMMIT');
      return res.json({ reset: true });
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Password reset confirmation error:', error);
    return res.status(500).json({ error: 'Impossible de reinitialiser le compte.' });
  }
});

app.post('/api/v1/sync', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const operations = Array.isArray(req.body?.operations) ? req.body.operations : [];
  const snapshot = sanitizeAccountSnapshot(req.body?.snapshot, req.user.sub);
  const baseUpdatedAt = req.body?.baseUpdatedAt;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (baseUpdatedAt && snapshot) {
      const remote = await client.query(
        'SELECT updated_at FROM account_snapshots WHERE user_id = $1',
        [req.user.sub]
      );
      if (remote.rows.length) {
        const remoteTime = new Date(remote.rows[0].updated_at).getTime();
        const baseTime = new Date(baseUpdatedAt).getTime();
        if (Number.isFinite(remoteTime) && Number.isFinite(baseTime) && remoteTime > baseTime) {
          const latest = await client.query(
            'SELECT snapshot, updated_at FROM account_snapshots WHERE user_id = $1',
            [req.user.sub]
          );
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: 'Version distante plus recente.',
            snapshot: latest.rows[0].snapshot,
            updatedAt: latest.rows[0].updated_at
          });
        }
      }
    }
    let accepted = 0;
    let duplicate = 0;
    let meritPointsEarned = 0;
    for (const operation of operations) {
      if (!operation?.syncKey || !operation?.opType) continue;
      const result = await client.query(
        `INSERT INTO sync_operations (sync_key, user_id, operation_type, payload)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (sync_key) DO NOTHING
         RETURNING id`,
        [operation.syncKey, req.user.sub, operation.opType, operation.payload || {}]
      );
      if (result.rowCount) {
        accepted += 1;
        if (typeof operation.opType === 'string' && Object.prototype.hasOwnProperty.call(PRIME_MERIT_POINTS, operation.opType)) {
          meritPointsEarned += PRIME_MERIT_POINTS[operation.opType];
        }
      }
      else duplicate += 1;
    }
    if (meritPointsEarned > 0) {
      await client.query(
        `INSERT INTO merit_daily_activity (user_id, activity_date, points)
         VALUES ($1, CURRENT_DATE, LEAST($2, $3))
         ON CONFLICT (user_id, activity_date) DO UPDATE
         SET points = LEAST($3, merit_daily_activity.points + EXCLUDED.points)`,
        [req.user.sub, meritPointsEarned, PRIME_MERIT_DAILY_CAP]
      );
    }
    if (snapshot) {
      await client.query(
        `INSERT INTO account_snapshots (user_id, snapshot, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE
         SET snapshot = EXCLUDED.snapshot, updated_at = NOW()`,
        [req.user.sub, snapshot]
      );
    }
    await client.query('COMMIT');
    const updated = snapshot
      ? await pool.query('SELECT updated_at FROM account_snapshots WHERE user_id = $1', [req.user.sub])
      : null;
    return res.json({
      accepted,
      duplicate,
      snapshotStored: Boolean(snapshot),
      snapshotUpdatedAt: updated?.rows[0]?.updated_at || null
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Sync error:', error);
    return res.status(500).json({ error: 'Synchronisation refusee.' });
  } finally {
    client.release();
  }
});

app.get('/api/v1/sync', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  res.set('Cache-Control', 'no-store, private');
  try {
    const result = await pool.query(
      `SELECT snapshot, updated_at
       FROM account_snapshots
       WHERE user_id = $1`,
      [req.user.sub]
    );
    if (!result.rows.length) return res.json({ snapshot: null, updatedAt: null });
    return res.json({ snapshot: result.rows[0].snapshot, updatedAt: result.rows[0].updated_at });
  } catch (error) {
    console.error('Snapshot lookup error:', error);
    return res.status(500).json({ error: 'Impossible de charger la sauvegarde cloud.' });
  }
});

app.post('/api/v1/push/subscription', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const subscription = req.body?.subscription;
  if (!subscription || typeof subscription !== 'object' || !subscription.endpoint) {
    return res.status(400).json({ error: 'Abonnement aux notifications invalide.' });
  }
  try {
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, subscription)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET subscription = EXCLUDED.subscription, created_at = NOW()`,
      [req.user.sub, subscription]
    );
    return res.json({ subscribed: true });
  } catch (error) {
    console.error('Push subscription error:', error);
    return res.status(500).json({ error: 'Impossible d’enregistrer les notifications.' });
  }
});

app.post('/api/v1/payment-webhooks/:provider', async (req, res) => {
  const provider = String(req.params.provider || '').toLowerCase();
  if (!['mpesa', 'airtel'].includes(provider)) return res.status(404).json({ error: 'Fournisseur inconnu.' });
  const secret = provider === 'mpesa'
    ? process.env.MPESA_WEBHOOK_SECRET
    : process.env.AIRTEL_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'Webhook fournisseur non configure.' });
  const supplied = req.get('x-homewise-signature') || '';
  const digest = crypto.createHmac('sha256', secret).update(JSON.stringify(req.body || {})).digest('hex');
  const suppliedBuffer = Buffer.from(supplied);
  const digestBuffer = Buffer.from(digest);
  if (suppliedBuffer.length !== digestBuffer.length || !crypto.timingSafeEqual(suppliedBuffer, digestBuffer)) {
    return res.status(401).json({ error: 'Signature webhook invalide.' });
  }
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const reference = String(req.body?.transactionReference || req.body?.transactionId || '').trim();
  const status = String(req.body?.status || '').toLowerCase();
  if (reference.length < 4) return res.status(400).json({ error: 'Reference de transaction requise.' });
  if (!['approved', 'success', 'paid', 'completed'].includes(status)) {
    return res.status(202).json({ ignored: true });
  }
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const request = await client.query(
        `UPDATE pro_payment_requests SET status = 'approved', reviewed_at = NOW()
         WHERE transaction_reference = $1 AND status = 'pending'
         RETURNING user_id`,
        [reference]
      );
      if (request.rowCount) {
        await client.query('UPDATE users SET is_pro = TRUE, updated_at = NOW() WHERE id = $1', [request.rows[0].user_id]);
      }
      await client.query('COMMIT');
      return res.json({ processed: Boolean(request.rowCount) });
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Payment webhook error:', error);
    return res.status(500).json({ error: 'Impossible de traiter le webhook.' });
  }
});

app.post('/api/v1/parent-shares', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const snapshot = req.body?.snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return res.status(400).json({ error: 'Instantane de suivi invalide.' });
  }
  const safeSnapshot = {
    student: String(snapshot.student || '').slice(0, 120),
    university: String(snapshot.university || '').slice(0, 160),
    academicYear: String(snapshot.academicYear || '').slice(0, 40),
    currency: snapshot.currency === 'CDF' ? 'CDF' : 'USD',
    generatedAt: new Date().toISOString(),
    weeklyAvailable: Number(snapshot.weeklyAvailable) || 0,
    spent: Number(snapshot.spent) || 0,
    daysLeft: Math.max(0, Math.min(14, Number(snapshot.daysLeft) || 0)),
    rhythmStatus: String(snapshot.rhythmStatus || '').slice(0, 80),
    recentEntries: Array.isArray(snapshot.recentEntries) ? snapshot.recentEntries.slice(0, 8).map((entry) => ({
      date: String(entry.date || '').slice(0, 40),
      label: String(entry.label || 'Mouvement').slice(0, 120),
      amount: Number(entry.amount) || 0,
      currency: entry.currency === 'CDF' ? 'CDF' : 'USD'
    })) : []
  };
  if (!safeSnapshot.student) return res.status(400).json({ error: 'Le nom de l’étudiant est requis.' });
  try {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query(
      `INSERT INTO parent_shares (user_id, token_hash, snapshot, expires_at, revoked_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NULL)
       ON CONFLICT (user_id) DO UPDATE
       SET token_hash = EXCLUDED.token_hash, snapshot = EXCLUDED.snapshot,
           expires_at = EXCLUDED.expires_at, revoked_at = NULL, created_at = NOW()`,
      [req.user.sub, tokenHash, safeSnapshot]
    );
    return res.status(201).json({ token, expiresInDays: 30 });
  } catch (error) {
    console.error('Parent share creation error:', error);
    return res.status(500).json({ error: 'Impossible de créer le lien de suivi.' });
  }
});

app.get('/api/v1/parent-shares/:token', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Service de suivi indisponible.' });
  res.set('Cache-Control', 'no-store, private');
  if (!/^[a-f0-9]{64}$/i.test(req.params.token)) {
    return res.status(404).json({ error: 'Lien invalide ou expiré.' });
  }
  try {
    const tokenHash = crypto.createHash('sha256').update(req.params.token).digest('hex');
    const result = await pool.query(
      `SELECT snapshot, expires_at FROM parent_shares
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > NOW()`,
      [tokenHash]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Lien invalide ou expiré.' });
    return res.json({ snapshot: result.rows[0].snapshot, expiresAt: result.rows[0].expires_at });
  } catch (error) {
    console.error('Parent share lookup error:', error);
    return res.status(500).json({ error: 'Impossible de charger le suivi.' });
  }
});

app.post('/api/v1/parent-shares/revoke', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  try {
    await pool.query(
      'UPDATE parent_shares SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
      [req.user.sub]
    );
    return res.json({ revoked: true });
  } catch (error) {
    console.error('Parent share revocation error:', error);
    return res.status(500).json({ error: 'Impossible de révoquer le lien.' });
  }
});

app.get('/api/v1/account/status', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  res.set('Cache-Control', 'no-store, private');
  try {
    const result = await pool.query(
      `SELECT u.is_pro, u.contact, u.academic_status, r.status AS request_status, r.admin_note,
              COALESCE(m.usage_points, 0)::int AS merit_points,
              COALESCE(m.active_days_30d, 0)::int AS merit_active_days_30d,
              COALESCE(m.points_today, 0)::int AS merit_points_today
       FROM users u LEFT JOIN LATERAL (
         SELECT status, admin_note FROM pro_payment_requests
         WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1
       ) r ON TRUE
       LEFT JOIN LATERAL (
         SELECT SUM(points) AS usage_points,
                COUNT(*) FILTER (WHERE points > 0) AS active_days_30d,
                SUM(points) FILTER (WHERE activity_date = CURRENT_DATE) AS points_today
         FROM merit_daily_activity
         WHERE user_id = u.id AND activity_date >= CURRENT_DATE - INTERVAL '29 days'
           AND activity_date <= CURRENT_DATE
       ) m ON TRUE
       WHERE u.id = $1`,
      [req.user.sub]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Compte introuvable.' });
    return res.json({
      isPro: hasPrimeAccess(result.rows[0], primePhoneAllowlist),
      academicStatus: result.rows[0].academic_status || 'en_attente',
      requestStatus: result.rows[0].request_status || null,
      adminNote: result.rows[0].admin_note || null,
      merit: {
        usagePoints: result.rows[0].merit_points,
        activeDays30d: result.rows[0].merit_active_days_30d,
        pointsToday: result.rows[0].merit_points_today,
        dailyCap: PRIME_MERIT_DAILY_CAP,
        requiredPoints: 300,
        requiredActiveDays30d: 15,
        appVersion: 'v18.1.9'
      }
    });
  } catch (error) {
    console.error('Account status lookup error:', error);
    return res.status(500).json({ error: 'Impossible de charger le statut du compte.' });
  }
});

app.get('/api/v1/jc/status', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  res.set('Cache-Control', 'no-store, private');
  try {
    const result = await pool.query(
      'SELECT is_pro, contact FROM users WHERE id = $1',
      [req.user.sub]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Compte introuvable.' });
    const isPro = hasPrimeAccess(result.rows[0], primePhoneAllowlist);
    return res.json({
      name: JC_CONFIG.name,
      fullName: JC_CONFIG.fullName,
      primeOnly: JC_CONFIG.primeOnly,
      requiredStatus: JC_CONFIG.requiredStatus,
      allowed: !JC_CONFIG.primeOnly || isPro
    });
  } catch (error) {
    console.error('JC status lookup error:', error);
    return res.status(500).json({ error: 'Impossible de verifier l’accès à JC.' });
  }
});

app.get('/api/v1/jc/providers', authRequired, async (req, res) => {
  if (!pool || !databaseReady) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  try {
    const result = await pool.query('SELECT is_pro, contact FROM users WHERE id = $1', [req.user.sub]);
    if (!result.rows.length) return res.status(404).json({ error: 'Compte introuvable.' });
    if (!hasPrimeAccess(result.rows[0], primePhoneAllowlist)) {
      return res.status(403).json({ error: 'Cette fonction est réservée aux comptes Prime.' });
    }
    res.set('Cache-Control', 'no-store, private');
    return res.json({ providers: getConfiguredJcProviders().map(({ id, model }) => ({ id, model })) });
  } catch (error) {
    console.error('JC provider status lookup error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de charger les fournisseurs IA.' });
  }
});

app.post('/api/v1/jc/ask', authRequired, createIpRateLimiter(60 * 1000, 12), jcUserRateLimiter, async (req, res) => {
  if (!pool || !databaseReady) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (question.length < 2 || question.length > 1600) {
    return res.status(400).json({ error: 'La question doit contenir entre 2 et 1600 caractères.' });
  }
  if (req.body?.externalConsent !== true) {
    return res.status(400).json({ error: 'Le consentement à l’envoi au fournisseur IA est requis.' });
  }

  let budgetContext = null;
  if (req.body?.shareBudget === true) {
    budgetContext = sanitizeJcBudgetContext(req.body?.budgetContext);
    if (!budgetContext) return res.status(400).json({ error: 'Résumé budgétaire invalide.' });
  }

  try {
    const result = await pool.query('SELECT is_pro, contact FROM users WHERE id = $1', [req.user.sub]);
    if (!result.rows.length) return res.status(404).json({ error: 'Compte introuvable.' });
    if (!hasPrimeAccess(result.rows[0], primePhoneAllowlist)) {
      return res.status(403).json({ error: 'Cette fonction est réservée aux comptes Prime.' });
    }

    const configured = getConfiguredJcProviders();
    if (!configured.length) {
      return res.status(503).json({
        error: 'Aucun fournisseur IA n’est configuré sur le serveur.',
        code: 'jc_provider_not_configured'
      });
    }

    const requestedProvider = ['openai', 'claude', 'gemini'].includes(req.body?.provider)
      ? req.body.provider
      : 'auto';
    const primaryProvider = ['openai', 'claude', 'gemini'].includes(process.env.JC_PRIMARY_PROVIDER)
      ? process.env.JC_PRIMARY_PROVIDER
      : 'gemini';
    const availableIds = new Set(configured.map((provider) => provider.id));
    if (requestedProvider !== 'auto' && !availableIds.has(requestedProvider)) {
      return res.status(503).json({ error: 'Le fournisseur choisi n’est pas configuré.', code: 'jc_provider_unavailable' });
    }
    const providerId = requestedProvider !== 'auto'
      ? requestedProvider
      : (availableIds.has(primaryProvider) ? primaryProvider : configured[0].id);
    const depth = req.body?.depth === 'deep' ? 'deep' : 'balanced';

    try {
      const answer = await requestJcProvider(providerId, question, budgetContext, depth);
      res.set('Cache-Control', 'no-store, private');
      return res.json({ answer, provider: providerId, model: JC_PROVIDERS[providerId].model, depth });
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') {
        return res.status(504).json({ error: 'Le fournisseur IA met trop de temps à répondre. Réessaie.' });
      }
      if (error.code === 'provider_rate_limited') {
        return res.status(429).json({ error: 'Limite temporaire du fournisseur IA atteinte.' });
      }
      console.error('JC provider request failed:', providerId, error.code || 'unknown');
      return res.status(502).json({ error: 'Le fournisseur IA est temporairement indisponible.' });
    }
  } catch (error) {
    console.error('JC request access check failed:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de vérifier l’accès Prime.' });
  }
});

app.post('/api/v1/pro-requests', authRequired, async (req, res) => {
  const provider = req.body?.provider;
  const reference = String(req.body?.transactionReference || '').trim();
  if (provider !== 'M-Pesa' || reference.length < 4 || reference.length > 120) {
    return res.status(400).json({ error: 'Une référence M-Pesa valide de 4 à 120 caractères est requise.' });
  }
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  try {
    const accountResult = await pool.query('SELECT matricule FROM users WHERE id = $1', [req.user.sub]);
    if (!accountResult.rows.length || !accountResult.rows[0].matricule) {
      return res.status(400).json({ error: 'Le compte serveur ne possède pas de matricule étudiant.' });
    }
    const result = await pool.query(
      `INSERT INTO pro_payment_requests (user_id, student_id, provider, transaction_reference)
       VALUES ($1, $2, $3, $4) RETURNING id, status, created_at`,
      [req.user.sub, accountResult.rows[0].matricule, provider, reference]
    );
    return res.status(201).json({ request: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Une demande Pro est déjà en attente de validation.' });
    }
    console.error('Pro request creation error:', error);
    return res.status(500).json({ error: 'Impossible d’enregistrer la demande Pro.' });
  }
});

app.post('/api/v1/admin/login', createIpRateLimiter(15 * 60 * 1000, 8), async (req, res) => {
  if (!pool || !databaseReady) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const totpCode = String(req.body?.totpCode || '').trim();
  if (!/^[a-z0-9._-]{3,64}$/.test(username) || password.length < 8 || password.length > 72 || !/^\d{6}$/.test(totpCode)) {
    return res.status(400).json({ error: 'Identifiants administrateur invalides.' });
  }
  try {
    const result = await pool.query(
      `SELECT id, username, password_hash, totp_secret_ciphertext, totp_secret_iv, totp_secret_tag,
              role, is_active, failed_attempts, last_totp_counter, locked_until
       FROM admin_users WHERE username = $1 LIMIT 1`,
      [username]
    );
    const admin = result.rows[0];
    const passwordOkay = admin
      ? await bcrypt.compare(password, admin.password_hash)
      : (await bcrypt.hash(password, 12), false);
    const secret = admin ? decryptAdminTotpSecret(admin) : null;
    const totpCounter = secret ? matchAdminTotpCounter(secret, totpCode) : null;
    if (!admin || !admin.is_active || (admin.locked_until && new Date(admin.locked_until).getTime() > Date.now())) {
      recordSecuritySignal(req, 'admin_login_failure');
      return res.status(401).json({ error: 'Connexion administrateur refusée.' });
    }
    if (!passwordOkay || totpCounter === null) {
      const attempts = Number(admin.failed_attempts || 0) + 1;
      await pool.query(
        `UPDATE admin_users SET failed_attempts = $1,
         locked_until = CASE WHEN $1 >= 5 THEN NOW() + INTERVAL '15 minutes' ELSE locked_until END,
         updated_at = NOW() WHERE id = $2`,
        [attempts, admin.id]
      );
      recordSecuritySignal(req, 'admin_login_failure');
      return res.status(401).json({ error: 'Connexion administrateur refusée.' });
    }
    const sessionUpdate = await pool.query(
      `UPDATE admin_users SET failed_attempts = 0, locked_until = NULL,
       last_totp_counter = $2, updated_at = NOW()
       WHERE id = $1 AND (last_totp_counter IS NULL OR last_totp_counter < $2) RETURNING id`,
      [admin.id, totpCounter]
    );
    if (!sessionUpdate.rowCount) {
      recordSecuritySignal(req, 'admin_totp_replay');
      return res.status(401).json({ error: 'Ce code authenticator a déjà été utilisé.' });
    }
    await pool.query('DELETE FROM admin_sessions WHERE expires_at <= NOW() OR revoked_at < NOW() - INTERVAL \'30 days\'');
    const jti = crypto.randomUUID();
    await pool.query(
      `INSERT INTO admin_sessions (jti, admin_user_id, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '30 minutes')`,
      [jti, admin.id]
    );
    const token = jwt.sign(
      { sub: admin.id, admin: true, role: admin.role, jti },
      jwtSecret,
      { expiresIn: '30m', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: 'HS256' }
    );
    await pool.query(
      'INSERT INTO admin_audit_log (admin_user_id, action, target_type) VALUES ($1, $2, $3)',
      [admin.id, 'admin_login', 'session']
    );
    return res.json({ token, expiresIn: 1800, admin: { username: admin.username, role: admin.role } });
  } catch (error) {
    console.error('Admin login error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible d’ouvrir la session administrateur.' });
  }
});

app.get('/api/v1/admin/session', adminRequired, async (req, res) => {
  try {
    const result = await pool.query('SELECT username, role FROM admin_users WHERE id = $1 AND is_active = TRUE', [req.admin.id]);
    if (!result.rows.length) return res.status(401).json({ error: 'Session administrateur révoquée.' });
    res.set('Cache-Control', 'no-store, private');
    return res.json({ admin: result.rows[0] });
  } catch (error) {
    console.error('Admin session lookup error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de vérifier la session administrateur.' });
  }
});

app.post('/api/v1/admin/logout', adminRequired, async (req, res) => {
  try {
    await pool.query('UPDATE admin_sessions SET revoked_at = NOW() WHERE jti = $1 AND revoked_at IS NULL', [req.admin.jti]);
    return res.json({ loggedOut: true });
  } catch (error) {
    console.error('Admin logout error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de fermer la session administrateur.' });
  }
});

app.get('/api/v1/admin/overview', adminRequired, async (_req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  try {
    const result = await pool.query(`
      SELECT (SELECT COUNT(*) FROM users)::int AS total_users,
             (SELECT COUNT(*) FROM users WHERE academic_status = 'en_attente')::int AS pending_academic,
             (SELECT COUNT(*) FROM pro_payment_requests WHERE status = 'pending')::int AS pending_prime,
             (SELECT COUNT(*) FROM admin_audit_log WHERE created_at > NOW() - INTERVAL '24 hours')::int AS audit_events_24h
    `);
    return res.json({ overview: result.rows[0] });
  } catch (error) {
    console.error('Admin overview error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de charger le tableau de bord.' });
  }
});

app.get('/api/v1/admin/users', adminRequired, adminRoleRequired('owner'), async (_req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  try {
    const result = await pool.query('SELECT id, username, role, is_active, created_at FROM admin_users ORDER BY created_at ASC');
    return res.json({ admins: result.rows });
  } catch (error) {
    console.error('Admin user list error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de charger les administrateurs.' });
  }
});

app.post('/api/v1/admin/users', adminRequired, adminRoleRequired('owner'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const role = req.body?.role;
  if (!/^[a-z0-9._-]{3,64}$/.test(username) || password.length < 14 || password.length > 72 || !['reviewer', 'support'].includes(role)) {
    return res.status(400).json({ error: 'Nom, mot de passe (14 caractères minimum) ou rôle invalide.' });
  }
  try {
    const secret = encodeBase32(crypto.randomBytes(20));
    const encrypted = encryptAdminTotpSecret(secret);
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      `INSERT INTO admin_users (username, password_hash, totp_secret_ciphertext, totp_secret_iv, totp_secret_tag, role)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, username, role, is_active, created_at`,
      [username, passwordHash, encrypted.ciphertext, encrypted.iv, encrypted.tag, role]
    );
    await pool.query(
      'INSERT INTO admin_audit_log (admin_user_id, action, target_type, target_id) VALUES ($1, $2, $3, $4)',
      [req.admin.id, 'admin_user_created', 'admin_user', result.rows[0].id]
    );
    const issuer = 'HomeWise';
    const label = encodeURIComponent(`${issuer}:${username}`);
    const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
    return res.status(201).json({ admin: result.rows[0], totpSecret: secret, otpauthUri });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Ce nom administrateur est déjà utilisé.' });
    console.error('Admin user creation error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de créer le compte administrateur.' });
  }
});

app.post('/api/v1/admin/users/:id/deactivate', adminRequired, adminRoleRequired('owner'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant administrateur invalide.' });
  if (req.params.id === req.admin.id) return res.status(400).json({ error: 'Tu ne peux pas désactiver ta propre session administrateur.' });
  try {
    const result = await pool.query(
      'UPDATE admin_users SET is_active = FALSE, updated_at = NOW() WHERE id = $1 RETURNING id',
      [req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Administrateur introuvable.' });
    await pool.query(
      'INSERT INTO admin_audit_log (admin_user_id, action, target_type, target_id) VALUES ($1, $2, $3, $4)',
      [req.admin.id, 'admin_user_deactivated', 'admin_user', req.params.id]
    );
    return res.json({ deactivated: true });
  } catch (error) {
    console.error('Admin user deactivation error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de désactiver le compte administrateur.' });
  }
});

app.get('/api/v1/admin/students', adminRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const status = String(req.query.status || '').trim();
  if (status && !['en_attente', 'verifie', 'a_renouveler'].includes(status)) {
    return res.status(400).json({ error: 'Filtre de statut académique invalide.' });
  }
  try {
    const result = await pool.query(
      `SELECT id, name, contact, university, matricule, academic_status, created_at
       FROM users WHERE ($1::text IS NULL OR academic_status = $1)
       ORDER BY created_at DESC LIMIT 300`,
      [status || null]
    );
    return res.json({ students: result.rows });
  } catch (error) {
    console.error('Admin students lookup error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de charger les comptes étudiants.' });
  }
});

app.post('/api/v1/admin/students/:id/academic-status', adminRequired, adminRoleRequired('owner', 'reviewer'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const { status } = req.body || {};
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id) || !['en_attente', 'verifie', 'a_renouveler'].includes(status)) {
    return res.status(400).json({ error: 'Compte ou statut académique invalide.' });
  }
  try {
    const result = await pool.query(
      `UPDATE users SET academic_status = $1, updated_at = NOW() WHERE id = $2
       RETURNING id, academic_status`,
      [status, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Compte introuvable.' });
    await pool.query(
      'INSERT INTO admin_audit_log (admin_user_id, action, target_type, target_id) VALUES ($1, $2, $3, $4)',
      [req.admin.id, `academic_status_${status}`, 'student', req.params.id]
    );
    return res.json({ student: result.rows[0] });
  } catch (error) {
    console.error('Academic status review error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de mettre à jour le statut académique.' });
  }
});

app.get('/api/v1/admin/prime-merit/eligible', adminRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  try {
    const result = await pool.query(
      `SELECT u.id, u.name, u.contact, u.matricule,
              COALESCE(SUM(m.points), 0)::int AS points,
              COUNT(*) FILTER (WHERE m.points > 0)::int AS active_days_30d
       FROM users u JOIN merit_daily_activity m ON m.user_id = u.id
       WHERE m.activity_date >= CURRENT_DATE - INTERVAL '29 days' AND m.activity_date <= CURRENT_DATE
         AND u.is_pro = FALSE
       GROUP BY u.id
       HAVING COALESCE(SUM(m.points), 0) >= 300 AND COUNT(*) FILTER (WHERE m.points > 0) >= 15
       ORDER BY points DESC, active_days_30d DESC LIMIT 300`
    );
    return res.json({ eligibleStudents: result.rows });
  } catch (error) {
    console.error('Prime merit review list error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de charger les dossiers Prime au mérite.' });
  }
});

app.post('/api/v1/admin/prime-merit/:id/approve', adminRequired, adminRoleRequired('owner', 'reviewer'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant étudiant invalide.' });
  try {
    const result = await pool.query(
      `UPDATE users u SET is_pro = TRUE, updated_at = NOW()
       WHERE u.id = $1 AND u.is_pro = FALSE AND EXISTS (
         SELECT 1 FROM merit_daily_activity m WHERE m.user_id = u.id
           AND m.activity_date >= CURRENT_DATE - INTERVAL '29 days' AND m.activity_date <= CURRENT_DATE
         GROUP BY m.user_id
         HAVING SUM(m.points) >= 300 AND COUNT(*) FILTER (WHERE m.points > 0) >= 15
       ) RETURNING u.id, u.is_pro`,
      [req.params.id]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Le compte ne satisfait plus aux critères Prime au mérite.' });
    await pool.query(
      'INSERT INTO admin_audit_log (admin_user_id, action, target_type, target_id) VALUES ($1, $2, $3, $4)',
      [req.admin.id, 'prime_merit_approved', 'student', req.params.id]
    );
    return res.json({ approved: true, studentId: result.rows[0].id });
  } catch (error) {
    console.error('Prime merit approval error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible d’approuver le dossier Prime.' });
  }
});

app.get('/api/v1/admin/audit', adminRequired, async (_req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  try {
    const result = await pool.query(
      `SELECT l.action, l.target_type, l.target_id, l.created_at, a.username, a.role
       FROM admin_audit_log l LEFT JOIN admin_users a ON a.id = l.admin_user_id
       ORDER BY l.created_at DESC LIMIT 200`
    );
    return res.json({ events: result.rows });
  } catch (error) {
    console.error('Admin audit lookup error:', error.code || 'unknown');
    return res.status(500).json({ error: 'Impossible de charger le journal de supervision.' });
  }
});

app.get('/api/v1/admin/pro-requests', adminRequired, async (_req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  res.set('Cache-Control', 'no-store, private');
  try {
    const result = await pool.query(
      `SELECT r.id, r.student_id, r.provider, r.transaction_reference, r.status,
              r.admin_note, r.created_at, u.name, u.contact, u.matricule
       FROM pro_payment_requests r JOIN users u ON u.id = r.user_id
       WHERE r.status = 'pending' ORDER BY r.created_at ASC LIMIT 100`
    );
    return res.json({ requests: result.rows });
  } catch (error) {
    console.error('Admin request list error:', error);
    return res.status(500).json({ error: 'Impossible de charger les demandes.' });
  }
});

app.post('/api/v1/admin/pro-requests/:id/review', adminRequired, adminRoleRequired('owner', 'reviewer'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de donnees non configuree.' });
  const { status, note } = req.body || {};
  if (!['approved', 'rejected'].includes(status) || !/^[a-f0-9-]{36}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'Décision ou identifiant de demande invalide.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE pro_payment_requests SET status = $1, admin_note = $2, reviewed_at = NOW()
       WHERE id = $3 AND status = 'pending' RETURNING user_id`,
      [status, String(note || '').slice(0, 500), req.params.id]
    );
    if (!result.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Demande introuvable ou déjà traitée.' });
    }
    if (status === 'approved') {
      await client.query('UPDATE users SET is_pro = TRUE, updated_at = NOW() WHERE id = $1', [result.rows[0].user_id]);
    }
    await client.query(
      'INSERT INTO admin_audit_log (admin_user_id, action, target_type, target_id) VALUES ($1, $2, $3, $4)',
      [req.admin.id, `prime_payment_${status}`, 'pro_request', req.params.id]
    );
    await client.query('COMMIT');
    return res.json({ reviewed: true, status });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Admin request review error:', error);
    return res.status(500).json({ error: 'Impossible de traiter la demande.' });
  } finally {
    client.release();
  }
});

app.get('/api/v1/admin/security/summary', adminRequired, (_req, res) => {
  pruneShieldState();
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const byCategory = {};
  for (const event of shieldState.events) {
    if (event.at >= cutoff) byCategory[event.category] = (byCategory[event.category] || 0) + 1;
  }
  const activeBlocks = [...shieldState.identities.values()].filter((state) => state.blockedUntil > Date.now()).length;
  res.set('Cache-Control', 'no-store, private');
  return res.json({
    windowHours: 24,
    eventsInBuffer: shieldState.events.length,
    signalsSinceStart: shieldState.totalSignals,
    blocksSinceStart: shieldState.totalBlocks,
    activeBlocks,
    byCategory
  });
});

app.use('/api/v1', (req, res) => res.status(404).json({ error: 'Route API introuvable.' }));
app.use((req, res, next) => {
  const pathname = decodeURIComponent(req.path || '/').toLowerCase();
  const blockedExact = new Set([
    '/server.js', '/package.json', '/package-lock.json', '/admin.sql',
    '/.env', '/readme.md', '/lisez-moi.txt', '/setup-admin.js', '/backup-db.js',
    '/restore-db.js', '/admin-demo.html'
  ]);
  const blockedSegment = pathname.split('/').some((part) =>
    ['.git', '.codex', '.agents', 'node_modules', 'test', 'backups', 'db'].includes(part)
  );
  if (blockedExact.has(pathname) || blockedSegment || /(?:^|\/)\.env(?:\.|$)/i.test(pathname) || /\.log$/i.test(pathname)) {
    return res.status(404).end();
  }
  return next();
});
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'Requête trop volumineuse.' });
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    recordSecuritySignal(req, 'malformed_json');
    return res.status(400).json({ error: 'Corps JSON invalide.' });
  }
  console.error('Unhandled request error:', error?.code || error?.name || 'unknown');
  return res.status(500).json({ error: 'Erreur interne.' });
});

app.use(express.static(path.join(__dirname), {
  dotfiles: 'deny',
  index: 'index.html',
  setHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
}));

ensureDatabase()
  .then((ready) => {
    databaseReady = ready;
    if (!ready) console.warn('DATABASE_URL absent : API cloud inactive, PWA reste disponible.');
    app.listen(port, () => console.log(`HomeWise available on http://localhost:${port}`));
  })
  .catch((error) => {
    databaseReady = false;
    console.error('Database initialization failed; PWA will remain available:', error);
    app.listen(port, () => console.log(`HomeWise PWA available on http://localhost:${port} (cloud API inactive)`));
  });
