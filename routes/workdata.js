const express = require('express');
const router = express.Router();
const { MonthData } = require('../models');
const { requireAuth } = require('../middleware/auth');
const { isValidMonthStr, sanitizeDayPayload } = require('../utils/validators');
const { withUserLock } = require('../utils/userLock');

// Batch fetch for ReportsPage: GET /api/workdata?months=2026-10,2026-11
router.get('/', requireAuth, async (req, res, next) => {
  try {
    const rawMonths = String(req.query.months || '');
    const months = [...new Set(rawMonths.split(',').map((m) => m.trim()).filter(Boolean))];

    if (months.length === 0 || months.length > 24) {
      return res.status(400).json({ success: false, message: 'Provide between 1 and 24 valid YYYY-MM months.' });
    }
    if (!months.every(isValidMonthStr)) {
      return res.status(400).json({ success: false, message: 'All months must be in YYYY-MM format.' });
    }

    const docs = await MonthData.find({
      username: req.user.username,
      month: { $in: months }
    }).lean();

    const result = {};
    for (const m of months) result[m] = {};
    for (const doc of docs) result[doc.month] = doc.data || {};

    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

router.get('/:month', requireAuth, async (req, res, next) => {
  try {
    const { month } = req.params;
    if (!isValidMonthStr(month)) {
      return res.status(400).json({ success: false, message: 'Month must be in YYYY-MM format.' });
    }

    const doc = await MonthData.findOne({ username: req.user.username, month }).lean();
    res.json(doc ? doc.data : {});
  } catch (err) {
    next(err);
  }
});

// Atomic single-day update: PUT /api/workdata/:month/days/:day
router.put('/:month/days/:day', requireAuth, async (req, res, next) => {
  try {
    const { month, day } = req.params;
    if (!isValidMonthStr(month)) {
      return res.status(400).json({ success: false, message: 'Month must be in YYYY-MM format.' });
    }

    const { data: sanitizedDay, error } = sanitizeDayPayload(day, req.body);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    await withUserLock(req.user.username, async () => {
      await MonthData.findOneAndUpdate(
        { username: req.user.username, month },
        { $set: { [`data.${sanitizedDay.day}`]: sanitizedDay } },
        { upsert: true, new: true }
      );
    });

    res.json({ success: true, day: sanitizedDay });
  } catch (err) {
    next(err);
  }
});

// Atomic batch custom target overrides: PATCH /api/workdata/:month/overrides
router.patch('/:month/overrides', requireAuth, async (req, res, next) => {
  try {
    const { month } = req.params;
    if (!isValidMonthStr(month)) {
      return res.status(400).json({ success: false, message: 'Month must be in YYYY-MM format.' });
    }

    const overrides = req.body && req.body.overrides;
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
      return res.status(400).json({ success: false, message: 'Overrides object is required.' });
    }

    const entries = Object.entries(overrides);
    if (entries.length === 0) {
      const existing = await MonthData.findOne({ username: req.user.username, month }).lean();
      return res.json({ success: true, data: existing ? existing.data : {} });
    }

    const validatedEntries = [];
    for (const [dayKey, rawVal] of entries) {
      const dayNum = Number(dayKey);
      if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) {
        return res.status(400).json({ success: false, message: `Invalid day key: ${dayKey}` });
      }
      if (rawVal === '' || rawVal === null || rawVal === undefined) {
        validatedEntries.push([dayNum, '']);
      } else {
        const numVal = Number(rawVal);
        if (Number.isNaN(numVal) || numVal < 0 || numVal > 24) {
          return res.status(400).json({ success: false, message: `Invalid custom target for day ${dayNum}.` });
        }
        validatedEntries.push([dayNum, numVal]);
      }
    }

    const updatedData = await withUserLock(req.user.username, async () => {
      const doc = await MonthData.findOne({ username: req.user.username, month }).lean();
      const currentData = doc && doc.data ? { ...doc.data } : {};

      const setPayload = {};
      for (const [dayNum, targetVal] of validatedEntries) {
        const existingDay = currentData[dayNum] || { day: dayNum, syncStatus: 'pending' };
        const nextDay = { ...existingDay, day: dayNum, customTarget: targetVal };
        currentData[dayNum] = nextDay;
        setPayload[`data.${dayNum}`] = nextDay;
      }

      await MonthData.findOneAndUpdate(
        { username: req.user.username, month },
        { $set: setPayload },
        { upsert: true, new: true }
      );

      return currentData;
    });

    res.json({ success: true, data: updatedData });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
