const express = require('express');
const router = express.Router();
const {
  User,
  MonthData,
  ExpensesData,
  SavedExpense,
  BuyMeTransaction,
  BuyMeCard,
  BuyMeCardTransaction
} = require('../models');
const { requireAuth, clearAuthCookie } = require('../middleware/auth');
const { authRateLimiter } = require('../middleware/rateLimit');
const { verifyPassword } = require('../utils/password');
const { withUserLock, runWithOptionalTransaction } = require('../utils/userLock');
const { isPlainString, sanitizePreferencesPatch, formatUserProfile } = require('../utils/validators');

router.patch('/preferences', requireAuth, async (req, res, next) => {
  try {
    const { data, error } = sanitizePreferencesPatch(req.body);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    const updated = await User.findByIdAndUpdate(
      req.user._id,
      { $set: data },
      { new: true }
    ).lean();

    if (!updated) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    res.json({
      success: true,
      ...formatUserProfile(updated)
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Permanently deletes the authenticated user's account and all associated data.
 * Identity is strictly derived from the verified server-side session (req.user).
 * Requires current password re-authentication and serializes concurrent requests.
 */
router.delete('/account', requireAuth, authRateLimiter, async (req, res, next) => {
  try {
    const { password } = req.body || {};
    if (!isPlainString(password) || password.length === 0 || password.length > 128) {
      return res.status(400).json({
        success: false,
        message: 'Current password is required to delete your account.'
      });
    }

    const userId = req.user._id;
    const username = req.user.username;

    const result = await withUserLock(username, async () => {
      const user = await User.findById(userId).select('+password');
      if (!user || user.username !== username) {
        return { status: 401, clearCookie: true, message: 'Account not found or already deleted.' };
      }

      const { valid } = await verifyPassword(password, user.password);
      if (!valid) {
        return { status: 401, clearCookie: false, message: 'Invalid password.' };
      }

      await runWithOptionalTransaction(async (session) => {
        const opts = session ? { session } : undefined;

        // Collect user's BuyMe card IDs so indirect cardId references are also purged
        const cardsQuery = BuyMeCard.find({ username }).select('_id').lean();
        if (session) {
          cardsQuery.session(session);
        }
        const userCards = await cardsQuery;
        const cardIds = userCards.map((c) => c._id);

        const cardTxFilter =
          cardIds.length > 0
            ? { $or: [{ username }, { cardId: { $in: cardIds } }] }
            : { username };

        // Delete all dependent collections before deleting the User record
        await Promise.all([
          MonthData.deleteMany({ username }, opts),
          ExpensesData.deleteMany({ username }, opts),
          SavedExpense.deleteMany({ username }, opts),
          BuyMeCardTransaction.deleteMany(cardTxFilter, opts),
          BuyMeCard.deleteMany({ username }, opts),
          BuyMeTransaction.deleteMany({ username }, opts)
        ]);

        const deletedUser = await User.deleteOne({ _id: userId, username }, opts);
        if (!deletedUser || deletedUser.deletedCount !== 1) {
          const err = new Error('Failed to delete account record.');
          err.statusCode = 500;
          throw err;
        }
      });

      return { status: 200, clearCookie: true, deleted: true };
    });

    if (result.clearCookie) {
      clearAuthCookie(res);
    }

    if (!result.deleted) {
      return res.status(result.status).json({
        success: false,
        message: result.message
      });
    }

    res.set('Cache-Control', 'no-store');
    return res.json({
      success: true,
      message: 'Account permanently deleted.'
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
