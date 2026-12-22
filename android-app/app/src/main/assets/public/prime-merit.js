(function (global) {
  'use strict';

  const POLICY = Object.freeze({
    requiredPoints: 300,
    requiredActiveDays30d: 15,
    dailyPointCap: 30,
    minAppVersion: 'v18.1.9',
    currentAppVersion: 'v18.1.9'
  });

  function parseSemver(value) {
    return String(value || '0.0.0').replace(/^v/i, '').split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  }

  function isVersionOk(current, minimum) {
    const a = parseSemver(current);
    const b = parseSemver(minimum);
    for (let index = 0; index < 3; index += 1) {
      if ((a[index] || 0) > (b[index] || 0)) return true;
      if ((a[index] || 0) < (b[index] || 0)) return false;
    }
    return true;
  }

  function safeInteger(value, max) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(max, Math.floor(number))) : 0;
  }

  function computeMerit(account = {}) {
    const usagePoints = safeInteger(account.usagePoints ?? account.points, 900);
    const activeDays30d = safeInteger(account.activeDays30d ?? account.activeDays, 30);
    const appVersion = account.appVersion || POLICY.currentAppVersion;
    const hasPin = Boolean(account.hasPin ?? account.pinSet ?? true);
    const isSuspended = Boolean(account.suspended);
    const pointsOk = usagePoints >= POLICY.requiredPoints;
    const daysOk = activeDays30d >= POLICY.requiredActiveDays30d;
    const versionOk = isVersionOk(appVersion, POLICY.minAppVersion);
    const integrityOk = hasPin && !isSuspended;
    let progressPct = Math.round(
      Math.min(1, usagePoints / POLICY.requiredPoints) * 60 +
      Math.min(1, activeDays30d / POLICY.requiredActiveDays30d) * 40
    );
    if (!(pointsOk && daysOk)) progressPct = Math.min(99, progressPct);
    if (!versionOk || !integrityOk) progressPct = Math.min(99, progressPct);

    let status = 'in_progress';
    if (!versionOk) status = 'update_required';
    else if (!integrityOk) status = 'account_check_required';
    else if (pointsOk && daysOk) status = 'eligible';

    return {
      usagePoints,
      requiredPoints: POLICY.requiredPoints,
      activeDays30d,
      requiredActiveDays30d: POLICY.requiredActiveDays30d,
      pointsToday: safeInteger(account.pointsToday, POLICY.dailyPointCap),
      dailyPointCap: POLICY.dailyPointCap,
      appVersion,
      minAppVersion: POLICY.minAppVersion,
      progressPct,
      status,
      criteria: { pointsOk, daysOk, versionOk, integrityOk }
    };
  }

  function renderPrimeMeritUI(account = {}) {
    const merit = computeMerit(account.primeMerit || account);
    const percent = document.getElementById('prime-merit-percent');
    const bar = document.getElementById('prime-merit-bar');
    const points = document.getElementById('prime-merit-points');
    const days = document.getElementById('prime-merit-days');
    const version = document.getElementById('prime-merit-version');
    const message = document.getElementById('prime-merit-message');

    if (percent) percent.textContent = `${merit.progressPct} %`;
    if (bar) {
      bar.style.width = `${merit.progressPct}%`;
      bar.parentElement?.setAttribute('aria-valuenow', String(merit.progressPct));
    }
    if (points) points.textContent = `${merit.usagePoints} / ${merit.requiredPoints} points · ${merit.pointsToday} / ${merit.dailyPointCap} aujourd’hui`;
    if (days) days.textContent = `${merit.activeDays30d} / ${merit.requiredActiveDays30d} jours actifs sur 30`;
    if (version) version.textContent = merit.criteria.versionOk
      ? `Application à jour (${merit.appVersion})`
      : `Mise à jour requise (${merit.minAppVersion} minimum)`;
    if (message) {
      if (merit.status === 'eligible') {
        message.textContent = '100 % atteint : ton dossier est prêt pour l’examen Prime au mérite par le Centre de commande.';
      } else if (merit.status === 'update_required') {
        message.textContent = 'Mets HomeWise à jour pour valider ton éligibilité. Ta progression est conservée.';
      } else if (merit.status === 'account_check_required') {
        message.textContent = 'Vérifie que ton compte est protégé par un PIN pour poursuivre.';
      } else {
        const remainingPoints = Math.max(0, merit.requiredPoints - merit.usagePoints);
        const remainingDays = Math.max(0, merit.requiredActiveDays30d - merit.activeDays30d);
        message.textContent = `Il reste ${remainingPoints} points et ${remainingDays} jours actifs. Les actions utiles rapportent jusqu’à ${merit.dailyPointCap} points par jour.`;
      }
    }
    return merit;
  }

  global.HomeWisePrimeMerit = { computeMerit, renderPrimeMeritUI, POLICY };
})(typeof window !== 'undefined' ? window : this);
