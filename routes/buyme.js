const express = require('express');
const router = express.Router();
const { ExpensesData, BuyMeCard, BuyMeCardTransaction } = require('../models');
const { requireAuth } = require('../middleware/auth');
const { roundMoney, isValidDateStr, isValidMonthStr, isValidObjectId } = require('../utils/validators');
const { withUserLock, runWithOptionalTransaction } = require('../utils/userLock');
const { getCibusMonthSummary } = require('../services/expensesService');
const {
  generateTxId,
  isCardExpired,
  migrateLegacyBuyMeData,
  buildBuyMeDashboardPayload
} = require('../services/buyMeService');

const getDefaultMonth = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
};

const requireBuyMeEnabled = (req, res, next) => {
  if (!req.user.buyMeEnabled) {
    return res.status(403).json({ success: false, message: 'BuyMe feature is disabled.' });
  }
  next();
};

router.use(requireAuth, requireBuyMeEnabled);

// GET /api/buyme
router.get('/', async (req, res, next) => {
  try {
    const month = req.query.month && isValidMonthStr(req.query.month) ? req.query.month : getDefaultMonth();
    const payload = await withUserLock(req.user.username, async () => {
      await migrateLegacyBuyMeData(req.user.username);
      return await buildBuyMeDashboardPayload(req.user, month);
    });
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

// POST /api/buyme/cards
router.post('/cards', async (req, res, next) => {
  try {
    const { amount, date, expirationDate, name, source = 'cibus', idempotencyKey, month } = req.body || {};
    const username = req.user.username;

    const result = await withUserLock(username, async () => {
      await migrateLegacyBuyMeData(username);

      const parsedAmount = roundMoney(amount);
      if (!parsedAmount || parsedAmount <= 0 || Number.isNaN(parsedAmount)) {
        return { status: 400, body: { success: false, message: 'Card amount must be greater than 0.' } };
      }
      if (!isValidDateStr(date)) {
        return { status: 400, body: { success: false, message: 'A valid creation date (YYYY-MM-DD) is required.' } };
      }
      const cleanExpDate =
        expirationDate && String(expirationDate).trim() ? String(expirationDate).trim() : null;
      if (cleanExpDate && !isValidDateStr(cleanExpDate)) {
        return { status: 400, body: { success: false, message: 'Expiration date must be in YYYY-MM-DD format.' } };
      }

      const cardSource = source === 'manual' ? 'manual' : 'cibus';
      const cardName = name && String(name).trim() ? String(name).trim().slice(0, 120) : 'BuyMe Card';
      const targetMonth = month && isValidMonthStr(month) ? month : date.slice(0, 7);
      const cleanIdempotencyKey =
        typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim().slice(0, 120) : undefined;

      if (cleanIdempotencyKey) {
        const existingCard = await BuyMeCard.findOne({ username, idempotencyKey: cleanIdempotencyKey }).lean();
        if (existingCard) {
          const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
          return { status: 200, body: { ...payload, duplicate: true, card: existingCard } };
        }
      }

      const cibusMonth = cardSource === 'cibus' ? date.slice(0, 7) : null;
      const companyShare = Number(req.user.cibusCompanyShare ?? 66.67);
      const personalCost =
        cardSource === 'cibus' ? roundMoney(parsedAmount * ((100 - companyShare) / 100)) : 0;
      const cibusContribution =
        cardSource === 'cibus' ? roundMoney(parsedAmount - personalCost) : 0;
      const cibusTxId = cardSource === 'cibus' ? generateTxId() : null;

      let createdCard = null;
      let updatedExpensesData = null;

      await runWithOptionalTransaction(async (session) => {
        if (cardSource === 'cibus') {
          const { data: currentExpenses, availableCibus } = await getCibusMonthSummary(
            req.user,
            cibusMonth,
            session
          );
          if (parsedAmount > availableCibus + 0.001) {
            const err = new Error(
              `Insufficient Cibus balance for ${cibusMonth}. Available: ₪${availableCibus.toFixed(2)}`
            );
            err.statusCode = 400;
            throw err;
          }

          const cardDoc = new BuyMeCard({
            username,
            name: cardName,
            initialAmount: parsedAmount,
            date,
            expirationDate: cleanExpDate,
            source: 'cibus',
            cibusMonth,
            linkedCibusTransactionId: cibusTxId,
            personalCost,
            cibusContribution,
            cibusCompanyShareAtTime: companyShare,
            ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {})
          });
          await cardDoc.save(session ? { session } : {});
          createdCard = cardDoc.toObject();

          const cibusPurchase = {
            id: cibusTxId,
            date,
            description: cardName,
            isCibus: true,
            isBuyMeTopUp: true,
            transactionType: 'buyme_topup',
            linkedBuyMeCardId: cardDoc._id.toString(),
            total: parsedAmount,
            createdAt: cardDoc.createdAt ? cardDoc.createdAt.toISOString() : new Date().toISOString()
          };

          updatedExpensesData = {
            fuel: currentExpenses.fuel,
            food: [...currentExpenses.food, cibusPurchase],
            other: currentExpenses.other
          };

          try {
            const updateOpts = { upsert: true, new: true };
            if (session) updateOpts.session = session;
            await ExpensesData.findOneAndUpdate(
              { username, month: cibusMonth },
              { $set: { data: updatedExpensesData } },
              updateOpts
            );
          } catch (expensesErr) {
            if (!session && createdCard) {
              await BuyMeCard.deleteOne({ _id: createdCard._id });
            }
            throw expensesErr;
          }
        } else {
          const cardDoc = new BuyMeCard({
            username,
            name: cardName,
            initialAmount: parsedAmount,
            date,
            expirationDate: cleanExpDate,
            source: 'manual',
            cibusMonth: null,
            linkedCibusTransactionId: null,
            personalCost: 0,
            cibusContribution: 0,
            cibusCompanyShareAtTime: null,
            ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {})
          });
          await cardDoc.save(session ? { session } : {});
          createdCard = cardDoc.toObject();
        }
      });

      const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
      return {
        status: 201,
        body: { ...payload, card: createdCard, cibusMonth, expensesData: updatedExpensesData }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// PUT /api/buyme/cards/:cardId
router.put('/cards/:cardId', async (req, res, next) => {
  try {
    const { cardId } = req.params;
    if (!isValidObjectId(cardId)) {
      return res.status(400).json({ success: false, message: 'Invalid card ID.' });
    }

    const { name, expirationDate, date, initialAmount, month } = req.body || {};
    const username = req.user.username;

    const result = await withUserLock(username, async () => {
      const card = await BuyMeCard.findOne({ _id: cardId, username });
      if (!card) return { status: 404, body: { success: false, message: 'BuyMe card not found.' } };

      const nextName =
        name !== undefined && String(name).trim() ? String(name).trim().slice(0, 120) : card.name;
      const nextDate = date !== undefined ? date : card.date;
      if (!isValidDateStr(nextDate)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      const nextExpDate =
        expirationDate === undefined
          ? card.expirationDate
          : expirationDate && String(expirationDate).trim()
            ? String(expirationDate).trim()
            : null;
      if (nextExpDate && !isValidDateStr(nextExpDate)) {
        return { status: 400, body: { success: false, message: 'Expiration date must be in YYYY-MM-DD format.' } };
      }

      const nextAmount =
        initialAmount !== undefined ? roundMoney(initialAmount) : roundMoney(card.initialAmount);
      if (!nextAmount || nextAmount <= 0 || Number.isNaN(nextAmount)) {
        return { status: 400, body: { success: false, message: 'Card initial amount must be greater than 0.' } };
      }

      const cardTxs = await BuyMeCardTransaction.find({ username, cardId: card._id }).lean();
      let spent = 0;
      let adj = 0;
      for (const tx of cardTxs) {
        if (tx.type === 'withdrawal') spent += Number(tx.amount || 0);
        if (tx.type === 'adjustment') adj += Number(tx.amount || 0);
      }
      if (roundMoney(nextAmount - spent + adj) < -0.001) {
        return {
          status: 400,
          body: {
            success: false,
            message: `Initial amount cannot be less than net spent (₪${roundMoney(spent - adj).toFixed(2)}).`
          }
        };
      }

      const affectedCibusMonths = [];

      await runWithOptionalTransaction(async (session) => {
        if (card.source === 'cibus') {
          const oldMonth = card.cibusMonth;
          const newMonth = nextDate.slice(0, 7);
          const share = card.cibusCompanyShareAtTime ?? Number(req.user.cibusCompanyShare ?? 66.67);
          const personalCost = roundMoney(nextAmount * ((100 - share) / 100));
          const cibusContribution = roundMoney(nextAmount - personalCost);

          const { data: targetExpenses, availableCibus } = await getCibusMonthSummary(
            req.user,
            newMonth,
            session
          );
          const effectiveAvailable =
            oldMonth === newMonth
              ? roundMoney(availableCibus + Number(card.initialAmount))
              : availableCibus;

          if (nextAmount > effectiveAvailable + 0.001) {
            const err = new Error(
              `Insufficient Cibus balance for ${newMonth}. Available: ₪${effectiveAvailable.toFixed(2)}`
            );
            err.statusCode = 400;
            throw err;
          }

          const linkedId = card.linkedCibusTransactionId || generateTxId();
          const updateOpts = { upsert: true, new: true };
          if (session) updateOpts.session = session;

          let existingCibusEntry = targetExpenses.food.find(
            (f) => f.id === linkedId || f.linkedBuyMeCardId === cardId
          );

          if (oldMonth && oldMonth !== newMonth) {
            const { data: oldExpenses } = await getCibusMonthSummary(req.user, oldMonth, session);
            if (!existingCibusEntry) {
              existingCibusEntry = oldExpenses.food.find(
                (f) => f.id === linkedId || f.linkedBuyMeCardId === cardId
              );
            }
            const cleanedOld = {
              ...oldExpenses,
              food: oldExpenses.food.filter(
                (f) => f.id !== linkedId && f.linkedBuyMeCardId !== cardId
              )
            };
            await ExpensesData.findOneAndUpdate(
              { username, month: oldMonth },
              { $set: { data: cleanedOld } },
              updateOpts
            );
            affectedCibusMonths.push(oldMonth);
          }

          const filteredTargetFood = targetExpenses.food.filter(
            (f) => f.id !== linkedId && f.linkedBuyMeCardId !== cardId
          );
          const updatedCibusEntry = {
            id: linkedId,
            date: nextDate,
            description: nextName,
            isCibus: true,
            isBuyMeTopUp: true,
            transactionType: 'buyme_topup',
            linkedBuyMeCardId: cardId,
            total: nextAmount,
            createdAt:
              (existingCibusEntry && existingCibusEntry.createdAt) ||
              (card.createdAt ? new Date(card.createdAt).toISOString() : new Date().toISOString())
          };
          await ExpensesData.findOneAndUpdate(
            { username, month: newMonth },
            { $set: { data: { ...targetExpenses, food: [...filteredTargetFood, updatedCibusEntry] } } },
            updateOpts
          );
          affectedCibusMonths.push(newMonth);

          card.cibusMonth = newMonth;
          card.linkedCibusTransactionId = linkedId;
          card.personalCost = personalCost;
          card.cibusContribution = cibusContribution;
        }

        card.name = nextName;
        card.date = nextDate;
        card.expirationDate = nextExpDate;
        card.initialAmount = nextAmount;
        await card.save(session ? { session } : {});
      });

      const targetMonth =
        month && isValidMonthStr(month) ? month : card.cibusMonth || nextDate.slice(0, 7);
      const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
      return { status: 200, body: { ...payload, affectedCibusMonths } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/buyme/cards/:cardId
router.delete('/cards/:cardId', async (req, res, next) => {
  try {
    const { cardId } = req.params;
    if (!isValidObjectId(cardId)) {
      return res.status(400).json({ success: false, message: 'Invalid card ID.' });
    }

    const targetMonthParam = req.query.month;
    const username = req.user.username;

    const result = await withUserLock(username, async () => {
      const card = await BuyMeCard.findOne({ _id: cardId, username });
      if (!card) return { status: 404, body: { success: false, message: 'BuyMe card not found.' } };

      const affectedCibusMonth = card.source === 'cibus' ? card.cibusMonth : null;

      await runWithOptionalTransaction(async (session) => {
        if (affectedCibusMonth) {
          const { data: monthExpenses } = await getCibusMonthSummary(req.user, affectedCibusMonth, session);
          const updatedFood = monthExpenses.food.filter(
            (f) => f.id !== card.linkedCibusTransactionId && f.linkedBuyMeCardId !== cardId
          );
          const updateOpts = { upsert: true, new: true };
          if (session) updateOpts.session = session;
          await ExpensesData.findOneAndUpdate(
            { username, month: affectedCibusMonth },
            { $set: { data: { ...monthExpenses, food: updatedFood } } },
            updateOpts
          );
        }

        const delTxs = BuyMeCardTransaction.deleteMany({ username, cardId: card._id });
        const delCard = BuyMeCard.deleteOne({ _id: card._id, username });
        if (session) {
          delTxs.session(session);
          delCard.session(session);
        }
        await delTxs;
        await delCard;
      });

      const targetMonth =
        targetMonthParam && isValidMonthStr(targetMonthParam)
          ? targetMonthParam
          : affectedCibusMonth || getDefaultMonth();
      const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
      return { status: 200, body: { ...payload, affectedCibusMonth } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// POST /api/buyme/cards/:cardId/spend
router.post('/cards/:cardId/spend', async (req, res, next) => {
  try {
    const { cardId } = req.params;
    if (!isValidObjectId(cardId)) {
      return res.status(400).json({ success: false, message: 'Invalid card ID.' });
    }

    const { amount, date, description, idempotencyKey, month } = req.body || {};
    const username = req.user.username;

    const result = await withUserLock(username, async () => {
      const parsedAmount = roundMoney(amount);
      if (!parsedAmount || parsedAmount <= 0 || Number.isNaN(parsedAmount)) {
        return { status: 400, body: { success: false, message: 'Spending amount must be greater than 0.' } };
      }
      if (!isValidDateStr(date)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      const targetMonth = month && isValidMonthStr(month) ? month : date.slice(0, 7);
      const cleanIdempotencyKey =
        typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim().slice(0, 120) : undefined;

      if (cleanIdempotencyKey) {
        const existingTx = await BuyMeCardTransaction.findOne({
          username,
          idempotencyKey: cleanIdempotencyKey
        }).lean();
        if (existingTx) {
          const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
          return { status: 200, body: { ...payload, duplicate: true, transaction: existingTx } };
        }
      }

      const card = await BuyMeCard.findOne({ _id: cardId, username }).lean();
      if (!card) {
        return { status: 404, body: { success: false, message: 'Selected BuyMe card was not found.' } };
      }

      if (isCardExpired(card.expirationDate)) {
        return {
          status: 400,
          body: { success: false, message: 'This card has expired and cannot be used for spending.' }
        };
      }

      const cardTxs = await BuyMeCardTransaction.find({ username, cardId: card._id }).lean();
      let spent = 0;
      let adj = 0;
      for (const t of cardTxs) {
        if (t.type === 'withdrawal') spent += Number(t.amount || 0);
        if (t.type === 'adjustment') adj += Number(t.amount || 0);
      }
      const cardRemaining = roundMoney(card.initialAmount - spent + adj);

      if (cardRemaining <= 0) {
        return { status: 400, body: { success: false, message: 'This card is already fully used.' } };
      }
      if (parsedAmount > cardRemaining + 0.001) {
        return {
          status: 400,
          body: {
            success: false,
            message: `Insufficient funds on "${card.name || 'BuyMe Card'}". Available: ₪${cardRemaining.toFixed(2)}`
          }
        };
      }

      const tx = await BuyMeCardTransaction.create({
        username,
        cardId: card._id,
        type: 'withdrawal',
        amount: parsedAmount,
        date,
        description:
          description && String(description).trim()
            ? String(description).trim().slice(0, 200)
            : 'BuyMe Spending',
        ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {})
      });

      const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
      return { status: 201, body: { ...payload, transaction: tx.toObject() } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// POST /api/buyme/cards/:cardId/adjust
router.post('/cards/:cardId/adjust', async (req, res, next) => {
  try {
    const { cardId } = req.params;
    if (!isValidObjectId(cardId)) {
      return res.status(400).json({ success: false, message: 'Invalid card ID.' });
    }

    const { amount, date, description, month } = req.body || {};
    const username = req.user.username;

    const result = await withUserLock(username, async () => {
      const parsedAmount = roundMoney(amount);
      if (!parsedAmount || parsedAmount === 0 || Number.isNaN(parsedAmount)) {
        return { status: 400, body: { success: false, message: 'Adjustment amount must be non-zero.' } };
      }
      if (!isValidDateStr(date)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      const card = await BuyMeCard.findOne({ _id: cardId, username }).lean();
      if (!card) return { status: 404, body: { success: false, message: 'BuyMe card not found.' } };

      const cardTxs = await BuyMeCardTransaction.find({ username, cardId: card._id }).lean();
      let spent = 0;
      let adj = 0;
      for (const t of cardTxs) {
        if (t.type === 'withdrawal') spent += Number(t.amount || 0);
        if (t.type === 'adjustment') adj += Number(t.amount || 0);
      }
      const cardRemaining = roundMoney(card.initialAmount - spent + adj);

      if (cardRemaining + parsedAmount < -0.001) {
        return {
          status: 400,
          body: {
            success: false,
            message: `Adjustment would result in a negative balance on this card. Available: ₪${cardRemaining.toFixed(2)}`
          }
        };
      }

      const tx = await BuyMeCardTransaction.create({
        username,
        cardId: card._id,
        type: 'adjustment',
        amount: parsedAmount,
        date,
        description:
          description && String(description).trim()
            ? String(description).trim().slice(0, 200)
            : 'Balance Correction'
      });

      const targetMonth = month && isValidMonthStr(month) ? month : date.slice(0, 7);
      const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
      return { status: 201, body: { ...payload, transaction: tx.toObject() } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// PUT /api/buyme/transactions/:txId
router.put('/transactions/:txId', async (req, res, next) => {
  try {
    const { txId } = req.params;
    if (!isValidObjectId(txId)) {
      return res.status(400).json({ success: false, message: 'Invalid transaction ID.' });
    }

    const { amount, date, description, month } = req.body || {};
    const username = req.user.username;

    const result = await withUserLock(username, async () => {
      const tx = await BuyMeCardTransaction.findOne({ _id: txId, username });
      if (!tx) return { status: 404, body: { success: false, message: 'Transaction not found.' } };

      const parsedAmount = roundMoney(amount);
      if (Number.isNaN(parsedAmount) || (tx.type === 'adjustment' ? parsedAmount === 0 : parsedAmount <= 0)) {
        return { status: 400, body: { success: false, message: 'Invalid transaction amount.' } };
      }
      if (!isValidDateStr(date)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      if (tx.cardId) {
        const card = await BuyMeCard.findOne({ _id: tx.cardId, username }).lean();
        if (!card) return { status: 404, body: { success: false, message: 'Associated card not found.' } };

        const allCardTxs = await BuyMeCardTransaction.find({ username, cardId: tx.cardId }).lean();
        let spent = 0;
        let adj = 0;
        for (const item of allCardTxs) {
          const effectiveAmt = item._id.toString() === txId ? parsedAmount : Number(item.amount || 0);
          if (item.type === 'withdrawal') spent += effectiveAmt;
          if (item.type === 'adjustment') adj += effectiveAmt;
        }
        if (roundMoney(card.initialAmount - spent + adj) < -0.001) {
          return {
            status: 400,
            body: { success: false, message: 'This edit exceeds the available balance on the associated card.' }
          };
        }
      }

      tx.amount = parsedAmount;
      tx.date = date;
      if (description !== undefined) {
        tx.description = String(description).trim().slice(0, 200) || tx.description;
      }
      await tx.save();

      const targetMonth = month && isValidMonthStr(month) ? month : date.slice(0, 7);
      const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
      return { status: 200, body: { ...payload, transaction: tx.toObject() } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/buyme/transactions/:txId
router.delete('/transactions/:txId', async (req, res, next) => {
  try {
    const { txId } = req.params;
    if (!isValidObjectId(txId)) {
      return res.status(400).json({ success: false, message: 'Invalid transaction ID.' });
    }

    const targetMonthParam = req.query.month;
    const username = req.user.username;

    const result = await withUserLock(username, async () => {
      const tx = await BuyMeCardTransaction.findOne({ _id: txId, username });
      if (!tx) return { status: 404, body: { success: false, message: 'Transaction not found.' } };

      if (tx.cardId && tx.type === 'adjustment' && Number(tx.amount) > 0) {
        const card = await BuyMeCard.findOne({ _id: tx.cardId, username }).lean();
        if (card) {
          const remainingTxs = await BuyMeCardTransaction.find({
            username,
            cardId: tx.cardId,
            _id: { $ne: tx._id }
          }).lean();
          let spent = 0;
          let adj = 0;
          for (const item of remainingTxs) {
            if (item.type === 'withdrawal') spent += Number(item.amount || 0);
            if (item.type === 'adjustment') adj += Number(item.amount || 0);
          }
          if (roundMoney(card.initialAmount - spent + adj) < -0.001) {
            return {
              status: 400,
              body: {
                success: false,
                message: 'Cannot delete this adjustment because it would make the card balance negative.'
              }
            };
          }
        }
      }

      await BuyMeCardTransaction.deleteOne({ _id: tx._id, username });

      const targetMonth =
        targetMonthParam && isValidMonthStr(targetMonthParam) ? targetMonthParam : getDefaultMonth();
      const payload = await buildBuyMeDashboardPayload(req.user, targetMonth);
      return { status: 200, body: payload };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
