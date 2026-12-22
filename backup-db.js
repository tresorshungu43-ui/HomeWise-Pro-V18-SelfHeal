/* Encrypted PostgreSQL backup. Requires pg_dump on PATH and BACKUP_ENCRYPTION_KEY. */
'use strict';

require('dotenv').config();
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

const MAGIC = Buffer.from('HWDB01');
const BACKUP_DIR = path.join(__dirname, 'backups');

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

async function main() {
  const key = Buffer.from(process.env.BACKUP_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must decode to 32 bytes.');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const config = databaseConfig(process.env.DATABASE_URL);
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const destination = path.join(BACKUP_DIR, `homewise-${timestamp}.dump.enc`);
  const partial = `${destination}.partial`;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const output = fs.createWriteStream(partial, { flags: 'wx', mode: 0o600 });
  output.write(Buffer.concat([MAGIC, iv]));

  const args = [
    '--format=custom', '--no-owner', '--no-privileges', '--host', config.host,
    '--port', config.port, '--username', config.user, '--dbname', config.database, '--file=-'
  ];
  const child = spawn('pg_dump', args, {
    env: {
      ...process.env,
      PGPASSWORD: config.password,
      ...(config.sslmode ? { PGSSLMODE: config.sslmode } : {})
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let errorText = '';
  child.stderr.on('data', (chunk) => { errorText = (errorText + chunk.toString()).slice(-4000); });
  const closePromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`pg_dump failed (${code}): ${errorText.trim().slice(0, 1000)}`)));
  });
  try {
    await Promise.all([pipeline(child.stdout, cipher, output), closePromise]);
    fs.appendFileSync(partial, cipher.getAuthTag());
    fs.renameSync(partial, destination);
    const retentionDays = Math.min(90, Math.max(1, Number(process.env.BACKUP_RETENTION_DAYS) || 14));
    const cutoff = Date.now() - retentionDays * 86400000;
    for (const name of fs.readdirSync(BACKUP_DIR)) {
      if (!/^homewise-[\dTZ]+\.dump\.enc$/.test(name)) continue;
      const file = path.join(BACKUP_DIR, name);
      if (file !== destination && fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
    }
    process.stdout.write(`Encrypted backup created: ${path.relative(__dirname, destination)}\n`);
  } catch (error) {
    child.kill();
    try { fs.rmSync(partial, { force: true }); } catch (_) {}
    throw error;
  }
}

main().catch((error) => {
  process.stderr.write(`Backup failed: ${error.message}\n`);
  process.exitCode = 1;
});
