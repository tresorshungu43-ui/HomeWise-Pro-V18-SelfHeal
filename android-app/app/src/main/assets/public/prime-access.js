/* global module */

function normalizePrimePhone(value) {
  const phone = String(value || '').trim();
  if (!/^\+?[\d\s().-]+$/.test(phone)) return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return '';
  return digits.startsWith('0') ? `243${digits.slice(1)}` : digits;
}

function createPrimePhoneAllowlist(value) {
  return new Set(String(value || '').split(',').map(normalizePrimePhone).filter(Boolean));
}

function hasPrimeAccess(user, allowlist) {
  return Boolean(user?.is_pro || allowlist.has(normalizePrimePhone(user?.contact)));
}

module.exports = { createPrimePhoneAllowlist, hasPrimeAccess, normalizePrimePhone };
