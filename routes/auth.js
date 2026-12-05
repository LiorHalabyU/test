/**
 * @module routes/auth
 *
 * Authentication endpoints for account registration, login, logout,
 * session hydration (/me), and password updates.
 */
const express = require('express');
const router = express.Router();
const { User, defaultWorkdayHours, defaultNavShortcuts } = require('../models');
const { hashPassword, verifyPassword } = require('../utils/password');
const { validatePasswordPolicy } = require('../utils/passwordPolicy');
const { isPlainString, formatUserProfile, DEFAULT_LEAVE_SETTINGS } = require('../utils/validators');
const { signAuthToken, setAuthCookie, clearAuthCookie, requireAuth } = require('../middleware/auth');
const { authRateLimiter } = require('../middleware/rateLimit');

router.post('/register', authRateLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    if (!isPlainString(username) || !isPlainString(password)) {
      return res.status(400).json({ success: false, message: 'Username and password must be text.' });
    }

    const cleanUsername = username.trim();
    if (cleanUsername.length < 2 || cleanUsername.length > 50) {
      return res.status(400).json({ success: false, message: 'Username must be between 2 and 50 characters.' });
    }

    // Enforce standardized password policy without trimming or modifying the password
    const passwordCheck = validatePasswordPolicy(password);
    if (!passwordCheck.valid) {
      return res.status(400).json({
        success: false,
        message: passwordCheck.message,
        errors: passwordCheck.errors
      });
    }

    const existing = await User.findOne({ username: cleanUsername }).lean();
    if (existing) {
      return res.status(400).json({ success: false, message: 'Username exists.' });
    }

    const hashedPassword = await hashPassword(password);
    const user = new User({
      username: cleanUsername,
      password: hashedPassword,
      theme: 'light',
      viewMode: 'list',
      defaultStartTime: '09:00',
      defaultEndTime: '18:00',
      workdayHours: defaultWorkdayHours,
      workStartDate: '',
      cibusCompanyShare: 66.67,
      cibusMonthlyBudget: 900,
      defaultMealPrice: 45,
      buyMeEnabled: false,
      leaveSettings: DEFAULT_LEAVE_SETTINGS,
      navShortcuts: defaultNavShortcuts,
      onboardingCompleted: false,
      onboardingCompletedAt: null
    });
    await user.save();

    const token = signAuthToken(user);
    setAuthCookie(res, token);

    res.status(201).json({
      success: true,
      ...formatUserProfile(user)
    });
  } catch (err) {
    next(err);
  }
});

router.post('/login', authRateLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    if (!isPlainString(username) || !isPlainString(password)) {
      return res.status(400).json({ success: false, message: 'Invalid credentials.' });
    }

    const cleanUsername = username.trim();
    // Do not apply the new password creation policy on login so existing users can still sign in
    if (!cleanUsername || password.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid credentials.' });
    }

    const user = await User.findOne({ username: cleanUsername }).select('+password');
    if (!user) {
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    const { valid, needsRehash } = await verifyPassword(password, user.password);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    // Transparently upgrade legacy plaintext passwords to salted scrypt hashes
    if (needsRehash) {
      user.password = await hashPassword(password);
      await user.save();
    }

    const token = signAuthToken(user);
    setAuthCookie(res, token);

    res.json({
      success: true,
      ...formatUserProfile(user)
    });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ success: true });
});

router.get('/me', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    ...formatUserProfile(req.user)
  });
});

router.post('/change-password', requireAuth, authRateLimiter, async (req, res, next) => {
  try {
    const { oldPassword, newPassword } = req.body || {};
    if (!isPlainString(oldPassword) || !isPlainString(newPassword)) {
      return res.status(400).json({ success: false, message: 'Both current and new passwords are required.' });
    }
    if (oldPassword.length === 0) {
      return res.status(400).json({ success: false, message: 'Current password is required.' });
    }

    // Enforce standardized password policy on new password without trimming
    const passwordCheck = validatePasswordPolicy(newPassword);
    if (!passwordCheck.valid) {
      return res.status(400).json({
        success: false,
        message: passwordCheck.message,
        errors: passwordCheck.errors
      });
    }

    const user = await User.findById(req.user._id).select('+password');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const { valid } = await verifyPassword(oldPassword, user.password);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid current password.' });
    }

    user.password = await hashPassword(newPassword);
    await user.save();

    // Re-issue fresh session cookie
    const token = signAuthToken(user);
    setAuthCookie(res, token);

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
