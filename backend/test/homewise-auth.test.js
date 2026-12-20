'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');

const storageSource = fs.readFileSync(
    path.join(__dirname, '../../assets/js/storage.js'),
    'utf8'
);
const browser = { crypto: webcrypto };
vm.runInNewContext(storageSource, {
    window: browser,
    TextEncoder,
    Uint8Array
});
const Storage = browser.HomeWiseStorage;

test('phone contact matching ignores formatting and an optional plus sign', () => {
    const accounts = {
        first: { studentId: 'first', contact: '+243 81 420 1190', name: 'Student One' }
    };

    assert.equal(Storage.normalizeContact('081-420-1190'), '0814201190');
    assert.equal(Storage.findAccountsByIdentifier(accounts, '+243-81-420-1190').length, 1);
    assert.equal(Storage.findAccountsByIdentifier(accounts, ' +243 81 420 1190 ').length, 1);
});

test('credential matching selects the correct same-name account and preserves legacy PIN hashes', async () => {
    const accounts = {
        first: {
            studentId: 'first',
            name: 'Alex M.',
            contact: 'first@example.com',
            authSalt: 'first-salt',
            pinHash: await Storage.hashSecret('1111', 'first-salt')
        },
        second: {
            studentId: 'second',
            name: 'Alex M.',
            contact: 'second@example.com',
            authSalt: 'second-salt',
            pinHash: Storage.fallbackHashHex('second-salt:2222')
        }
    };

    const matched = await Storage.findAccountsBySecret(accounts, 'alex m.', '2222', 'pinHash');
    const rejected = await Storage.findAccountsBySecret(accounts, 'alex m.', '9999', 'pinHash');
    assert.equal(matched.length, 1);
    assert.equal(matched[0].studentId, 'second');
    assert.equal(rejected.length, 0);
});
