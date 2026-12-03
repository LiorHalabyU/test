const crypto = require('crypto');

const NODE_ENV = process.env.NODE_ENV || 'development';
const isProduction = NODE_ENV === 'production';

let jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  if (isProduction) {
    throw new Error('FATAL: JWT_SECRET environment variable must be set in production.');
  }
  // Stable dev fallback derived per-machine/fallback string so dev restarts keep sessions if unset
  jwtSecret = crypto.createHash('sha256').update('hourbase-dev-only-jwt-secret').digest('hex');
  console.warn('[WARN] JWT_SECRET is not set. Using a development-only fallback secret.');
}

const rawOrigins = process.env.CORS_ORIGIN || 'http://localhost:5173';
const corsOrigins = rawOrigins
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

module.exports = {
  NODE_ENV,
  isProduction,
  PORT: Number(process.env.PORT) || 5000,
  MONGO_URI: process.env.MONGO_URI || 'mongodb://localhost:27017/worktracker',
  JWT_SECRET: jwtSecret,
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '7d',
  CORS_ORIGINS: corsOrigins,
  COOKIE_NAME: 'hourbase_token',
  COOKIE_MAX_AGE_MS: 7 * 24 * 60 * 60 * 1000
};
