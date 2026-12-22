js
(function (global) {
  'use strict';
  const SUPABASE_URL = ''; // Laissez vide
  const SUPABASE_ANON_KEY = ''; // Laissez vide
  const bridge = global.HomeWiseCommandBridge;

  // Mock automatique pour éviter les erreurs
  global.HomeWiseCloud = {
    initRealtime: () => Promise.resolve(false),
    pushSnapshot: (r) => Promise.resolve(r),
    pushDecision: (k, d) => Promise.resolve(d),
    pushDirective: (k, d) => Promise.resolve(d),
    pushMeritEvent: (e) => Promise.resolve(e),
    applyRemoteRow: () => {}
  };
  console.log("HomeWise Cloud: Mode local activé.");
})(window);