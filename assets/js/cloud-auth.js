(function (global) {
    'use strict';

    const CONFIG_URL = './runtime-config.json';
    const SESSION_PREFIX = 'homewise.cloud.';
    const session = global.sessionStorage;
    let configPromise;
    const initialized = new Set();

    function sessionKey(role, suffix) {
        return `${SESSION_PREFIX}${role}.${suffix}`;
    }

    function base64Url(bytes) {
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }

    function decodeJwtClaims(token) {
        const encoded = token.split('.')[1];
        if (!encoded) throw new Error('Cloud sign-in returned an invalid identity token.');
        const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
        const binary = atob(padded);
        const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
        return JSON.parse(new TextDecoder().decode(bytes));
    }

    function randomValue(size) {
        const bytes = new Uint8Array(size);
        crypto.getRandomValues(bytes);
        return base64Url(bytes);
    }

    async function getConfig() {
        if (!configPromise) {
            configPromise = fetch(CONFIG_URL, { cache: 'no-store', credentials: 'same-origin' })
                .then((response) => {
                    if (!response.ok) throw new Error('AWS authentication is not configured for this deployment.');
                    return response.json();
                })
                .then((config) => {
                    if (!config.apiBaseUrl || !config.owner || !config.student) {
                        throw new Error('AWS runtime configuration is incomplete.');
                    }
                    return config;
                });
        }
        return configPromise;
    }

    function getRoleConfig(config, role) {
        const roleConfig = config[role];
        if (!roleConfig || !roleConfig.clientId || !roleConfig.hostedUiBaseUrl) {
            throw new Error(`The ${role} sign-in is not configured.`);
        }
        return roleConfig;
    }

    function getRedirectUri() {
        if (global.location.protocol !== 'https:' && global.location.hostname !== 'localhost') {
            throw new Error('Cloud sign-in requires HTTPS (or localhost during development).');
        }
        return `${global.location.origin}${global.location.pathname}`;
    }

    async function handleCallback(role, config) {
        const url = new URL(global.location.href);
        if (url.searchParams.has('error')) {
            const error = url.searchParams.get('error');
            global.history.replaceState(null, '', `${url.pathname}${url.hash}`);
            for (const suffix of ['state', 'verifier', 'nonce', 'resumeSync']) {
                session.removeItem(sessionKey(role, suffix));
            }
            throw new Error(error === 'access_denied' ? 'Cloud sign-in was cancelled.' : 'Cloud sign-in failed.');
        }
        const code = url.searchParams.get('code');
        if (!code) return;

        const savedState = session.getItem(sessionKey(role, 'state'));
        const verifier = session.getItem(sessionKey(role, 'verifier'));
        const nonce = session.getItem(sessionKey(role, 'nonce'));
        global.history.replaceState(null, '', `${url.pathname}${url.hash}`);
        if (!savedState || !verifier || !nonce || url.searchParams.get('state') !== savedState) {
            for (const suffix of ['state', 'verifier', 'nonce', 'resumeSync']) {
                session.removeItem(sessionKey(role, suffix));
            }
            throw new Error('Cloud sign-in could not be verified. Please sign in again.');
        }

        const roleConfig = getRoleConfig(config, role);
        const redirectUri = getRedirectUri();
        const body = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: roleConfig.clientId,
            code,
            redirect_uri: redirectUri,
            code_verifier: verifier
        });
        const response = await fetch(`${roleConfig.hostedUiBaseUrl}/oauth2/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            cache: 'no-store',
            credentials: 'omit'
        });
        if (!response.ok) throw new Error('Cloud sign-in could not be completed. Please try again.');
        const tokens = await response.json();
        if (!tokens.id_token || !tokens.refresh_token) {
            throw new Error('Cloud sign-in did not return the required session tokens.');
        }
        const claims = decodeJwtClaims(tokens.id_token);
        if (claims.nonce !== nonce || claims.token_use !== 'id') {
            throw new Error('Cloud sign-in token validation failed.');
        }

        session.setItem(sessionKey(role, 'idToken'), tokens.id_token);
        session.setItem(sessionKey(role, 'refreshToken'), tokens.refresh_token);
        session.setItem(sessionKey(role, 'expiresAt'), String(Date.now() + Number(tokens.expires_in || 3600) * 1000));
        if (session.getItem(sessionKey(role, 'resumeSync')) === '1') {
            session.setItem(sessionKey(role, 'syncReady'), '1');
        }
        for (const suffix of ['state', 'verifier', 'nonce']) session.removeItem(sessionKey(role, suffix));
    }

    async function initialize(role) {
        if (initialized.has(role)) return;
        const config = await getConfig();
        await handleCallback(role, config);
        initialized.add(role);
    }

    async function startLogin(role, options) {
        const config = await getConfig();
        const roleConfig = getRoleConfig(config, role);
        const redirectUri = getRedirectUri();
        const state = randomValue(32);
        const nonce = randomValue(32);
        const verifier = randomValue(48);
        const challenge = base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
        session.setItem(sessionKey(role, 'state'), state);
        session.setItem(sessionKey(role, 'nonce'), nonce);
        session.setItem(sessionKey(role, 'verifier'), verifier);
        if (options && options.resumeSync) session.setItem(sessionKey(role, 'resumeSync'), '1');

        const authorize = new URL(`${roleConfig.hostedUiBaseUrl}/oauth2/authorize`);
        authorize.search = new URLSearchParams({
            client_id: roleConfig.clientId,
            response_type: 'code',
            redirect_uri: redirectUri,
            scope: 'openid email profile',
            state,
            nonce,
            code_challenge_method: 'S256',
            code_challenge: challenge
        }).toString();
        global.location.assign(authorize.toString());
    }

    async function getIdToken(role) {
        await initialize(role);
        const expiresAt = Number(session.getItem(sessionKey(role, 'expiresAt'))) || 0;
        const currentToken = session.getItem(sessionKey(role, 'idToken'));
        if (currentToken && expiresAt > Date.now() + 30000) return currentToken;

        const refreshToken = session.getItem(sessionKey(role, 'refreshToken'));
        if (!refreshToken) return null;
        const config = await getConfig();
        const roleConfig = getRoleConfig(config, role);
        const response = await fetch(`${roleConfig.hostedUiBaseUrl}/oauth2/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                client_id: roleConfig.clientId,
                refresh_token: refreshToken
            }),
            cache: 'no-store',
            credentials: 'omit'
        });
        if (!response.ok) {
            clearSession(role);
            return null;
        }
        const tokens = await response.json();
        if (!tokens.id_token) throw new Error('Cloud session refresh returned no identity token.');
        session.setItem(sessionKey(role, 'idToken'), tokens.id_token);
        session.setItem(sessionKey(role, 'expiresAt'), String(Date.now() + Number(tokens.expires_in || 3600) * 1000));
        return tokens.id_token;
    }

    function clearSession(role) {
        for (const suffix of ['idToken', 'refreshToken', 'expiresAt', 'state', 'verifier', 'nonce', 'resumeSync', 'syncReady']) {
            session.removeItem(sessionKey(role, suffix));
        }
        initialized.delete(role);
    }

    async function signOut(role) {
        const config = await getConfig();
        const roleConfig = getRoleConfig(config, role);
        const redirectUri = getRedirectUri();
        clearSession(role);
        const logout = new URL(`${roleConfig.hostedUiBaseUrl}/logout`);
        logout.search = new URLSearchParams({
            client_id: roleConfig.clientId,
            logout_uri: redirectUri
        }).toString();
        global.location.assign(logout.toString());
    }

    function consumePendingSync() {
        const key = sessionKey('student', 'syncReady');
        const pending = session.getItem(key) === '1';
        if (pending) {
            session.removeItem(key);
            session.removeItem(sessionKey('student', 'resumeSync'));
        }
        return pending;
    }

    global.HomeWiseCloudAuth = {
        getConfig,
        getIdToken,
        initialize,
        signOut,
        startLogin,
        consumePendingSync
    };
})(window);
