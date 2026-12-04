const crypto = require('crypto');
const { User } = require('../models');

const TOKEN_ID_REGEX = /^[a-f0-9]{16}$/;
const TOKEN_SECRET_REGEX = /^[a-f0-9]{64}$/;

const hashShortcutSecret = (secret) =>
  crypto.createHash('sha256').update(secret, 'utf8').digest('hex');

const generateShortcutToken = () => {
  const tokenId = crypto.randomBytes(8).toString('hex');
  const secret = crypto.randomBytes(32).toString('hex');
  return {
    rawToken: `${tokenId}.${secret}`,
    tokenId,
    tokenHash: hashShortcutSecret(secret)
  };
};

const parseBearerToken = (req) => {
  const authHeader = req.headers && req.headers.authorization;
  if (typeof authHeader !== 'string') return null;

  const match = authHeader.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return null;

  const parts = match[1].split('.');
  if (parts.length !== 2) return null;

  const [tokenId, secret] = parts;
  if (!TOKEN_ID_REGEX.test(tokenId) || !TOKEN_SECRET_REGEX.test(secret)) {
    return null;
  }

  return { tokenId, secret };
};

/**
 * Isolated Bearer-token middleware strictly for Apple Shortcuts quick-punch.
 * Does NOT touch or weaken cookie-based requireAuth on any web route.
 */
const requireShortcutAuth = async (req, res, next) => {
  try {
    const parsed = parseBearerToken(req);
    if (!parsed) {
      return res.status(401).json({
        success: false,
        message: 'Valid shortcut Bearer token is required.'
      });
    }

    const user = await User.findOne({ shortcutTokenId: parsed.tokenId })
      .select('+shortcutTokenId +shortcutTokenHash')
      .lean();

    if (!user || typeof user.shortcutTokenHash !== 'string') {
      return res.status(401).json({
        success: false,
        message: 'Invalid or revoked shortcut token.'
      });
    }

    const incomingHashBuf = Buffer.from(hashShortcutSecret(parsed.secret), 'hex');
    const storedHashBuf = Buffer.from(user.shortcutTokenHash, 'hex');

    if (
      incomingHashBuf.length !== storedHashBuf.length ||
      !crypto.timingSafeEqual(incomingHashBuf, storedHashBuf)
    ) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or revoked shortcut token.'
      });
    }

    // Strip sensitive token fields before attaching user to request
    delete user.shortcutTokenHash;
    delete user.shortcutTokenId;
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
};

module.exports = {
  hashShortcutSecret,
  generateShortcutToken,
  requireShortcutAuth
};
