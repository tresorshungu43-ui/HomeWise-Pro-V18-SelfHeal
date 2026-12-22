const test = require('node:test');
const assert = require('node:assert');
const { createPrimePhoneAllowlist, hasPrimeAccess, normalizePrimePhone } = require('../../prime-access');

test('normalise un numéro local et international', () => {
  assert.strictEqual(normalizePrimePhone('0830 000 000'), '243830000000');
  assert.strictEqual(normalizePrimePhone('+243 830-000-000'), '243830000000');
});

test('rejette les saisies qui ne sont pas des numéros', () => {
  assert.strictEqual(normalizePrimePhone('etudiant@example.com'), '');
  assert.strictEqual(normalizePrimePhone('123'), '');
});

test('accorde Prime selon le statut ou la liste autorisée', () => {
  const list = createPrimePhoneAllowlist('0830000000');
  assert.ok(hasPrimeAccess({ contact: '+243830000000' }, list));
  assert.ok(hasPrimeAccess({ is_pro: true }, list));
  assert.ok(!hasPrimeAccess({ contact: '0990000000' }, list));
});
