
/* ==========================================================================
   HOMEWISE — PERSISTANCE ET SÉCURITÉ
   Fichier : assets/js/storage.js

   Fonctions :
   - Sauvegarde locale et IndexedDB
   - Récupération des données
   - Hachage sécurisé PBKDF2
   - Compatibilité avec les anciens comptes
   - Gestion des erreurs de stockage
   - Recherche des comptes par identifiant
   ========================================================================== */

(function (global) {
    'use strict';

    const STORAGE_KEY = 'homewise_full_prototype_v17';
    const IDB_NAME = 'HomeWiseStorageDB';
    const IDB_STORE = 'state';
    const IDB_VERSION = 1;

    const PBKDF2_ITERATIONS = 310000;
    const PBKDF2_HASH_LENGTH = 256;

    let idbWriteQueue = Promise.resolve();
    let lastPersistenceError = null;

    /* ================================================================
       1. OUTILS GÉNÉRAUX
       ================================================================ */

    function getCrypto() {
        if (!global.crypto) return null;
        return global.crypto;
    }

    function generateUuid() {
        const cryptoApi = getCrypto();

        if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
            return cryptoApi.randomUUID();
        }

        if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
            const bytes = cryptoApi.getRandomValues(new Uint8Array(16));

            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;

            const hex = Array.from(bytes, b =>
                b.toString(16).padStart(2, '0')
            ).join('');

            return [
                hex.slice(0, 8),
                hex.slice(8, 12),
                hex.slice(12, 16),
                hex.slice(16, 20),
                hex.slice(20)
            ].join('-');
        }

        // Identifiant non destiné à protéger un secret.
        return 'hw-' + Date.now().toString(36) + '-' +
            Math.random().toString(36).slice(2, 12);
    }

    function generateSalt() {
        const cryptoApi = getCrypto();

        if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
            throw new Error(
                'Génération sécurisée impossible : Web Crypto indisponible. ' +
                'Utilisez HTTPS ou localhost.'
            );
        }

        const bytes = cryptoApi.getRandomValues(new Uint8Array(16));

        return Array.from(bytes, b =>
            b.toString(16).padStart(2, '0')
        ).join('');
    }

    function fallbackHashHex(input) {
        const str = String(input || '');

        let h1 = 0x811c9dc5;
        let h2 = 0x01000193;

        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);

            h1 = Math.imul(h1 ^ c, 0x01000193);
            h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
        }

        return 'fnv1a:' +
            (h1 >>> 0).toString(16).padStart(8, '0') +
            (h2 >>> 0).toString(36).padStart(8, '0');
    }

    function timingSafeEqualString(a, b) {
        a = String(a || '');
        b = String(b || '');

        let diff = a.length ^ b.length;
        const maxLength = Math.max(a.length, b.length);

        for (let i = 0; i < maxLength; i++) {
            diff |= (a.charCodeAt(i) || 0) ^
                (b.charCodeAt(i) || 0);
        }

        return diff === 0;
    }

    /* ================================================================
       2. HACHAGE DES SECRETS
       ================================================================ */

    async function hashSecret(secret, salt) {
        if (typeof secret !== 'string' || !secret) {
            throw new Error('Le secret à protéger est invalide.');
        }

        if (typeof salt !== 'string' || !salt) {
            throw new Error('Le sel de sécurité est invalide.');
        }

        const cryptoApi = getCrypto();

        if (
            !cryptoApi ||
            !cryptoApi.subtle ||
            typeof TextEncoder === 'undefined'
        ) {
            throw new Error(
                'Web Crypto indisponible. Utilisez HTTPS ou localhost. ' +
                'Aucune empreinte de secours non sécurisée ne sera créée.'
            );
        }

        try {
            const encoder = new TextEncoder();

            const keyMaterial = await cryptoApi.subtle.importKey(
                'raw',
                encoder.encode(secret),
                'PBKDF2',
                false,
                ['deriveBits']
            );

            const derivedBits = await cryptoApi.subtle.deriveBits(
                {
                    name: 'PBKDF2',
                    salt: encoder.encode(salt),
                    iterations: PBKDF2_ITERATIONS,
                    hash: 'SHA-256'
                },
                keyMaterial,
                PBKDF2_HASH_LENGTH
            );

            const digest = Array.from(
                new Uint8Array(derivedBits),
                b => b.toString(16).padStart(2, '0')
            ).join('');

            return 'pbkdf2-sha256$' +
                PBKDF2_ITERATIONS + '$' + digest;

        } catch (error) {
            console.error('[HomeWise] Erreur de hachage :', error);

            throw new Error(
                'Impossible de protéger le secret avec Web Crypto.'
            );
        }
    }

    async function verifySecret(secret, salt, expectedHash) {
        if (
            typeof secret !== 'string' ||
            !secret ||
            typeof expectedHash !== 'string' ||
            !expectedHash
        ) {
            return false;
        }

        try {
            // Nouveau format PBKDF2.
            if (expectedHash.startsWith('pbkdf2-sha256$')) {
                const parts = expectedHash.split('$');

                if (parts.length !== 3) return false;

                const iterations = Number(parts[1]);
                const expectedDigest = parts[2];

                if (
                    !Number.isInteger(iterations) ||
                    iterations < 100000 ||
                    iterations > 2000000 ||
                    !/^[a-f0-9]{64}$/i.test(expectedDigest)
                ) {
                    return false;
                }

                const cryptoApi = getCrypto();

                if (
                    !cryptoApi ||
                    !cryptoApi.subtle ||
                    typeof TextEncoder === 'undefined'
                ) {
                    return false;
                }

                const encoder = new TextEncoder();

                const keyMaterial = await cryptoApi.subtle.importKey(
                    'raw',
                    encoder.encode(secret),
                    'PBKDF2',
                    false,
                    ['deriveBits']
                );

                const derivedBits = await cryptoApi.subtle.deriveBits(
                    {
                        name: 'PBKDF2',
                        salt: encoder.encode(String(salt || '')),
                        iterations,
                        hash: 'SHA-256'
                    },
                    keyMaterial,
                    PBKDF2_HASH_LENGTH
                );

                const computed = Array.from(
                    new Uint8Array(derivedBits),
                    b => b.toString(16).padStart(2, '0')
                ).join('');

                return timingSafeEqualString(
                    computed,
                    expectedDigest.toLowerCase()
                );
            }

            // Ancien format SHA-256 : compatibilité.
            if (expectedHash.startsWith('sha256:')) {
                const cryptoApi = getCrypto();

                if (
                    !cryptoApi ||
                    !cryptoApi.subtle ||
                    typeof TextEncoder === 'undefined'
                ) {
                    return false;
                }

                const payload =
                    String(salt || '') + ':' + secret;

                const digest = await cryptoApi.subtle.digest(
                    'SHA-256',
                    new TextEncoder().encode(payload)
                );

                const computed = 'sha256:' +
                    Array.from(
                        new Uint8Array(digest),
                        b => b.toString(16).padStart(2, '0')
                    ).join('');

                return timingSafeEqualString(computed, expectedHash);
            }

            // Ancien format FNV : uniquement pour les comptes existants.
            if (expectedHash.startsWith('fnv1a:')) {
                const computed = fallbackHashHex(
                    String(salt || '') + ':' + secret
                );

                return timingSafeEqualString(computed, expectedHash);
            }

            return false;

        } catch (error) {
            console.error('[HomeWise] Vérification du secret impossible :', error);
            return false;
        }
    }

    /* ================================================================
       3. GESTION DES CONTACTS ET IDENTIFIANTS
       ================================================================ */

    function normalizeContact(value) {
        const text = String(value || '').trim().toLowerCase();

        if (!/^\+?[\d\s\-().]{6,20}$/.test(text)) {
            return text;
        }

        const digits = text.replace(/\D/g, '');

        return digits.startsWith('0')
            ? '243' + digits.slice(1)
            : digits;
    }

    function findAccountsByIdentifier(accounts, identifier) {
        const wanted = String(identifier || '').trim().toLowerCase();

        if (!wanted) return [];

        const contact = normalizeContact(wanted);

        return Object.values(accounts || {}).filter(account => {
            if (!account || typeof account !== 'object') {
                return false;
            }

            const accountContact = normalizeContact(account.contact);

            return (
                (contact && accountContact === contact) ||
                String(account.matricule || '').trim().toLowerCase() === wanted ||
                String(account.name || '').trim().toLowerCase() === wanted
            );
        });
    }

    /* ================================================================
       4. INDEXEDDB
       ================================================================ */

    function openIdb() {
        return new Promise((resolve, reject) => {
            const idb = global.indexedDB;

            if (!idb) {
                reject(new Error('IndexedDB indisponible.'));
                return;
            }

            let request;

            try {
                request = idb.open(IDB_NAME, IDB_VERSION);
            } catch (error) {
                reject(error);
                return;
            }

            let blocked = false;

            request.onupgradeneeded = () => {
                const db = request.result;

                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE, {
                        keyPath: 'id'
                    });
                }
            };

            request.onblocked = () => {
                blocked = true;

                reject(
                    new Error(
                        'Ouverture IndexedDB bloquée par un autre onglet.'
                    )
                );
            };

            request.onerror = () => {
                reject(
                    request.error ||
                    new Error('Erreur ouverture IndexedDB.')
                );
            };

            request.onsuccess = () => {
                const db = request.result;

                if (blocked) {
                    db.close();
                    return;
                }

                db.onversionchange = () => db.close();

                resolve(db);
            };
        });
    }

    function withStore(mode, action) {
        return openIdb().then(db => {
            return new Promise((resolve, reject) => {
                let transaction;
                let request;
                let requestResult;

                try {
                    transaction = db.transaction(IDB_STORE, mode);

                    request = action(
                        transaction.objectStore(IDB_STORE)
                    );

                    if (request && 'result' in request) {
                        request.onsuccess = () => {
                            requestResult = request.result;
                        };

                        request.onerror = () => {
                            reject(
                                request.error ||
                                new Error('Erreur de requête IndexedDB.')
                            );
                        };
                    }

                    transaction.oncomplete = () => {
                        resolve(requestResult);
                    };

                    transaction.onabort = () => {
                        reject(
                            transaction.error ||
                            new Error('Transaction IndexedDB annulée.')
                        );
                    };

                    transaction.onerror = () => {
                        reject(
                            transaction.error ||
                            new Error('Erreur transaction IndexedDB.')
                        );
                    };

                } catch (error) {
                    reject(error);
                }
            }).finally(() => {
                db.close();
            });
        });
    }

    /* ================================================================
       5. SAUVEGARDE LOCALE
       ================================================================ */

    function readLocalRecord(fallback, normalizer) {
        let raw;

        try {
            raw = global.localStorage.getItem(STORAGE_KEY);

            if (!raw) {
                return {
                    found: false,
                    valid: false,
                    value: fallback
                };
            }

            const parsed = JSON.parse(raw);

            const value = typeof normalizer === 'function'
                ? normalizer(parsed, fallback)
                : parsed;

            if (value === null || typeof value !== 'object') {
                throw new Error('Structure locale invalide.');
            }

            return {
                found: true,
                valid: true,
                value
            };

        } catch (error) {
            if (raw) {
                try {
                    global.localStorage.setItem(
                        STORAGE_KEY + '_illisible',
                        raw
                    );
                } catch (_) {
                    console.warn(
                        '[HomeWise] Impossible de conserver la sauvegarde illisible.'
                    );
                }
            }

            console.warn(
                '[HomeWise] Lecture locale impossible :',
                error
            );

            return {
                found: Boolean(raw),
                valid: false,
                value: fallback
            };
        }
    }

    function readLocal(fallback, normalizer) {
        return readLocalRecord(fallback, normalizer).value;
    }

    function cloneSnapshot(rootState) {
        const serialized = JSON.stringify(rootState);

        if (typeof serialized !== 'string') {
            throw new Error('État HomeWise impossible à sérialiser.');
        }

        return {
            serialized,
            snapshot: JSON.parse(serialized)
        };
    }

    function saveToLocalAndIdb(rootState) {
        let localOk = false;
        let snapshot;

        try {
            const cloned = cloneSnapshot(rootState);

            snapshot = cloned.snapshot;

            try {
                global.localStorage.setItem(
                    STORAGE_KEY,
                    cloned.serialized
                );

                localOk = true;

            } catch (error) {
                lastPersistenceError = error;

                console.warn(
                    '[HomeWise] Sauvegarde locale impossible :',
                    error
                );
            }

        } catch (error) {
            lastPersistenceError = error;

            console.error(
                '[HomeWise] État impossible à sauvegarder :',
                error
            );

            return false;
        }

        // Les écritures IndexedDB sont mises en file d'attente.
        // Cela évite que plusieurs sauvegardes se terminent dans le désordre.
        idbWriteQueue = idbWriteQueue
            .catch(() => {})
            .then(() => {
                return withStore('readwrite', store => {
                    return store.put({
                        id: 'root_state',
                        data: snapshot,
                        updatedAt: Date.now()
                    });
                });
            });

        idbWriteQueue.catch(error => {
            lastPersistenceError = error;

            console.warn(
                '[HomeWise] Sauvegarde IndexedDB impossible :',
                error
            );
        });

        // Compatibilité : l'ancien app.js attend un booléen.
        // true signifie que localStorage a fonctionné,
        // pas que les deux sauvegardes sont confirmées.
        return localOk;
    }

    async function flushPendingWrites() {
        try {
            await idbWriteQueue;

            if (lastPersistenceError) {
                return {
                    success: false,
                    error: lastPersistenceError.message
                };
            }

            return {
                success: true,
                error: null
            };

        } catch (error) {
            lastPersistenceError = error;

            return {
                success: false,
                error: error.message
            };
        }
    }

    async function saveToLocalAndIdbAsync(rootState) {
        const localOk = saveToLocalAndIdb(rootState);
        const idbResult = await flushPendingWrites();

        return {
            localOk,
            idbOk: idbResult.success,
            success: localOk || idbResult.success,
            error: idbResult.error
        };
    }

    function getLastPersistenceError() {
        return lastPersistenceError
            ? lastPersistenceError.message
            : null;
    }

    /* ================================================================
       6. CHARGEMENT DES DONNÉES
       ================================================================ */

    function loadFromLocalSync(fallbackFactory, normalizer) {
        const fallback = fallbackFactory
            ? fallbackFactory()
            : {};

        return readLocal(fallback, normalizer);
    }

    async function loadFromIdbOrLocal(fallbackFactory, normalizer) {
        const fallback = fallbackFactory
            ? fallbackFactory()
            : {};

        const localRecord = readLocalRecord(
            fallback,
            normalizer
        );

        // Une sauvegarde locale valide est prioritaire.
        // Les écritures locales sont synchrones dans le fonctionnement actuel.
        if (localRecord.valid) {
            return localRecord.value;
        }

        try {
            const record = await withStore(
                'readonly',
                store => store.get('root_state')
            );

            if (record && record.data) {
                const restored = typeof normalizer === 'function'
                    ? normalizer(record.data, fallback)
                    : record.data;

                if (
                    restored === null ||
                    typeof restored !== 'object'
                ) {
                    throw new Error(
                        'Structure IndexedDB invalide.'
                    );
                }

                return restored;
            }

        } catch (error) {
            console.warn(
                '[HomeWise] Récupération IndexedDB impossible :',
                error
            );
        }

        return fallback;
    }

    /* ================================================================
       7. PROTECTION CONTRE LES RÉINITIALISATIONS ACCIDENTELLES
       ================================================================ */

    function resetForRelease() {
        // Une mise à jour ne doit jamais effacer automatiquement
        // les données d'un utilisateur.
        return false;
    }

    /* ================================================================
       8. API PUBLIQUE
       ================================================================ */

    global.HomeWiseStorage = {
        STORAGE_KEY,

        generateUuid,
        generateSalt,

        fallbackHashHex,
        hashSecret,
        verifySecret,

        normalizeContact,
        findAccountsByIdentifier,

        resetForRelease,

        saveToLocalAndIdb,
        saveToLocalAndIdbAsync,
        flushPendingWrites,
        getLastPersistenceError,

        loadFromLocalSync,
        loadFromIdbOrLocal
    };

})(typeof window !== 'undefined' ? window : this);
