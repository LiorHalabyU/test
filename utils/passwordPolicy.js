/**
 * @module utils/passwordPolicy
 *
 * Server-authoritative password policy validation and common/compromised
 * password detection. Enforced consistently across registration and password
 * change endpoints while allowing existing users to log in with legacy passwords.
 */

const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128;

// Curated offline list of commonly used and known compromised passwords (lowercase)
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', 'password1234', 'password!', 'password1!',
  'p@ssw0rd', 'p@ssword', 'passw0rd', 'pass1234', 'pass123!',
  '12345678', '123456789', '1234567890', '01234567', '87654321', '987654321',
  '11111111', '00000000', '22222222', '99999999', '12341234', '12121212',
  'qwertyui', 'qwerty123', 'qwerty123!', 'qwertyuiop', 'qazwsxed', 'qazwsxedc',
  'asdfghjk', 'asdf1234', 'zxcvbnm1', '1q2w3e4r', '1q2w3e4r5t', '1qaz2wsx',
  'zaq12wsx', 'admin123', 'admin123!', 'admin1234', 'administrator', 'root1234',
  'welcome1', 'welcome1!', 'welcome123', 'welcome123!', 'letmein1', 'letmein1!',
  'iloveyou', 'iloveyou1', 'sunshine', 'sunshine1', 'princess', 'football',
  'baseball', 'basketball', 'dragon12', 'monkey12', 'shadow12', 'master12',
  'superman', 'batman12', 'trustno1', 'starwars', 'charlie1', 'michael1',
  'jennifer', 'abc12345', 'abcdef12', 'abcdefgh', 'abcd1234', 'abc123!@#',
  'test1234', 'test123!', 'testing1', 'changeme', 'changeme1', 'changeme!',
  'default1', 'guest123', 'hourbase', 'hourbase1', 'hourbase123', 'hourbase!',
  'summer2024', 'summer2025', 'summer2026', 'winter2024', 'winter2025', 'winter2026',
  'spring2025', 'spring2026', 'autumn2025', 'autumn2026',
  'qwerty!@#', 'pass@123', 'admin@123', 'welcome@123', 'test@123', 'user@123'
]);

const LEET_MAP = {
  '@': 'a',
  '4': 'a',
  '8': 'b',
  '3': 'e',
  '1': 'i',
  '!': 'i',
  '0': 'o',
  '$': 's',
  '5': 's',
  '7': 't'
};

/**
 * Checks whether a password matches a commonly used or compromised password,
 * including simple case variations and basic leetspeak substitutions.
 * Does not trim or mutate the original password.
 */
const isCommonPassword = (password) => {
  if (typeof password !== 'string' || password.length === 0) return false;
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return true;

  // Normalize simple leetspeak (e.g., P@ssw0rd! -> passwordi / password)
  const deLeeted = lower.replace(/[@4831!0$57]/g, (ch) => LEET_MAP[ch] || ch);
  if (COMMON_PASSWORDS.has(deLeeted)) return true;

  // Strip trailing digits/punctuation to catch trivial variants like "Password2026!"
  const stripped = lower.replace(/[0-9!@#$%^&*()_+\-=[\]{};':"\|,.<>/?]+$/g, '');
  if (stripped.length >= 6 && COMMON_PASSWORDS.has(stripped)) return true;

  return false;
};

/**
 * Validates a password against HourBase's standardized password policy.
 * Never trims or modifies the input string.
 *
 * @param {string} password
 * @returns {{ valid: boolean, message: string, errors: string[], checks: object }}
 */
const validatePasswordPolicy = (password) => {
  if (typeof password !== 'string') {
    return {
      valid: false,
      message: 'Password must be text.',
      errors: ['Password must be text.'],
      checks: {
        minLength: false,
        maxLength: false,
        hasUppercase: false,
        hasLowercase: false,
        hasNumber: false,
        hasSpecial: false,
        notCommon: false
      }
    };
  }

  const checks = {
    minLength: password.length >= PASSWORD_MIN_LENGTH,
    maxLength: password.length <= PASSWORD_MAX_LENGTH,
    hasUppercase: /[A-Z]/.test(password),
    hasLowercase: /[a-z]/.test(password),
    hasNumber: /[0-9]/.test(password),
    hasSpecial: /[^A-Za-z0-9]/.test(password),
    notCommon: !isCommonPassword(password)
  };

  const errors = [];
  if (!checks.minLength) {
    errors.push(`Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`);
  }
  if (!checks.maxLength) {
    errors.push(`Password must not exceed ${PASSWORD_MAX_LENGTH} characters.`);
  }
  if (!checks.hasUppercase) {
    errors.push('Password must include at least one uppercase letter (A-Z).');
  }
  if (!checks.hasLowercase) {
    errors.push('Password must include at least one lowercase letter (a-z).');
  }
  if (!checks.hasNumber) {
    errors.push('Password must include at least one number (0-9).');
  }
  if (!checks.hasSpecial) {
    errors.push('Password must include at least one special character (e.g. !@#$%).');
  }
  if (!checks.notCommon) {
    errors.push('This password is too common or known to be compromised. Please choose a stronger password.');
  }

  return {
    valid: errors.length === 0,
    message: errors[0] || '',
    errors,
    checks
  };
};

module.exports = {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  COMMON_PASSWORDS,
  isCommonPassword,
  validatePasswordPolicy
};
