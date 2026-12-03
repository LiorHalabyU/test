const express = require('express');
const router = express.Router();
const { User } = require('../models');
const { requireAuth } = require('../middleware/auth');
const { sanitizePreferencesPatch, formatUserProfile } = require('../utils/validators');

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

module.exports = router;
