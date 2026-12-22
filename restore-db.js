/* Restore only into an explicitly confirmed isolated PostgreSQL target. */
'use strict';

require('dotenv').config();
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

const MAGIC = Buffer.from('HWDB01');

function databaseConfig(connectionString) {
  const url = new URL(connectionString);
  return {
    host: decodeURIComponent(url.hostname),
    port: url.port || '5432',
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
    sslmode: url.searchParams.get('sslmode') || ''
  };
}

async function restoreBackup(file) {
  if (process.env.CONFIRM_RESTORE !== 'YES' || process.env.RESTORE_TARGET_ISOLATED !== 'YES') {
    throw new Error('Set CONFIRM_RESTORE=YES and RESTORE_TARGET_ISOLATED=YES after verifying the target.');
  }
  if (!process.env.RESTORE_DATABASE_URL) throw new Error('RESTORE_DATABASE_URL must point to an isolated restore database.');
  const key = Buffer.from(process.env.BACKUP_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must decode to 32 bytes.');
  const source = path.resolve(file);
  const stat = fs.statSync(source);
  if (!stat.isFile() || stat.size < MAGIC.length + 12 + 16) throw new Error('Backup file is invalid or incomplete.');
  const handle = fs.openSync(source, 'r');
  const header = Buffer.alloc(MAGIC.length + 12);
  const tag = Buffer.alloc(16);
  try {
    fs.readSync(handle, header, 0, header.length, 0);
    fs.readSync(handle, tag, 0, tag.length, stat.size - tag.length);
  } finally {
    fs.closeSync(handle);
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Backup format is not recognized.');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length));
  decipher.setAuthTag(tag);
  const temporaryPlaintext = path.join(os.tmpdir(), `homewise-restore-${crypto.randomBytes(10).toString('hex')}.dump`);
  try {
    await pipeline(
      fs.createReadStream(source, { start: header.length, end: stat.size - tag.length - 1 }),
      decipher,
      fs.createWriteStream(temporaryPlaintext, { flags: 'wx', mode: 0o600 })
    );
    const target = databaseConfig(process.env.RESTORE_DATABASE_URL);
    const child = spawn('pg_restore', [
      '--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error',
      '--host', target.host, '--port', target.port, '--username', target.user,
      '--dbname', target.database, temporaryPlaintext
    ], {
      env: {
        ...process.env,
        PGPASSWORD: target.password,
        ...(target.sslmode ? { PGSSLMODE: target.sslmode } : {})
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    let errorText = '';
    child.stderr.on('data', (chunk) => { errorText = (errorText + chunk.toString()).slice(-4000); });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code !== 0) throw new Error(`pg_restore failed (${code}): ${errorText.trim().slice(0, 1000)}`);
    process.stdout.write('Restore completed to the confirmed isolated database. Run the smoke checks before promotion.\n');
  } finally {
    try { fs.rmSync(temporaryPlaintext, { force: true }); } catch (_) {}
  }
}

const file = process.argv[2];
if (!file) {
  process.stderr.write('Usage: node restore-db.js <encrypted-backup-file>\n');
  process.exitCode = 2;
} else {
  restoreBackup(file).catch((error) => {
    process.stderr.write(`Restore failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
