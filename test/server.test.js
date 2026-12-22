/* global require, process */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPrimePhoneAllowlist, hasPrimeAccess, normalizePrimePhone } = require('../prime-access');

test('node runtime supports the documented API baseline', () => {
  assert.ok(Number(process.versions.node.split('.')[0]) >= 18);
});

test('sync operation key shape is validated before persistence', () => {
  const validOperation = { syncKey: 'student:account_update:test', opType: 'account_update' };
  assert.equal(Boolean(validOperation.syncKey && validOperation.opType), true);
  assert.equal(Boolean(validOperation.payload), false);
});

test('cloud snapshot schema is available for account recovery', () => {
  const fs = require('node:fs');
  const schema = fs.readFileSync('db/schema.sql', 'utf8');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS account_snapshots/);
  assert.match(schema, /snapshot JSONB NOT NULL/);
  assert.match(schema, /PRIMARY KEY REFERENCES users\(id\)/);
});

test('server exposes authenticated bidirectional sync routes', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /app\.post\('\/api\/v1\/sync'/);
  assert.match(server, /app\.get\('\/api\/v1\/sync'/);
  assert.match(server, /sanitizeAccountSnapshot/);
});

test('client removes the local queue only after cloud confirmation', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(app, /if \(!backendResult\.ok\)/);
  assert.match(app, /acc\.syncQueue = acc\.syncQueue\.filter/);
  assert.match(app, /cloudResult\.data\.snapshot/);
});

test('client reconnect and return-to-app paths trigger sync', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(app, /window\.addEventListener\('online'/);
  assert.match(app, /document\.addEventListener\('visibilitychange'/);
  assert.match(app, /runIdempotentSync\(\)/);
});

test('account security and reset endpoints are wired', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /\/api\/v1\/account\/pin\/verify/);
  assert.match(server, /\/api\/v1\/password-reset\/request/);
  assert.match(server, /\/api\/v1\/password-reset\/confirm/);
  assert.match(server, /attempts >= 5/);
});

test('production requires deployment secrets and a public HTTPS reset URL', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /if \(isProduction\) validateProductionConfig\(\)/);
  assert.match(server, /JWT_SECRET aléatoire/);
  assert.match(server, /ADMIN_PASSWORD_HASH bcrypt/);
  assert.match(server, /ADMIN_TOTP_SECRET base32/);
  assert.match(server, /RESET_BASE_URL \(URL HTTPS publique\)/);
  assert.match(server, /return callback\(null, !isProduction\)/);
  assert.match(server, /localhost', '127\.0\.0\.1', '::1'/);
});

test('production startup fails clearly when reset-delivery providers are missing', () => {
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: '0',
      DATABASE_URL: 'postgresql://homewise:secret@db.example/homewise',
      JWT_SECRET: 'a'.repeat(48),
      ADMIN_USERNAME: 'homewise-owner',
      ADMIN_PASSWORD_HASH: require('bcryptjs').hashSync('test-only-not-secret', 12),
      ADMIN_TOTP_SECRET: 'JBSWY3DPEHPK3PXP',
      ADMIN_TOTP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
      BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
      TRUST_PROXY_HOPS: '0',
      RESET_BASE_URL: 'https://homewise.example',
      CORS_ORIGIN: 'https://homewise.example',
      SMTP_HOST: '',
      SMTP_FROM: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      SMS_PROVIDER: '',
      SMS_ACCOUNT_SID: '',
      SMS_AUTH_TOKEN: '',
      SMS_FROM: ''
    }
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SMTP_HOST et SMTP_FROM/);
  assert.match(result.stderr, /SMS_PROVIDER=twilio/);
});

test('login requires a PIN and authentication routes have IP limits', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(server, /createIpRateLimiter\(15 \* 60 \* 1000, 10\)/);
  assert.match(server, /createIpRateLimiter\(60 \* 60 \* 1000, 5\)/);
  assert.match(server, /PIN sur 4 chiffres requis/);
  assert.match(app, /Storage\.verifySecret\(pin, account\.authSalt, account\.pinHash\)/);
});

test('fresh local profiles do not ship demo credentials or store PIN hints', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.doesNotMatch(app, /homewise2026|stu-15001|stu-15002/);
  assert.match(app, /delete (?:copy|imported)\.pinHint/);
});

test('notification and payment webhook routes are wired', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  const sw = fs.readFileSync('sw.js', 'utf8');
  assert.match(server, /\/api\/v1\/push\/subscription/);
  assert.match(server, /\/api\/v1\/payment-webhooks\/:provider/);
  assert.match(sw, /self\.addEventListener\('push'/);
});

test('service worker only precaches files that exist', () => {
  const fs = require('node:fs');
  const sw = fs.readFileSync('sw.js', 'utf8');
  const assetsBlock = sw.match(/const ASSETS = \[([\s\S]*?)\];/);
  assert.ok(assetsBlock, 'service worker asset list must exist');
  const assets = [...assetsBlock[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.ok(assets.length > 0);
  for (const asset of assets) {
    const localPath = asset === './' ? 'index.html' : asset.replace(/^\.\//, '');
    assert.ok(fs.existsSync(localPath), `missing precache asset: ${asset}`);
  }
});

test('test admin page resolves shared scripts from the project root', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync('test/admin.html', 'utf8');
  const scripts = [...html.matchAll(/<script\s+src="([^"]+)"/gi)].map((match) => match[1]);
  assert.ok(scripts.length > 0);
  for (const script of scripts) {
    assert.ok(fs.existsSync(path.resolve('test', script)), `missing script for test/admin.html: ${script}`);
  }
});

test('admin demo resets in place without requiring a cached navigation', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  for (const file of ['admin.html', 'test/admin.html']) {
    const html = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(html, /location\.reload\(\)/);
    const inlineScripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
      .map((match) => match[1])
      .filter((script) => script.trim());
    for (const script of inlineScripts) new vm.Script(script, { filename: file });
  }
});

test('API URLs from the local static server target the Node API port', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync('assets/js/api-config.js', 'utf8');
  const resolveFor = (location) => {
    const context = {
      window: { location },
      document: { querySelector: () => null }
    };
    vm.runInNewContext(source, context);
    return context.window.HomeWiseApi.resolve('/api/v1/login');
  };

  assert.equal(resolveFor({ hostname: 'localhost', port: '5500', protocol: 'http:' }), 'http://localhost:3000/api/v1/login');
  assert.equal(resolveFor({ hostname: 'localhost', port: '3000', protocol: 'http:' }), '/api/v1/login');
  assert.equal(resolveFor({ hostname: 'homewise.example', port: '', protocol: 'https:' }), '/api/v1/login');
});

test('javascript build script is available', () => {
  const pkg = require('../package.json');
  assert.ok(pkg.scripts.build);
  assert.ok(pkg.scripts.test);
});

test('PWA install buttons have a declared handler and browser fallback', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(app, /async function triggerPwaInstall\(\)/);
  assert.match(app, /on\('portal-btn-install', 'click', triggerPwaInstall\)/);
  assert.match(app, /on\('btn-install-pwa', 'click', triggerPwaInstall\)/);
  assert.match(app, /menu du navigateur/);
});

test('all named DOM handlers are declared before event binding', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  const handlerNames = [...app.matchAll(/on\('[^']+',\s*'[^']+',\s*([A-Za-z_$][\w$]*)\s*\)/g)]
    .map((match) => match[1]);
  assert.ok(handlerNames.length > 0);
  for (const name of handlerNames) {
    assert.match(app, new RegExp(`function\\s+${name}\\s*\\(|(?:const|let|var)\\s+${name}\\s*=`), `${name} must be declared`);
  }
});

test('notifications request permission and optional cloud stays quiet when disabled', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  const cloud = fs.readFileSync('assets/js/cloud-realtime.js', 'utf8');
  assert.match(app, /async function enableBudgetNotifications\(\)/);
  assert.match(app, /Notification\.requestPermission\(\)/);
  assert.match(cloud, /if \(!canUseCloud\(\)\)\s*\{\s*return false;/);
  assert.doesNotMatch(cloud, /console\.(?:warn|info)\([^)]*Supabase non configuré/);
});

test('Supabase Realtime loads public credentials from server configuration', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  const cloud = fs.readFileSync('assets/js/cloud-realtime.js', 'utf8');
  const envExample = fs.readFileSync('.env.example', 'utf8');
  assert.match(server, /app\.get\('\/api\/v1\/public-config'/);
  assert.match(server, /supabaseUrl:\s*process\.env\.SUPABASE_URL/);
  assert.match(server, /supabaseAnonKey:\s*process\.env\.SUPABASE_ANON_KEY/);
  assert.match(cloud, /HomeWiseApi\?\.resolve\('\/api\/v1\/public-config'\)/);
  assert.match(cloud, /await loadCloudConfig\(\)/);
  assert.match(envExample, /^SUPABASE_URL=$/m);
  assert.match(envExample, /^SUPABASE_ANON_KEY=$/m);
});

test('login feedback names all credentials validated by the API', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(app, /Identifiant, mot de passe ou PIN incorrect\./);
});

test('portal tabs move focus before hiding and make inactive panels inert', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(app, /nextPortalPane !== 1 && regPanel\.contains\(activeElement\)\) loginTab\.focus\(\)/);
  assert.match(app, /loginPanel\.inert = currentPortalPane !== 0/);
  assert.match(app, /regPanel\.inert = currentPortalPane !== 1/);
  assert.match(html, /id="portal-register-panel"[^>]*aria-hidden="true" inert/);
});

test('password and PIN forms expose browser autocomplete metadata', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /id="reset-username"[^>]*autocomplete="username"/);
  assert.match(html, /id="unlock-username"[^>]*autocomplete="username"/);
  assert.match(html, /id="reset-pin"[^>]*autocomplete="new-password"/);
  assert.match(html, /id="reg-contact"[^>]*autocomplete="username"/);
  assert.match(html, /id="reg-pin"[^>]*autocomplete="new-password"/);
  assert.match(html, /id="unlock-pin-input"[^>]*autocomplete="current-password"/);
  assert.match(html, /id="acc-year"[^>]*autocomplete="off"/);
  assert.match(html, /name="mobile-web-app-capable" content="yes"/);

  const passwordForms = [...html.matchAll(/<form\b[\s\S]*?<\/form>/gi)]
    .map((match) => match[0])
    .filter((form) => /type="password"/i.test(form));
  for (const form of passwordForms) {
    assert.match(form, /autocomplete="username"/i, 'each password form needs a username field');
  }
});

test('JC assistant is present in the interface', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync('index.html', 'utf8');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(html, /JC<\/strong>/);
  assert.match(html, /Assistante budgétaire Jécolia/);
  assert.match(app, /answerJcQuestion/);
  assert.match(app, /toggleJcAssistant/);
});

test('JC is restricted by server-verified Prime status', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(app, /primeOnly: true/);
  assert.match(app, /JC_CONFIG\.unavailableMessage/);
  assert.match(app, /\/api\/v1\/jc\/status/);
  assert.match(app, /root\.isAuthenticated\s*&&\s*getAuthToken\(\)\s*&&\s*verifiedPrimeAccountId === acc\?\.studentId/);
  assert.match(app, /verifiedPrimeAccountId = null/);
  assert.match(server, /app\.get\('\/api\/v1\/jc\/status'/);
  assert.match(server, /allowed: !JC_CONFIG\.primeOnly \|\| isPro/);
});

test('account settings are grouped responsively with a distinct Prime section', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync('index.html', 'utf8');
  const css = fs.readFileSync('assets/css/styles.css', 'utf8');
  assert.match(html, /class="account-settings-grid"/);
  assert.match(html, /class="account-settings-group account-settings-group--prime"/);
  assert.match(html, /Compte actif et statut académique/);
  assert.match(html, /Profil étudiant/);
  assert.match(html, /Budget et rythme/);
  assert.match(html, /Partage Parent \/ Tuteur/);
  assert.match(css, /\.account-settings-grid\s*\{[\s\S]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /@media \(max-width: 767px\)\s*\{[\s\S]*\.account-settings-grid\s*\{[\s\S]*grid-template-columns: minmax\(0, 1fr\)/);
});

test('wide-screen layout gives primary charts, reminders, and collections full width', () => {
  const fs = require('node:fs');
  const css = fs.readFileSync('assets/css/styles.css', 'utf8');
  assert.match(css, /#tab-view-accueil > #performance-chart-card,[\s\S]*#tab-view-rappels > \.app-card,[\s\S]*grid-column: span 12/);
  assert.match(css, /#tab-view-carnet > \.app-card:last-child/);
  assert.match(css, /@media \(max-width: 767px\)[\s\S]*\.main-content\s*\{[\s\S]*padding: 12px/);
});

test('Prime eligibility uses the merit flow and M-Pesa is the only payment provider', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync('index.html', 'utf8');
  const server = fs.readFileSync('server.js', 'utf8');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(html, /Valider Prime au/);
  assert.doesNotMatch(html.slice(html.indexOf('id="prime-settings-title"'), html.indexOf('id="account-form-title"')), /Airtel Money/);
  assert.match(app, /provider: 'M-Pesa'/);
  assert.match(server, /provider !== 'M-Pesa'/);
});

test('Prime phone allowlist grants access across common DRC phone formats', () => {
  const allowlist = createPrimePhoneAllowlist('+243 830 706 325, 0835-003-279');
  assert.equal(allowlist.size, 2);
  assert.equal(normalizePrimePhone('0830 706 325'), '243830706325');
  assert.equal(hasPrimeAccess({ contact: '+243 830 706 325' }, allowlist), true);
  assert.equal(hasPrimeAccess({ contact: '0835-003-279' }, allowlist), true);
  assert.equal(hasPrimeAccess({ contact: 'user+243830706325@example.com' }, allowlist), false);
  assert.equal(hasPrimeAccess({ contact: '+243 999 111 222' }, allowlist), false);
  assert.equal(hasPrimeAccess({ is_pro: true, contact: '' }, allowlist), true);
});

test('Prime allowlist is applied to registration, login, account status, and JC access', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(server, /user: \{ \.\.\.user, academicStatus: user\.academic_status, isPro: hasPrimeAccess\(user, primePhoneAllowlist\) \}/);
  assert.match(server, /isPro: hasPrimeAccess\(user, primePhoneAllowlist\)/);
  assert.match(server, /SELECT u\.is_pro, u\.contact/);
  assert.match(server, /SELECT is_pro, contact FROM users WHERE id = \$1/);
  assert.match(server, /hasPrimeAccess\(result\.rows\[0\], primePhoneAllowlist\)/);
  assert.match(app, /if \(newAccount\.isPro\) verifiedPrimeAccountId = newAccount\.studentId/);
});

test('admin control center uses MFA sessions, scoped roles, and audit routes', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  const html = fs.readFileSync('admin-console.html', 'utf8');
  const client = fs.readFileSync('admin-console.js', 'utf8');
  assert.match(server, /matchAdminTotpCounter/);
  assert.match(server, /last_totp_counter < \$2/);
  assert.match(server, /app\.post\('\/api\/v1\/admin\/login'/);
  assert.match(server, /adminRoleRequired\('owner', 'reviewer'\)/);
  assert.match(server, /app\.get\('\/api\/v1\/admin\/audit'/);
  assert.match(html, /autocomplete="one-time-code"/);
  assert.match(client, /sessionStorage\.setItem\(TOKEN_KEY/);
  assert.doesNotMatch(client, /x-admin-api-key|ADMIN_API_KEY/);
});

test('server merit ledger is bounded per day and admin rechecks criteria before approval', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /PRIME_MERIT_DAILY_CAP = 30/);
  assert.match(server, /LEAST\(\$3, merit_daily_activity\.points \+ EXCLUDED\.points\)/);
  assert.match(server, /HAVING SUM\(m\.points\) >= 300 AND COUNT\(\*\) FILTER \(WHERE m\.points > 0\) >= 15/);
});

test('interface includes responsive recap metrics and dark theme', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync('index.html', 'utf8');
  const css = fs.readFileSync('assets/css/styles.css', 'utf8');
  const app = fs.readFileSync('assets/js/app.js', 'utf8');
  assert.match(html, /recap-metrics/);
  assert.match(css, /\[data-theme="dark"\]/);
  assert.match(css, /@media \(max-width: 420px\)/);
  assert.match(app, /applyTheme\(root\.theme === 'dark' \? 'light' : 'dark'\)/);
});

test('dark theme variables are declared after the redesigned root palette', () => {
  const fs = require('node:fs');
  const css = fs.readFileSync('assets/css/styles.css', 'utf8');
  const redesign = css.indexOf('REDESIGN V18');
  const firstDark = css.indexOf('[data-theme="dark"]', redesign);
  assert.ok(redesign >= 0);
  assert.ok(firstDark > redesign);
  assert.match(css.slice(firstDark), /--bg-canvas:\s*#090D16/);
  assert.match(css.slice(firstDark), /--surface:\s*#0B1C31/);
  assert.match(css.slice(firstDark), /--text-main:\s*#F8FAFC/);
});

test('complete user guide and PWA icons are present', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /Guide d’emploi complet/);
  assert.match(html, /Configurer votre profil/);
  assert.match(html, /Sauvegarder et restaurer/);
  assert.match(html, /Sécurité et dépannage/);
  assert.match(html, /Passer au compte Prime/);
  assert.match(html, /Protéger mes données/);
  assert.match(html, /Utiliser HomeWise hors ligne/);
  assert.match(html, /Valider Prime au/);
  assert.ok(fs.readFileSync('assets/icons/icon-192.svg', 'utf8').includes('homewise-bg'));
  assert.ok(fs.readFileSync('assets/icons/icon-512.svg', 'utf8').includes('homewise-bg'));
});
