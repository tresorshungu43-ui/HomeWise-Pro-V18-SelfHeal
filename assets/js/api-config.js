/* global window, document */
(function (global) {
    'use strict';

    const configuredBase = document.querySelector('meta[name="homewise-api-base"]')?.content.trim();
    const localHosts = new Set(['localhost', '127.0.0.1', '::1']);
    const location = global.location;
    const developmentBase = !configuredBase && localHosts.has(location.hostname) && location.port === '5500'
        ? `${location.protocol}//${location.hostname}:3000`
        : '';
    const baseUrl = (configuredBase || developmentBase).replace(/\/+$/, '');

    global.HomeWiseApi = Object.freeze({
        resolve(path) {
            if (typeof path !== 'string' || !path) return path;
            if (/^[a-z][a-z\d+.-]*:\/\//i.test(path)) return path;
            const normalizedPath = path.startsWith('/') ? path : `/${path}`;
            return baseUrl ? `${baseUrl}${normalizedPath}` : normalizedPath;
        }
    });
})(window);
