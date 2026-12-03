const crypto = require('crypto');

const SCRYPT_PREFIX = 'scrypt$';
const KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };

const scryptAsync = (password, salt) =>
  new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LENGTH, SCRYPT_OPTIONS, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(derivedKey);
    });
  });

const hashPassword = async (plainPassword) => {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(plainPassword, salt);
  return `${SCRYPT_PREFIX}${salt}$${derived.toString('hex')}`;
};

const timingSafeEqualString = (a, b) => {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Verifies a password against either a modern scrypt hash or a legacy plaintext password.
 * Returns { valid: boolean, needsRehash: boolean } so legacy users are transparently upgraded.
 */
const verifyPassword = async (plainPassword, storedPassword) => {
  if (typeof plainPassword !== 'string' || typeof storedPassword !== 'string') {
    return { valid: false, needsRehash: false };
  }

  if (storedPassword.startsWith(SCRYPT_PREFIX)) {
    const parts = storedPassword.split('$');
    if (parts.length !== 3) return { valid: false, needsRehash: false };
    const [, salt, storedHex] = parts;
    const derived = await scryptAsync(plainPassword, salt);
    const storedBuf = Buffer.from(storedHex, 'hex');
    if (derived.length !== storedBuf.length) {
      return { valid: false, needsRehash: false };
    }
    return { valid: crypto.timingSafeEqual(derived, storedBuf), needsRehash: false };
  }

  // Legacy plaintext compatibility with timing-safe comparison
  const matchesLegacy = timingSafeEqualString(plainPassword, storedPassword);
  return { valid: matchesLegacy, needsRehash: matchesLegacy };
};

module.exports = {
  hashPassword,
  verifyPassword
};
