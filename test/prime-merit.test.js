/* global require */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function loadMerit() {
  const window = {};
  vm.runInNewContext(fs.readFileSync('prime-merit.js', 'utf8'), { window, document: {} });
  return window.HomeWisePrimeMerit;
}

test('merit progress is zero for a new account and does not round early to 100%', () => {
  const merit = loadMerit();
  assert.equal(merit.computeMerit({}).progressPct, 0);
  assert.ok(merit.computeMerit({ usagePoints: 299, activeDays30d: 15 }).progressPct < 100);
  assert.ok(merit.computeMerit({ usagePoints: 300, activeDays30d: 14 }).progressPct < 100);
});

test('merit requires all thresholds and a supported app version for 100%', () => {
  const merit = loadMerit();
  assert.equal(merit.computeMerit({ usagePoints: 300, activeDays30d: 15, appVersion: 'v18.1.9' }).progressPct, 100);
  assert.equal(merit.computeMerit({ usagePoints: 300, activeDays30d: 15, appVersion: 'v18.1.8' }).progressPct, 99);
});
