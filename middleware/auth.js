const jwt = require('jsonwebtoken');
const { User } = require('../models');
const { JWT_SECRET, JWT_EXPIRES_IN, COOKIE_NAME, COOKIE_MAX_AGE_MS, isProduction } = require('../config/env');

const signAuthToken = (user) =>
  jwt.sign(
    { sub: user._id.toString(), username: user.username },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );

const setAuthCookie = (res, token) => {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'strict' : 'lax',
    maxAge: COOKIE_MAX_AGE_MS,
    path: '/'
  });
};

const clearAuthCookie = (res) => {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'strict' : 'lax',
    path: '/'
  });
};

const requireAuth = async (req, res, next) => {
  try {
    const token = req.cookies && req.cookies[COOKIE_NAME];
    if (!token) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    let payload;
    try {
      payload = jwt.verify(token, JWT_SECRET);
    } catch {
      clearAuthCookie(res);
      return res.status(401).json({ success: false, message: 'Session expired. Please sign in again.' });
    }

    const user = await User.findById(payload.sub).lean();
    if (!user || user.username !== payload.username) {
      clearAuthCookie(res);
      return res.status(401).json({ success: false, message: 'Invalid session.' });
    }

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
};

module.exports = {
  signAuthToken,
  setAuthCookie,
  clearAuthCookie,
  requireAuth
};
