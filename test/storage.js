/* ==========================================================================
   HOMEWISE — MODULE DE STOCKAGE (assets/js/storage.js)
   Stockage local + IndexedDB + compatibilité file://
   --------------------------------------------------------------------------
   IMPORTANT :
   - Compatible avec l'ouverture directe en file:// pour tester le prototype.
   - Utilise PBKDF2-SHA256 lorsque Web Crypto est disponible.
   - Utilise un hash de secours uniquement en mode prototype local.
   - Ne supprime pas les données déjà enregistrées.
   ========================================================================== */

(function (global) {
    'use strict';

    const STORAGE_KEY = 'homewise_full_prototype_v17';
    const DB_NAME = 'HomeWiseStorageDB';
    const DB_VERSION = 1;
    const STORE_NAME = 'state';

    const PBKDF2_ITERATIONS = 310000;
    const HASH_PREFIX = 'pbkdf2-sha256:';

    let databasePromise = null;
    let pendingWrites = Promise.resolve();
    let lastPersistenceError = null;

    /* ======================================================================
       OUTILS DE BASE
       ====================================================================== */

    function getCrypto() {
        try {
            return global.crypto || null;
        } catch (_) {
            return null;
        }
    }

    function getSubtleCrypto() {
        const cryptoObject = getCrypto();

        if (cryptoObject && cryptoObject.subtle) {
            return cryptoObject.subtle;
        }

        return null;
    }

    function safeLocalStorage() {
        try {
            return global.localStorage || null;
        } catch (_) {
            return null;
        }
    }

    function safeIndexedDB() {
        try {
            return global.indexedDB || null;
        } catch (_) {
            return null;
        }
    }

    function cloneData(value) {
        if (typeof global.structuredClone === 'function') {
            try {
                return global.structuredClone(value);
            } catch (_) {}
        }

        return JSON.parse(JSON.stringify(value));
    }

    function safeParse(value, fallback) {
        try {
            const parsed = JSON.parse(value);
            return parsed === null || parsed === undefined ? fallback : parsed;
        } catch (_) {
            return fallback;
        }
    }

    function bytesToHex(bytes) {
        return Array.from(bytes)
            .map(byte => byte.toString(16).padStart(2, '0'))
            .join('');
    }

    function hexToBytes(hex) {
        const clean = String(hex || '').replace(/[^0-9a-f]/gi, '');

        if (!clean || clean.length % 2 !== 0) {
            return new Uint8Array(0);
        }

        const bytes = new Uint8Array(clean.length / 2);

        for (let i = 0; i < clean.length; i += 2) {
            bytes[i / 2] = parseInt(clean.slice(i, i + 2), 16);
        }

        return bytes;
    }

    function constantTimeEqual(a, b) {
        const left = String(a ?? '');
        const right = String(b ?? '');

        if (left.length !== right.length) return false;

        let result = 0;

        for (let i = 0; i < left.length; i++) {
            result |= left.charCodeAt(i) ^ right.charCodeAt(i);
        }

        return result === 0;
    }

    /* ======================================================================
       IDENTIFIANTS
       ====================================================================== */

    function generateUuid() {
        const cryptoObject = getCrypto();

        if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
            try {
                return cryptoObject.randomUUID();
            } catch (_) {}
        }

        if (cryptoObject && typeof cryptoObject.getRandomValues === 'function') {
            try {
                const bytes = new Uint8Array(16);
                cryptoObject.getRandomValues(bytes);

                bytes[6] = (bytes[6] & 0x0f) | 0x40;
                bytes[8] = (bytes[8] & 0x3f) | 0x80;

                const hex = bytesToHex(bytes);

                return [
                    hex.slice(0, 8),
                    hex.slice(8, 12),
                    hex.slice(12, 16),
                    hex.slice(16, 20),
                    hex.slice(20)
                ].join('-');
            } catch (_) {}
        }

        // Secours pour le prototype ouvert en file://.
        return 'local-' +
            Date.now().toString(36) + '-' +
            Math.random().toString(36).slice(2) + '-' +
            Math.random().toString(36).slice(2);
    }

    function generateSalt() {
        const cryptoObject = getCrypto();

        if (cryptoObject && typeof cryptoObject.getRandomValues === 'function') {
            try {
                const bytes = new Uint8Array(16);
                cryptoObject.getRandomValues(bytes);
                return bytesToHex(bytes);
            } catch (_) {}
        }

        /*
         * Fallback de compatibilité file://.
         * Ce sel n'est pas adapté à une application en production.
         */
        return 'local-' +
            Date.now().toString(36) + '-' +
            Math.random().toString(36).slice(2) +
            Math.random().toString(36).slice(2);
    }

    /* ======================================================================
       HASH DE SECOURS — PROTOTYPE UNIQUEMENT
       ====================================================================== */

    function fallbackHashHex(value) {
        const input = String(value ?? '');

        // FNV-1a 32 bits : compatibilité avec les anciens comptes.
        let hash = 0x811c9dc5;

        for (let i = 0; i < input.length; i++) {
            hash ^= input.charCodeAt(i);

            hash = Math.imul(hash, 0x01000193);
        }

        return 'fnv1a:' + (hash >>> 0).toString(16).padStart(8, '0');
    }

    /* ======================================================================
       HASHAGE DES MOTS DE PASSE ET DES PIN
       ====================================================================== */

    async function hashSecret(secret, salt) {
        const rawSecret = String(secret ?? '');
        const rawSalt = String(salt ?? '');

        if (!rawSecret) {
            throw new Error('Le secret à protéger est vide.');
        }

        if (!rawSalt) {
            throw new Error('Le sel de sécurité est manquant.');
        }

        const subtle = getSubtleCrypto();

        /*
         * Mode sécurisé lorsque Web Crypto est disponible.
         * Fonctionne normalement en HTTPS et sur localhost.
         */
        if (subtle) {
            try {
                const encoder = new TextEncoder();

                const keyMaterial = await subtle.importKey(
                    'raw',
                    encoder.encode(rawSecret),
                    'PBKDF2',
                    false,
                    ['deriveBits']
                );

                const derivedBits = await subtle.deriveBits(
                    {
                        name: 'PBKDF2',
                        salt: encoder.encode(rawSalt),
                        iterations: PBKDF2_ITERATIONS,
                        hash: 'SHA-256'
                    },
                    keyMaterial,
                    256
                );

                const hash = bytesToHex(new Uint8Array(derivedBits));

                return HASH_PREFIX + PBKDF2_ITERATIONS + ':' + hash;
            } catch (error) {
                console.warn(
                    '[HomeWise] PBKDF2 indisponible, utilisation du mode prototype.',
                    error
                );
            }
        }

        /*
         * Compatibilité avec file://.
         * Ce hash FNV n'est PAS sécurisé pour protéger de vrais mots de passe.
         */
        console.warn(
            '[HomeWise] Mode prototype local : hash de secours activé. ' +
            'Utilise HTTPS ou localhost avant toute mise en production.'
        );

        return fallbackHashHex(rawSalt + ':' + rawSecret);
    }

    async function verifySecret(secret, salt, storedHash) {
        const rawSecret = String(secret ?? '');
        const rawSalt = String(salt ?? '');
        const savedHash = String(storedHash ?? '');

        if (!rawSecret || !rawSalt || !savedHash) {
            return false;
        }

        /*
         * Nouveau format PBKDF2.
         */
        if (savedHash.startsWith(HASH_PREFIX)) {
            const subtle = getSubtleCrypto();

            if (!subtle) {
                console.warn(
                    '[HomeWise] Web Crypto indisponible : ' +
                    'impossible de vérifier ce hash PBKDF2 avec file://.'
                );
                return false;
            }

            try {
                const parts = savedHash.split(':');

                const iterations = Number(parts[1]);
                const expectedHash = parts[2];

                if (
                    !Number.isInteger(iterations) ||
                    iterations < 10000 ||
                    !expectedHash
                ) {
                    return false;
                }

                const encoder = new TextEncoder();

                const keyMaterial = await subtle.importKey(
                    'raw',
                    encoder.encode(rawSecret),
                    'PBKDF2',
                    false,
                    ['deriveBits']
                );

                const derivedBits = await subtle.deriveBits(
                    {
                        name: 'PBKDF2',
                        salt: encoder.encode(rawSalt),
                        iterations,
                        hash: 'SHA-256'
                    },
                    keyMaterial,
                    256
                );

                const calculatedHash = bytesToHex(
                    new Uint8Array(derivedBits)
                );

                return constantTimeEqual(calculatedHash, expectedHash);
            } catch (error) {
                console.error('[HomeWise] Vérification PBKDF2 impossible :', error);
                return false;
            }
        }

        /*
         * Ancien format SHA-256.
         */
        if (savedHash.startsWith('sha256:')) {
            const subtle = getSubtleCrypto();

            if (!subtle) {
                console.warn(
                    '[HomeWise] Web Crypto indisponible : ' +
                    'ancien hash SHA-256 impossible à vérifier avec file://.'
                );
                return false;
            }

            try {
                const encoder = new TextEncoder();

                const digest = await subtle.digest(
                    'SHA-256',
                    encoder.encode(rawSalt + ':' + rawSecret)
                );

                const calculatedHash = bytesToHex(
                    new Uint8Array(digest)
                );

                return constantTimeEqual(
                    calculatedHash,
                    savedHash.slice(7)
                );
            } catch (_) {
                return false;
            }
        }

        /*
         * Ancien format FNV sans préfixe.
         */
        if (/^[0-9a-f]{8}$/i.test(savedHash)) {
            const oldHash = fallbackHashHex(rawSalt + ':' + rawSecret);

            return constantTimeEqual(
                oldHash.slice(7),
                savedHash
            );
        }

        /*
         * Format FNV utilisé par le prototype.
         */
        if (savedHash.startsWith('fnv1a:')) {
            const calculatedHash = fallbackHashHex(
                rawSalt + ':' + rawSecret
            );

            return constantTimeEqual(calculatedHash, savedHash);
        }

        return false;
    }

    /* ======================================================================
       NORMALISATION DES CONTACTS
       ====================================================================== */

    function normalizeContact(value) {
        const contact = String(value ?? '').trim();

        if (/^\+?[\d\s\-().]{6,20}$/.test(contact)) {
            return contact.replace(/[^\d+]/g, '');
        }

        return contact.toLowerCase();
    }

    function findAccountsByIdentifier(accounts, identifier) {
        const normalized = normalizeContact(identifier);

        if (!normalized || !accounts || typeof accounts !== 'object') {
            return [];
        }

        return Object.values(accounts).filter(account => {
            if (!account || typeof account !== 'object') {
                return false;
            }

            const contact = normalizeContact(account.contact);
            const matricule = normalizeContact(account.matricule);
            const studentId = normalizeContact(account.studentId);
            const accountId = normalizeContact(account.accountId);

            return (
                contact === normalized ||
                matricule === normalized ||
                studentId === normalized ||
                accountId === normalized
            );
        });
    }

    /* ======================================================================
       INDEXEDDB
       ====================================================================== */

    function openDatabase() {
        const idb = safeIndexedDB();

        if (!idb) {
            return Promise.resolve(null);
        }

        if (databasePromise) {
            return databasePromise;
        }

        databasePromise = new Promise(resolve => {
            let request;

            try {
                request = idb.open(DB_NAME, DB_VERSION);
            } catch (error) {
                console.error('[HomeWise] Ouverture IndexedDB impossible :', error);
                databasePromise = null;
                resolve(null);
                return;
            }

            request.onupgradeneeded = event => {
                const db = event.target.result;

                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, {
                        keyPath: 'id'
                    });
                }
            };

            request.onsuccess = event => {
                const db = event.target.result;

                db.onversionchange = () => {
                    db.close();
                    databasePromise = null;
                };

                resolve(db);
            };

            request.onerror = () => {
                console.error(
                    '[HomeWise] Erreur IndexedDB :',
                    request.error
                );

                databasePromise = null;
                resolve(null);
            };

            request.onblocked = () => {
                console.warn('[HomeWise] Ouverture IndexedDB bloquée.');
                databasePromise = null;
                resolve(null);
            };
        });

        return databasePromise;
    }

    async function readFromIndexedDB() {
        const db = await openDatabase();

        if (!db) return null;

        return new Promise(resolve => {
            try {
                const transaction = db.transaction(
                    STORE_NAME,
                    'readonly'
                );

                const store = transaction.objectStore(STORE_NAME);
                const request = store.get(STORAGE_KEY);

                request.onsuccess = () => {
                    const record = request.result;

                    resolve(
                        record && record.value !== undefined
                            ? record.value
                            : null
                    );
                };

                request.onerror = () => {
                    console.error(
                        '[HomeWise] Lecture IndexedDB impossible :',
                        request.error
                    );
                    resolve(null);
                };
            } catch (error) {
                console.error('[HomeWise] Lecture IndexedDB échouée :', error);
                resolve(null);
            }
        });
    }

    async function writeToIndexedDB(value) {
        const db = await openDatabase();

        if (!db) {
            return false;
        }

        return new Promise(resolve => {
            try {
                const transaction = db.transaction(
                    STORE_NAME,
                    'readwrite'
                );

                const store = transaction.objectStore(STORE_NAME);

                store.put({
                    id: STORAGE_KEY,
                    value: cloneData(value),
                    updatedAt: new Date().toISOString()
                });

                transaction.oncomplete = () => resolve(true);

                transaction.onerror = () => {
                    lastPersistenceError = transaction.error || new Error(
                        'Erreur de transaction IndexedDB.'
                    );

                    console.error(
                        '[HomeWise] Écriture IndexedDB impossible :',
                        lastPersistenceError
                    );

                    resolve(false);
                };

                transaction.onabort = () => {
                    lastPersistenceError = transaction.error || new Error(
                        'Transaction IndexedDB annulée.'
                    );

                    resolve(false);
                };
            } catch (error) {
                lastPersistenceError = error;

                console.error('[HomeWise] Écriture IndexedDB échouée :', error);

                resolve(false);
            }
        });
    }

    /* ======================================================================
       STOCKAGE LOCAL
       ====================================================================== */

    function saveToLocal(value) {
        const storage = safeLocalStorage();

        if (!storage) {
            return false;
        }

        try {
            const snapshot = JSON.stringify(value);

            storage.setItem(STORAGE_KEY, snapshot);

            return true;
        } catch (error) {
            lastPersistenceError = error;

            console.error(
                '[HomeWise] Écriture localStorage impossible :',
                error
            );

            return false;
        }
    }

    function loadFromLocal() {
        const storage = safeLocalStorage();

        if (!storage) return null;

        try {
            const raw = storage.getItem(STORAGE_KEY);

            if (!raw) return null;

            return safeParse(raw, null);
        } catch (error) {
            console.error(
                '[HomeWise] Lecture localStorage impossible :',
                error
            );

            return null;
        }
    }

    function loadFromLocalSync(createDefaultState, normalizeState) {
        const fallback = typeof createDefaultState === 'function'
            ? createDefaultState()
            : {};

        const localState = loadFromLocal();

        if (!localState || typeof localState !== 'object') {
            return fallback;
        }

        if (typeof normalizeState === 'function') {
            try {
                return normalizeState(localState, fallback) || fallback;
            } catch (error) {
                console.error(
                    '[HomeWise] Normalisation des données locales impossible :',
                    error
                );

                return fallback;
            }
        }

        return localState;
    }

    /* ======================================================================
       SAUVEGARDE SYNCHRONE — COMPATIBILITÉ AVEC APP.JS
       ====================================================================== */

    function saveToLocalAndIdb(value) {
        /*
         * La sauvegarde locale reste synchrone :
         * app.js attend un booléen et non une Promise.
         */
        const localOk = saveToLocal(value);

        /*
         * Les écritures IndexedDB sont mises en file pour éviter
         * que plusieurs sauvegardes se chevauchent.
         */
        const snapshot = cloneData(value);

        pendingWrites = pendingWrites
            .then(() => writeToIndexedDB(snapshot))
            .catch(error => {
                lastPersistenceError = error;
                console.error(
                    '[HomeWise] File de sauvegarde IndexedDB :',
                    error
                );

                return false;
            });

        return localOk;
    }

    /* ======================================================================
       CHARGEMENT ASYNCHRONE
       ====================================================================== */

    async function loadFromIdbOrLocal(createDefaultState, normalizeState) {
        const fallback = typeof createDefaultState === 'function'
            ? createDefaultState()
            : {};

        const localState = loadFromLocal();

        let idbState = null;

        try {
            idbState = await readFromIndexedDB();
        } catch (error) {
            console.error('[HomeWise] Chargement IndexedDB impossible :', error);
        }

        /*
         * On ne remplace pas automatiquement un état local existant
         * par un état IndexedDB absent.
         */
        const selectedState = localState || idbState || fallback;

        if (typeof normalizeState === 'function') {
            try {
                return normalizeState(selectedState, fallback) || fallback;
            } catch (error) {
                console.error(
                    '[HomeWise] Normalisation après chargement impossible :',
                    error
                );

                return fallback;
            }
        }

        return selectedState;
    }

    /* ======================================================================
       SAUVEGARDE ASYNCHRONE
       ====================================================================== */

    async function saveToLocalAndIdbAsync(value) {
        const snapshot = cloneData(value);

        const localOk = saveToLocal(snapshot);

        await pendingWrites;

        const idbOk = await writeToIndexedDB(snapshot);

        return {
            local: localOk,
            indexedDB: idbOk,
            success: localOk || idbOk
        };
    }

    async function flushPendingWrites() {
        try {
            await pendingWrites;
            return true;
        } catch (error) {
            lastPersistenceError = error;
            return false;
        }
    }

    function getLastPersistenceError() {
        return lastPersistenceError;
    }

    /* ======================================================================
       OUTILS DE MAINTENANCE
       ====================================================================== */

    async function resetForRelease(options = {}) {
        const clearLocal = options.clearLocal === true;
        const clearIndexedDB = options.clearIndexedDB === true;

        /*
         * Aucun effacement par défaut.
         * Il faut demander explicitement chaque suppression.
         */
        if (clearLocal) {
            const storage = safeLocalStorage();

            if (storage) {
                try {
                    storage.removeItem(STORAGE_KEY);
                } catch (error) {
                    console.error(
                        '[HomeWise] Suppression locale impossible :',
                        error
                    );
                }
            }
        }

        if (clearIndexedDB) {
            const idb = safeIndexedDB();

            if (idb) {
                await new Promise(resolve => {
                    try {
                        const request = idb.open(DB_NAME, DB_VERSION);

                        request.onsuccess = event => {
                            const db = event.target.result;

                            if (!db.objectStoreNames.contains(STORE_NAME)) {
                                db.close();
                                resolve(false);
                                return;
                            }

                            try {
                                const transaction = db.transaction(
                                    STORE_NAME,
                                    'readwrite'
                                );

                                transaction.objectStore(STORE_NAME).delete(
                                    STORAGE_KEY
                                );

                                transaction.oncomplete = () => {
                                    db.close();
                                    resolve(true);
                                };

                                transaction.onerror = () => {
                                    db.close();
                                    resolve(false);
                                };
                            } catch (_) {
                                db.close();
                                resolve(false);
                            }
                        };

                        request.onerror = () => resolve(false);
                    } catch (_) {
                        resolve(false);
                    }
                });
            }
        }

        return true;
    }

    /* ======================================================================
       API PUBLIQUE
       ====================================================================== */

    const HomeWiseStorage = {
        STORAGE_KEY,
        DB_NAME,
        DB_VERSION,

        generateUuid,
        generateSalt,

        fallbackHashHex,
        hashSecret,
        verifySecret,

        normalizeContact,
        findAccountsByIdentifier,

        loadFromLocal,
        loadFromLocalSync,
        loadFromIdbOrLocal,

        saveToLocal,
        saveToLocalAndIdb,
        saveToLocalAndIdbAsync,

        flushPendingWrites,
        getLastPersistenceError,

        resetForRelease
    };

    global.HomeWiseStorage = Object.freeze(HomeWiseStorage);

})(window);