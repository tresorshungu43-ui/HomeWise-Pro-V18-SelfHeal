/* One-time local bootstrap helper. Keep its terminal output private. */
'use strict';

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

function base32Encode(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(value >> bits) & 31];
      value &= (1 << bits) - 1;
    }
  }
  if (bits) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

async function main() {
  const username = `owner-${crypto.randomBytes(4).toString('hex')}`;
  const password = crypto.randomBytes(24).toString('base64url');
  const passwordHash = await bcrypt.hash(password, 12);
  const totpSecret = base32Encode(crypto.randomBytes(20));
  const encryptionKey = crypto.randomBytes(32).toString('base64');
  const backupEncryptionKey = crypto.randomBytes(32).toString('base64');
  const otpUri = `otpauth://totp/${encodeURIComponent(`HomeWise:${username}`)}?secret=${totpSecret}&issuer=HomeWise&algorithm=SHA1&digits=6&period=30`;

  process.stdout.write([
    '# Add these values to the private server environment. Do not commit them.',
    `ADMIN_USERNAME=${username}`,
    `ADMIN_PASSWORD_HASH=${passwordHash}`,
    `ADMIN_TOTP_SECRET=${totpSecret}`,
    `ADMIN_TOTP_ENCRYPTION_KEY=${encryptionKey}`,
    `BACKUP_ENCRYPTION_KEY=${backupEncryptionKey}`,
    '',
    `ONE_TIME_ADMIN_PASSWORD=${password}`,
    `ONE_TIME_TOTP_URI=${otpUri}`,
    'Import the TOTP URI into an authenticator app and store the password in a password manager.',
    'Keep this terminal output private; it will not be shown again.',
    ''
  ].join('\n'));
}

main().catch((error) => {
  process.stderr.write(`Admin setup failed: ${error.message}\n`);
  process.exitCode = 1;
});
