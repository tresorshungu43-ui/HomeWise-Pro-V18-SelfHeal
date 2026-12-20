/* ==========================================================================
   HOMEWISE — COUCHE PERSISTANCE & SÉCURITÉ (assets/js/storage.js)
   ========================================================================== */

(function (global) {
    'use strict';

    const STORAGE_KEY = 'homewise_full_prototype_v17';
    const IDB_NAME = 'HomeWiseStorageDB';
    const IDB_VERSION = 1;
    const IDB_STORE = 'state';

    function openIdb() {
        return new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) {
                reject(new Error('IndexedDB indisponible'));
                return;
            }
            const req = indexedDB.open(IDB_NAME, IDB_VERSION);
            req.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE, { keyPath: 'id' });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('Erreur ouverture IndexedDB'));
        });
    }

    async function idbGetRoot() {
        try {
            const db = await openIdb();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(IDB_STORE, 'readonly');
                const store = tx.objectStore(IDB_STORE);
                const getReq = store.get('root_state');
                getReq.onsuccess = () => resolve(getReq.result ? getReq.result.data : null);
                getReq.onerror = () => reject(getReq.error);
            });
        } catch (_) {
            return null;
        }
    }

    async function idbSetRoot(data) {
        try {
            const db = await openIdb();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(IDB_STORE, 'readwrite');
                const store = tx.objectStore(IDB_STORE);
                const putReq = store.put({ id: 'root_state', data, updatedAt: Date.now() });
                putReq.onsuccess = () => resolve();
                putReq.onerror = () => reject(putReq.error);
            });
        } catch (_) {}
    }

    function generateUuid() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            return window.crypto.randomUUID();
        }
        return 'hw-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    function generateSalt() {
        if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
            const arr = new Uint8Array(8);
            window.crypto.getRandomValues(arr);
            return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
        }
        return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    }

    function fallbackHashHex(input) {
        let h1 = 0x811c9dc5;
        let h2 = 0x01000193;
        for (let i = 0; i < input.length; i++) {
            const c = input.charCodeAt(i);
            h1 ^= c;
            h1 = Math.imul(h1, 0x01000193);
            h2 ^= (c + i);
            h2 = Math.imul(h2, 0x85ebca6b);
        }
        return 'fnv1a:' + (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
    }

    async function hashSecret(secret, salt) {
        const payload = `${String(salt || '')}:${String(secret || '')}`;
        try {
            if (window.crypto && window.crypto.subtle && typeof TextEncoder !== 'undefined') {
                const data = new TextEncoder().encode(payload);
                const digest = await window.crypto.subtle.digest('SHA-256', data);
                const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
                return `sha256:${hex}`;
            }
        } catch (_) {}
        return fallbackHashHex(payload);
    }

    async function verifySecret(secret, salt, expectedHash) {
        if (!secret || !expectedHash) return false;
        return (await hashSecret(secret, salt || '')) === expectedHash;
    }

    function saveToLocalAndIdb(rootState) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(rootState));
        } catch (_) {}
        idbSetRoot(rootState);
        return true;
    }

    function loadFromLocalSync(fallbackFactory, normalizer) {
        const fallback = fallbackFactory();
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return fallback;
            return normalizer(JSON.parse(raw), fallback);
        } catch (_) {
            return fallback;
        }
    }

    async function loadFromIdbOrLocal(fallbackFactory, normalizer) {
        const fallback = fallbackFactory();
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
                const localData = normalizer(JSON.parse(raw), fallback);
                if (localData !== fallback) return localData;
            }
        } catch (_) {}

        const idbData = await idbGetRoot();
        if (idbData) {
            return normalizer(idbData, fallback);
        }
        return fallback;
    }

    global.HomeWiseStorage = {
        STORAGE_KEY,
        generateUuid,
        generateSalt,
        fallbackHashHex,
        hashSecret,
        verifySecret,
        saveToLocalAndIdb,
        loadFromLocalSync,
        loadFromIdbOrLocal
    };
})(window);
