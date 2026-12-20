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

test('phone contact normalization ignores formatting and a leading plus', () => {
    assert.equal(Storage.normalizeContact('+243 (81) 420-1190'), '243814201190');
    assert.equal(Storage.normalizeContact(' +243 81 420 1190 '), '243814201190');
    assert.equal(Storage.normalizeContact('Student@Example.COM'), 'student@example.com');
});

test('secret verification accepts current SHA-256 and existing FNV hashes', async () => {
    const currentHash = await Storage.hashSecret('Secret2026!', 'current-salt');
    const legacyHash = Storage.fallbackHashHex('legacy-salt:2468');

    assert.equal(await Storage.verifySecret('Secret2026!', 'current-salt', currentHash), true);
    assert.equal(await Storage.verifySecret('wrong', 'current-salt', currentHash), false);
    assert.equal(await Storage.verifySecret('2468', 'legacy-salt', legacyHash), true);
    assert.equal(await Storage.verifySecret('0000', 'legacy-salt', legacyHash), false);
});

test('offline login checks every account sharing a display name', async () => {
    const accounts = {
        first: {
            studentId: 'first',
            name: 'Alex M.',
            contact: 'first@example.com',
            authSalt: 'first-salt',
            passwordHash: Storage.fallbackHashHex('first-salt:first-password'),
            pinHash: Storage.fallbackHashHex('first-salt:1111')
        },
        second: {
            studentId: 'second',
            name: 'Alex M.',
            contact: 'second@example.com',
            authSalt: 'second-salt',
            passwordHash: await Storage.hashSecret('second-password', 'second-salt'),
            pinHash: await Storage.hashSecret('2222', 'second-salt')
        }
    };

    const matches = await Storage.findAccountsBySecret(accounts, 'alex m.', 'second-password', 'passwordHash');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].studentId, 'second');
});

test('release reset clears HomeWise browser data once and preserves other origins data', async () => {
    const makeStorage = (entries) => {
        const values = new Map(Object.entries(entries));
        return {
            get length() { return values.size; },
            key(index) { return [...values.keys()][index] || null; },
            getItem(key) { return values.has(key) ? values.get(key) : null; },
            setItem(key, value) { values.set(key, String(value)); },
            removeItem(key) { values.delete(key); }
        };
    };
    browser.localStorage = makeStorage({
        homewise_full_prototype_v17: 'old-account-data',
        'other-app-setting': 'preserve'
    });
    browser.sessionStorage = makeStorage({ homewise_api_token: 'old-token' });
    let deleteRequests = 0;
    let deleteRequest;
    browser.indexedDB = {
        deleteDatabase(name) {
            deleteRequests++;
            assert.equal(name, 'HomeWiseStorageDB');
            deleteRequest = {};
            return deleteRequest;
        }
    };

    const reset = Storage.resetForRelease('release-test-v1');
    assert.equal(browser.localStorage.getItem('homewise_full_prototype_v17'), null);
    assert.equal(browser.sessionStorage.getItem('homewise_api_token'), null);
    deleteRequest.onsuccess();
    await reset;

    assert.equal(browser.localStorage.getItem('other-app-setting'), 'preserve');
    assert.equal(browser.localStorage.getItem('homewise.release-reset'), 'release-test-v1');
    await Storage.resetForRelease('release-test-v1');
    assert.equal(deleteRequests, 1);
});
