// À la racine du projet : node corriger-app.js
const fs = require('fs');
const vm = require('vm');
const FILE = 'assets/js/app.js';
let code = fs.readFileSync(FILE, 'utf8');
if (code.includes('sentKeys')) {
  console.log('Un script de correction a déjà été appliqué. Restaurez app.js.sauvegarde puis relancez.');
  process.exit(1);
}
const missing = [];
const pattern = (text) => new RegExp(text.match(/[\p{L}\p{N}_]+|[^\s]/gu)
  .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), 'gu');
function fix(name, search, replace) {
  if (!pattern(search).test(code)) return missing.push(name);
  code = code.replace(pattern(search), () => replace);
}
const after = (name, search, added) => fix(name, search, search + '\n' + added);
const before = (name, search, added) => fix(name, search, added + '\n' + search);

// Synchronisation
fix('synchro simultanée', 'async function runIdempotentSync() {',
  'let syncRunning = false;\nasync function runIdempotentSync() {\n  if (syncRunning || !getAuthToken()) return;\n  syncRunning = true;\n  try { await performSync(); } finally { syncRunning = false; }\n}\nasync function performSync() {');
fix('opérations perdues', 'acc.syncQueue = []; acc.isSynced = true;',
  'const sentKeys = new Set(pending.map((i) => i.syncKey));\nacc.syncQueue = acc.syncQueue.filter((i) => !sentKeys.has(i.syncKey));\nacc.isSynced = acc.syncQueue.length === 0;');
before('copie avant conflit', 'await restoreCloudAccount( acc, backendResult.data.snapshot,',
  "try { localStorage.setItem('homewise-conflit-' + acc.studentId, JSON.stringify(acc)); }\ncatch (_) { showToast('Copie locale impossible : rien n’a été remplacé.', 'error'); return; }");
fix('saisies écrasées à la connexion', 'if (cloudResult.ok && cloudResult.data.snapshot)',
  'if (cloudResult.ok && cloudResult.data.snapshot && !(matched.syncQueue || []).length)');
before('file : saisies', "saveRootState(); render(); showToast('Enregistré.');", "enqueueSyncOperation(acc, 'entry_saved', {});");
before('file : réserve', "saveRootState(); render(); showToast('Mouvement de réserve", "enqueueSyncOperation(acc, 'matelas_moved', {});");
before('file : collectes', 'saveRootState(); e.target.reset();', "enqueueSyncOperation(acc, 'collection_created', {});");
before('file : rappels', "saveRootState(); render(); }); document.getElementById('history-list')", "enqueueSyncOperation(acc, 'reminder_updated', {});");
fix('délai réseau', 'await fetch(path, { headers });', 'await fetch(path, { headers, signal: AbortSignal.timeout(8000) });');

// Erreur de syntaxe et jeton conservé durablement
fix('accolades en trop', 'mhList.appendChild(li); } } } } const alerts = computeAlerts(acc);', 'mhList.appendChild(li); } } const alerts = computeAlerts(acc);');
fix('jeton enregistré durablement', 'root.authToken = token || null;', 'root.authToken = null;');

// Fonctions appelées mais éventuellement absentes
fix('pont de supervision', 'startCommandBridge();', "if (typeof startCommandBridge === 'function') startCommandBridge();");
fix('instantané de supervision', 'publishSupervisionSnapshot(true);', "if (typeof publishSupervisionSnapshot === 'function') publishSupervisionSnapshot(true);");

// Accès aux comptes
fix('verrou contourné', "root.isLocked = false; saveRootState(); render(); setBottomNavTab('compte');", 'logoutToPortal();');
fix('changement de compte sans PIN', 'root.activeAccountId = e.target.value;',
  'root.activeAccountId = e.target.value;\nsetAuthToken(null);\nverifiedPrimeAccountId = null;\nroot.isLocked = true;');
after('jeton d’un autre compte', 'root.activeAccountId = newId;', 'setAuthToken(null);');
after('jeton dans l’adresse', 'passwordResetToken = resetTokenFromUrl;', "window.history.replaceState(null, '', window.location.pathname);");

// Argent
fix('budget par défaut en CDF', 'weeklyBudgetAnchor: 45 },', "weeklyBudgetAnchor: refCurrency === 'USD' ? 45 : 126000\n},");
fix('suppression d’un retrait de réserve', "if (entry.type === 'entree') {",
  "if (entry.type === 'imprevu' && entry.category === 'matelas unforeseen') {\n  acc.channelBalances[entry.channel] = Math.max(0, currentBalance - amtInRef);\n  acc.matelas.balance += amtInRef;\n} else if (entry.type === 'entree') {");
after('rappel supérieur au solde', 'if (!paidAmount || paidAmount <= 0) return;',
  "if (convertAmount(paidAmount, rem.currency || ref, ref, rate) > (Number(acc.channelBalances[channel]) || 0) + 1e-9) { showToast('Solde insuffisant sur ' + channel + '.', 'error'); return; }");
fix('échéances terminées citées par JC', "item.etat !== 'termine'", "item.etat !== 'confirme' && item.etat !== 'annule'");

// Sécurité des données affichées, importées et exportées
for (const [before_, value, after_] of [['[J', 'h.day', ']'], ['data-confirm-amt="', 'r.id', '"'],
  ['data-confirm-ch="', 'r.id', '"'], ['data-id="', 'r.id', '"'], ['Échéance : Jour ', 'r.dueDay', ''],
  ['>Jour ', 'e.day', ''], ['data-delete-entry="', 'e.id', '"'], ['Référence : ', 'receiptNumber', '']]) {
  fix('échappement ' + value, `${before_}\${${value}}${after_}`, `${before_}\${escapeHtml(${value})}${after_}`);
}
fix('import non vérifié', 'root.accounts[imported.studentId] = imported; root.activeAccountId = imported.studentId;',
  "if (['__proto__', 'constructor', 'prototype'].includes(imported.studentId)) throw new Error('Identifiant refusé');\nif (SelfHeal) SelfHeal.repairAccountIntegrity(imported);\nroot.accounts[imported.studentId] = imported;\nroot.activeAccountId = imported.studentId;\nsetAuthToken(null);\nroot.isLocked = true;");
fix('export CSV', "item.motif ?? ''].join(';')",
  "item.motif ?? ''].map((v) => {\n  const text = String(v);\n  const safe = /^[=+\\-@\\t\\r]/.test(text) ? \"'\" + text : text;\n  return '\"' + safe.replace(/\"/g, '\"\"') + '\"';\n}).join(';')");

try { new vm.Script(code); } catch (error) {
  console.error('Erreur de syntaxe, fichier inchangé :\n' + error.stack.split('\n').slice(0, 5).join('\n'));
  process.exit(1);
}
fs.copyFileSync(FILE, FILE + '.sauvegarde');
fs.writeFileSync(FILE, code);
console.log('Terminé. Original : ' + FILE + '.sauvegarde');
console.log(missing.length ? 'NON TROUVÉ : ' + missing.join(', ') : 'Toutes les corrections ont été appliquées.');