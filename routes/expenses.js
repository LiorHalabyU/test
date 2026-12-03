const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const router = express.Router();
const { ExpensesData, BuyMeCard, BuyMeCardTransaction } = require('../models');
const { requireAuth } = require('../middleware/auth');
const { isValidMonthStr, isValidDateStr, isPlainString, roundMoney } = require('../utils/validators');
const { withUserLock, runWithOptionalTransaction } = require('../utils/userLock');
const { getCibusMonthSummary, getTrailingAnalytics } = require('../services/expensesService');

const generateItemId = () => `exp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

// Single-query trailing analytics: GET /api/expenses/analytics?anchorMonth=YYYY-MM&count=12
router.get('/analytics', requireAuth, async (req, res, next) => {
  try {
    const { anchorMonth, count } = req.query;
    if (!isValidMonthStr(anchorMonth)) {
      return res.status(400).json({ success: false, message: 'anchorMonth must be in YYYY-MM format.' });
    }
    const series = await getTrailingAnalytics(req.user, anchorMonth, count);
    res.json({ success: true, series });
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

    const doc = await ExpensesData.findOne({ username: req.user.username, month }).lean();
    res.json(doc && doc.data ? doc.data : { fuel: [], food: [], other: [] });
  } catch (err) {
    next(err);
  }
});

// Server-authoritative item creation with Cibus budget capping
router.post('/:month/items', requireAuth, async (req, res, next) => {
  try {
    const { month } = req.params;
    if (!isValidMonthStr(month)) {
      return res.status(400).json({ success: false, message: 'Month must be in YYYY-MM format.' });
    }

    const { category, item } = req.body || {};
    if (!['food', 'fuel', 'other'].includes(category) || !item || typeof item !== 'object') {
      return res.status(400).json({ success: false, message: 'Valid category and item payload are required.' });
    }

    if (!isValidDateStr(item.date)) {
      return res.status(400).json({ success: false, message: 'A valid date (YYYY-MM-DD) is required.' });
    }

    const total = roundMoney(item.total);
    if (Number.isNaN(total) || total <= 0 || total > 1000000) {
      return res.status(400).json({ success: false, message: 'Amount must be greater than 0.' });
    }

    const result = await withUserLock(req.user.username, async () => {
      const { data: currentData, availableCibus } = await getCibusMonthSummary(req.user, month);
      const nowIso = new Date().toISOString();
      const id = generateItemId();
      let newEntry;

      if (category === 'fuel') {
        const station = isPlainString(item.station) ? item.station.trim().slice(0, 120) : '';
        if (!station) {
          const err = new Error('Station name is required.');
          err.statusCode = 400;
          throw err;
        }
        const pricePerLiter = item.pricePerLiter ? roundMoney(item.pricePerLiter) : 0;
        if (Number.isNaN(pricePerLiter) || pricePerLiter < 0 || pricePerLiter > 1000) {
          const err = new Error('Invalid price per liter.');
          err.statusCode = 400;
          throw err;
        }
        newEntry = { id, date: item.date, station, pricePerLiter, total, createdAt: nowIso };
      } else {
        const description = isPlainString(item.description) ? item.description.trim().slice(0, 200) : '';
        if (!description) {
          const err = new Error('Description is required.');
          err.statusCode = 400;
          throw err;
        }

        let isCibus = Boolean(item.isCibus);
        let cibusAmount;
        let remainderAmount;

        // Authoritative server-side Cibus budget enforcement
        if (isCibus) {
          if (availableCibus <= 0) {
            isCibus = false;
          } else if (total > availableCibus) {
            cibusAmount = availableCibus;
            remainderAmount = roundMoney(total - availableCibus);
          }
        }

        if (category === 'food') {
          newEntry = {
            id,
            date: item.date,
            description,
            isCibus,
            total,
            ...(typeof cibusAmount === 'number'
              ? { cibusAmount, regularFoodAmount: remainderAmount }
              : {}),
            createdAt: nowIso
          };
        } else {
          newEntry = {
            id,
            date: item.date,
            description,
            isCibus,
            isOutOfWork: Boolean(item.isOutOfWork),
            total,
            ...(typeof cibusAmount === 'number'
              ? { cibusAmount, regularOtherAmount: remainderAmount }
              : {}),
            createdAt: nowIso
          };
        }
      }

      const nextData = {
        ...currentData,
        [category]: [...currentData[category], newEntry]
      };

      await ExpensesData.findOneAndUpdate(
        { username: req.user.username, month },
        { $set: { data: nextData } },
        { upsert: true, new: true }
      );

      return { item: newEntry, data: nextData };
    });

    res.status(201).json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

// Atomic single-item deletion with linked BuyMe card cleanup
router.delete('/:month/items/:category/:itemId', requireAuth, async (req, res, next) => {
  try {
    const { month, category, itemId } = req.params;
    if (!isValidMonthStr(month)) {
      return res.status(400).json({ success: false, message: 'Month must be in YYYY-MM format.' });
    }
    if (!['food', 'fuel', 'other'].includes(category)) {
      return res.status(400).json({ success: false, message: 'Invalid expense category.' });
    }

    const updatedData = await withUserLock(req.user.username, async () => {
      return await runWithOptionalTransaction(async (session) => {
        const findQuery = ExpensesData.findOne({ username: req.user.username, month });
        if (session) findQuery.session(session);
        const doc = await findQuery.lean();

        const currentData =
          doc && doc.data
            ? {
                fuel: Array.isArray(doc.data.fuel) ? doc.data.fuel : [],
                food: Array.isArray(doc.data.food) ? doc.data.food : [],
                other: Array.isArray(doc.data.other) ? doc.data.other : []
              }
            : { fuel: [], food: [], other: [] };

        const targetItem = currentData[category].find((entry) => String(entry.id) === String(itemId));
        if (!targetItem) {
          return currentData;
        }

        const nextData = {
          ...currentData,
          [category]: currentData[category].filter((entry) => String(entry.id) !== String(itemId))
        };

        const updateOpts = { upsert: true, new: true };
        if (session) updateOpts.session = session;
        await ExpensesData.findOneAndUpdate(
          { username: req.user.username, month },
          { $set: { data: nextData } },
          updateOpts
        );

        // If a BuyMe Cibus purchase was deleted, remove its linked BuyMeCard & card transactions
        if (category === 'food' && targetItem.isBuyMeTopUp) {
          const orClauses = [{ linkedCibusTransactionId: targetItem.id }];
          const linkedCardId = targetItem.linkedBuyMeCardId || targetItem.linkedBuyMeTxId;
          if (linkedCardId && mongoose.Types.ObjectId.isValid(linkedCardId)) {
            orClauses.push({ _id: linkedCardId });
          }

          const cardFind = BuyMeCard.find({ username: req.user.username, $or: orClauses });
          if (session) cardFind.session(session);
          const cardsToRemove = await cardFind;
          const cardIds = cardsToRemove.map((c) => c._id);

          if (cardIds.length > 0) {
            const delTx = BuyMeCardTransaction.deleteMany({
              username: req.user.username,
              cardId: { $in: cardIds }
            });
            const delCard = BuyMeCard.deleteMany({
              username: req.user.username,
              _id: { $in: cardIds }
            });
            if (session) {
              delTx.session(session);
              delCard.session(session);
            }
            await delTx;
            await delCard;
          }
        }

        return nextData;
      });
    });

    res.json({ success: true, data: updatedData });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
