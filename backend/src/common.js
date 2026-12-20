'use strict';

const crypto = require('node:crypto');

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ACCOUNTS_PER_IMPORT = 500;
const SENSITIVE_FIELDS = new Set([
    'authSalt',
    'password',
    'passwordHash',
    'pin',
    'pinHash',
    'pinHint',
    'authToken',
    'accessToken',
    'refreshToken',
    'idToken'
]);
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function removeSecrets(value) {
    if (Array.isArray(value)) return value.map(removeSecrets);
    if (!value || typeof value !== 'object') return typeof value === 'number' && !Number.isFinite(value) ? null : value;
    const result = {};
    for (const [key, child] of Object.entries(value)) {
        if (!SENSITIVE_FIELDS.has(key) && !UNSAFE_OBJECT_KEYS.has(key)) {
            result[key] = removeSecrets(child);
        }
    }
    return result;
}

function finiteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

async function purgeObjectVersions(s3, bucket, key, commands) {
    let keyMarker;
    let versionIdMarker;
    do {
        const page = await s3.send(new commands.ListObjectVersionsCommand({
            Bucket: bucket,
            Prefix: key,
            KeyMarker: keyMarker,
            VersionIdMarker: versionIdMarker,
            MaxKeys: 1000
        }));
        const objects = [...(page.Versions || []), ...(page.DeleteMarkers || [])]
            .filter((entry) => entry.Key === key)
            .map(({ Key, VersionId }) => ({ Key, VersionId }));
        if (objects.length) {
            const result = await s3.send(new commands.DeleteObjectsCommand({
                Bucket: bucket,
                Delete: { Objects: objects, Quiet: true }
            }));
            if (result.Errors && result.Errors.length) {
                throw new Error('S3 did not delete every version of the account snapshot.');
            }
        }
        if (!page.IsTruncated) return;
        if (!page.NextKeyMarker
            || (page.NextKeyMarker === keyMarker && page.NextVersionIdMarker === versionIdMarker)) {
            throw new Error('S3 returned an invalid object-version page cursor.');
        }
        keyMarker = page.NextKeyMarker;
        versionIdMarker = page.NextVersionIdMarker;
    } while (true);
}

function response(statusCode, body) {
    return {
        statusCode,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff'
        },
        body: JSON.stringify(body)
    };
}

function parseBody(event) {
    if (typeof event.body !== 'string') {
        return { error: 'Request body is required.' };
    }
    const body = event.isBase64Encoded
        ? Buffer.from(event.body, 'base64').toString('utf8')
        : event.body;
    if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
        return { tooLarge: true };
    }
    try {
        return { value: JSON.parse(body) };
    } catch {
        return { error: 'Request body must be valid JSON.' };
    }
}

function sanitizeAccount(account) {
    if (!account || typeof account !== 'object' || Array.isArray(account)) {
        throw new TypeError('Account data must be an object.');
    }
    const clean = removeSecrets(account);
    if (typeof clean.studentId !== 'string' || clean.studentId.length < 1 || clean.studentId.length > 128) {
        throw new TypeError('Account data is missing a valid student identifier.');
    }
    if (typeof clean.contact !== 'string' || clean.contact.length > 254) {
        throw new TypeError('Account data is missing a valid contact.');
    }
    if (!Array.isArray(clean.entries) || clean.entries.length > 25000) {
        throw new TypeError('Account entries must be an array with no more than 25,000 items.');
    }
    return clean;
}

function normalizeEmail(value) {
    const email = String(value || '').trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function createRecordId(email, studentId) {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) throw new TypeError('A verified email address is required.');
    return crypto.createHash('sha256').update(`${normalizedEmail}\0${studentId}`).digest('hex');
}

function buildMetadata(account, recordId, updatedAt, source) {
    const currency = account.settings && account.settings.currency === 'CDF' ? 'CDF' : 'USD';
    const channels = account.channelBalances && typeof account.channelBalances === 'object'
        ? Object.values(account.channelBalances)
        : [];
    const balance = channels.reduce((sum, amount) => sum + finiteNumber(amount), 0)
        + finiteNumber(account.matelas && account.matelas.balance);
    const transactionsByType = {};
    const transactionsByDay = {};
    for (const entry of account.entries) {
        if (!entry || typeof entry !== 'object') continue;
        const type = String(entry.type || 'autre').slice(0, 40);
        const typeKey = Object.prototype.hasOwnProperty.call(transactionsByType, type)
            || Object.keys(transactionsByType).length < 30
            ? type
            : 'autre';
        transactionsByType[typeKey] = (transactionsByType[typeKey] || 0) + 1;
        const day = Number(entry.day);
        if (Number.isFinite(day) && day >= 0 && day <= 366) {
            const dayKey = String(Math.floor(day));
            transactionsByDay[dayKey] = (transactionsByDay[dayKey] || 0) + 1;
        }
    }

    return {
        recordId,
        allUsers: 'ALL',
        updatedAt,
        source,
        studentId: account.studentId,
        name: String(account.name || '').slice(0, 120),
        contact: String(account.contact || '').slice(0, 254),
        university: String(account.university || '').slice(0, 160),
        matricule: String(account.matricule || '').slice(0, 80),
        verificationStatus: String(account.verificationStatus || 'en_attente').slice(0, 40),
        currency,
        balance: finiteNumber(balance),
        entryCount: account.entries.length,
        transactionsByType,
        transactionsByDay,
        pendingSyncCount: Array.isArray(account.syncQueue) ? account.syncQueue.length : 0,
        isSynced: Boolean(account.isSynced),
        lastSyncAt: account.lastSyncAt || null,
        s3Key: `accounts/${recordId}/snapshot.json`
    };
}

function getClaims(event) {
    return event && event.requestContext && event.requestContext.authorizer
        && event.requestContext.authorizer.jwt
        ? event.requestContext.authorizer.jwt.claims || {}
        : {};
}

function decodeCursor(cursor) {
    if (!cursor) return undefined;
    try {
        const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (!value || typeof value !== 'object' || typeof value.recordId !== 'string') return null;
        return value;
    } catch {
        return null;
    }
}

function encodeCursor(value) {
    return value ? Buffer.from(JSON.stringify(value)).toString('base64url') : null;
}

module.exports = {
    MAX_BODY_BYTES,
    MAX_ACCOUNTS_PER_IMPORT,
    buildMetadata,
    createRecordId,
    decodeCursor,
    encodeCursor,
    finiteNumber,
    getClaims,
    normalizeEmail,
    parseBody,
    purgeObjectVersions,
    response,
    sanitizeAccount
};
