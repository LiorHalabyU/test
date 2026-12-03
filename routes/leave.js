const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { isValidDateStr } = require('../utils/validators');
const LeaveBalanceService = require('../services/leaveBalanceService');

router.get('/balance', requireAuth, async (req, res, next) => {
  try {
    const { date, excludeDay } = req.query;
    if (!isValidDateStr(date)) {
      return res.status(400).json({ success: false, message: 'A valid date (YYYY-MM-DD) is required.' });
    }

    const balanceData = await LeaveBalanceService.getLeaveBalance(
      req.user.username,
      date,
      excludeDay || null
    );
    res.json(balanceData);
  } catch (err) {
    next(err);
  }
});

router.post('/balance/preview', requireAuth, async (req, res, next) => {
  try {
    const { date, dayType, duration, existingDayId } = req.body || {};
    if (!isValidDateStr(date)) {
      return res.status(400).json({ success: false, message: 'A valid date (YYYY-MM-DD) is required.' });
    }
    if (!['regular', 'vacation', 'sick', 'half-holiday-vacation'].includes(dayType)) {
      return res.status(400).json({ success: false, message: 'Invalid dayType.' });
    }

    const previewData = await LeaveBalanceService.previewLeaveChange(
      req.user.username,
      date,
      dayType,
      duration || 'full',
      existingDayId || null
    );
    res.json(previewData);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
