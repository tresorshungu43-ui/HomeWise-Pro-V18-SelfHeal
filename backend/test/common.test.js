'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildMetadata, createRecordId, purgeObjectVersions, sanitizeAccount } = require('../src/common');

test('sanitization removes local passwords, PINs, and salts before cloud storage', () => {
    const account = sanitizeAccount({
        studentId: 'student-1',
        contact: 'student@example.com',
        entries: [],
        authSalt: 'private-salt',
        passwordHash: 'private-password-hash',
        pinHash: 'private-pin-hash',
        pinHint: '1234',
        password: 'raw-password',
        pin: 'raw-pin',
        authToken: 'private-auth-token',
        preferences: JSON.parse('{"pinHint":"nested-secret","__proto__":{"polluted":true}}'),
        channelBalances: { cash: Infinity }
    });

    assert.equal(account.authSalt, undefined);
    assert.equal(account.passwordHash, undefined);
    assert.equal(account.pinHash, undefined);
    assert.equal(account.pinHint, undefined);
    assert.equal(account.password, undefined);
    assert.equal(account.pin, undefined);
    assert.equal(account.authToken, undefined);
    assert.equal(account.preferences.pinHint, undefined);
    assert.equal(Object.getPrototypeOf(account.preferences), Object.prototype);
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal(account.channelBalances.cash, null);
    assert.equal(account.studentId, 'student-1');
});

test('record IDs are deterministic and do not expose the verified email', () => {
    const first = createRecordId('Owner@Example.com', 'student-1');
    const same = createRecordId('owner@example.com', 'student-1');
    const other = createRecordId('owner@example.com', 'student-2');

    assert.match(first, /^[a-f0-9]{64}$/);
    assert.equal(first, same);
    assert.notEqual(first, other);
    assert.equal(first.includes('owner@example.com'), false);
});

test('metadata computes balances and only includes non-secret analytics', () => {
    const metadata = buildMetadata({
        studentId: 'student-1',
        name: 'Student',
        contact: 'student@example.com',
        settings: { currency: 'CDF' },
        channelBalances: { cash: 100, wallet: 25 },
        matelas: { balance: 50 },
        entries: [
            { amount: 10, type: 'depense', day: 1 },
            { amount: 5, type: 'entree', day: 2 },
            { amount: 1, type: 'depense', day: 2 }
        ],
        syncQueue: [{ syncKey: 'one' }],
        pinHint: '1234'
    }, 'a'.repeat(64), '2026-01-01T00:00:00.000Z', 'student-sync');

    assert.equal(metadata.balance, 175);
    assert.equal(metadata.currency, 'CDF');
    assert.equal(metadata.entryCount, 3);
    assert.deepEqual(metadata.transactionsByType, { depense: 2, entree: 1 });
    assert.deepEqual(metadata.transactionsByDay, { 1: 1, 2: 2 });
    assert.equal(metadata.pendingSyncCount, 1);
    assert.equal(metadata.pinHint, undefined);
});

test('snapshot deletion removes only the target key across all versions', async () => {
    const key = `accounts/${'a'.repeat(64)}/snapshot.json`;
    const pages = [
        {
            Versions: [{ Key: key, VersionId: 'v1' }, { Key: `${key}.other`, VersionId: 'sibling' }],
            DeleteMarkers: [{ Key: key, VersionId: 'marker' }],
            IsTruncated: true,
            NextKeyMarker: key,
            NextVersionIdMarker: 'marker'
        },
        {
            Versions: [{ Key: key, VersionId: 'v2' }],
            DeleteMarkers: [],
            IsTruncated: false
        }
    ];
    const deleted = [];
    const s3 = {
        async send(request) {
            if (request.name === 'list') return pages.shift();
            deleted.push(...request.input.Delete.Objects);
            return {};
        }
    };
    const commands = {
        ListObjectVersionsCommand: command('list'),
        DeleteObjectsCommand: command('delete')
    };

    await purgeObjectVersions(s3, 'data-bucket', key, commands);
    assert.deepEqual(deleted, [
        { Key: key, VersionId: 'v1' },
        { Key: key, VersionId: 'marker' },
        { Key: key, VersionId: 'v2' }
    ]);
});

function command(name) {
    return class {
        constructor(input) {
            this.name = name;
            this.input = input;
        }
    };
}
