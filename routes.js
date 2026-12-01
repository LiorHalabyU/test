const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const router = express.Router();
const {
  User,
  MonthData,
  ExpensesData,
  SavedExpense,
  BuyMeTransaction,
  BuyMeCard,
  BuyMeCardTransaction
} = require('./models');
const LeaveBalanceService = require('./services/leaveBalanceService');

const defaultWorkdayHours = {
  0: 9, 1: 9, 2: 9, 3: 9, 4: 9
};

// --- Per-User Async Mutex for Concurrency Safety ---
const userLocks = new Map();

const withUserLock = async (username, fn) => {
  const prev = userLocks.get(username) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chained = prev.then(() => current);
  userLocks.set(username, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (userLocks.get(username) === chained) {
      userLocks.delete(username);
    }
  }
};

// --- Helper Utilities ---
const roundMoney = (val) => Math.round((Number(val) + Number.EPSILON) * 100) / 100;

const generateTxId = () => `bm_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

const getTodayDateStr = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

const isValidDateStr = (str) => typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);

const isCardExpired = (expirationDate, todayStr = getTodayDateStr()) => {
  if (!expirationDate || !isValidDateStr(expirationDate)) return false;
  return expirationDate < todayStr;
};

const isDateAfterWorkStart = (dateStr, workStartDate) => {
  if (!workStartDate) return true;
  const start = new Date(workStartDate);
  start.setHours(0, 0, 0, 0);
  const itemDate = new Date(dateStr);
  itemDate.setHours(0, 0, 0, 0);
  return itemDate >= start;
};

const getCibusPortionFromItem = (item) => {
  if (!item || !item.isCibus) return 0;
  const total = Number(item.total || 0);
  if (typeof item.cibusAmount === 'number' && !Number.isNaN(item.cibusAmount)) {
    return Math.max(0, Math.min(total, item.cibusAmount));
  }
  return total;
};

const getCibusMonthSummary = async (user, month, session = null) => {
  const query = ExpensesData.findOne({ username: user.username, month });
  if (session) query.session(session);
  const doc = await query;

  const data = doc && doc.data
      ? { fuel: doc.data.fuel || [], food: doc.data.food || [], other: doc.data.other || [] }
      : { fuel: [], food: [], other: [] };

  const foodCibusSpent = data.food
      .filter((item) => item.isCibus && isDateAfterWorkStart(item.date, user.workStartDate))
      .reduce((sum, item) => sum + getCibusPortionFromItem(item), 0);

  const otherCibusSpent = data.other
      .filter((item) => item.isCibus && isDateAfterWorkStart(item.date, user.workStartDate))
      .reduce((sum, item) => sum + getCibusPortionFromItem(item), 0);

  const cibusSpent = roundMoney(foodCibusSpent + otherCibusSpent);

  const budget = Number(user.cibusMonthlyBudget ?? 900);
  const availableCibus = roundMoney(Math.max(0, budget - cibusSpent));

  return { data, cibusSpent, budget, availableCibus };
};

// Runs fn(session) inside a MongoDB transaction if supported (replica set),
// otherwise runs fn(null) with application-level rollback support.
const runWithOptionalTransaction = async (fn) => {
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err) {
    const isStandaloneTxError =
        err &&
        (err.code === 20 ||
            (err.message && err.message.includes('Transaction numbers are only allowed on a replica set member')));
    if (isStandaloneTxError) {
      return await fn(null);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

// --- Safe, Idempotent Migration from Legacy Single-Balance BuyMeTransaction ---
const migrateLegacyBuyMeData = async (username) => {
  const legacyTxs = await BuyMeTransaction.find({
    username,
    migrated: { $ne: true }
  }).sort({ date: 1, createdAt: 1 }).lean();

  if (!legacyTxs.length) return;

  const migratedCardByLegacyId = new Map();
  const createdCards = [];

  // 1. Convert every historical deposit and positive adjustment into an individual BuyMeCard
  for (const tx of legacyTxs) {
    if (tx.type === 'deposit' || (tx.type === 'adjustment' && Number(tx.amount) > 0)) {
      const legacyId = tx._id.toString();
      let card = await BuyMeCard.findOne({ username, migratedFromTxId: legacyId });
      if (!card) {
        const isDeposit = tx.type === 'deposit';
        const defaultName =
            !tx.description || tx.description === 'BuyMe Top-up' || tx.description === 'Added to BuyMe'
                ? 'BuyMe Card'
                : tx.description;

        card = await BuyMeCard.create({
          username,
          name: isDeposit ? defaultName : (tx.description || 'Starting Balance Card'),
          initialAmount: roundMoney(tx.amount),
          date: tx.date,
          expirationDate: null,
          source: isDeposit ? 'cibus' : 'manual',
          cibusMonth: isDeposit ? tx.cibusMonth : null,
          linkedCibusTransactionId: isDeposit ? tx.linkedCibusTransactionId : null,
          personalCost: isDeposit ? roundMoney(tx.personalCost || 0) : 0,
          cibusContribution: isDeposit ? roundMoney(tx.cibusContribution || 0) : 0,
          cibusCompanyShareAtTime: isDeposit ? tx.cibusCompanyShareAtTime : null,
          migratedFromTxId: legacyId
        });
      }
      migratedCardByLegacyId.set(legacyId, card);
      createdCards.push({
        card,
        remaining: roundMoney(card.initialAmount)
      });
    }
  }

  // 2. Migrate historical withdrawals & negative adjustments safely:
  //    - If exactly ONE migrated card existed on or before tx.date with sufficient balance, link it reliably.
  //    - Otherwise, do NOT assign arbitrarily; preserve as an unassigned legacy transaction so totals stay exact.
  for (const tx of legacyTxs) {
    if (tx.type === 'withdrawal' || (tx.type === 'adjustment' && Number(tx.amount) < 0)) {
      const legacyId = tx._id.toString();
      const existing = await BuyMeCardTransaction.findOne({ username, migratedFromTxId: legacyId });
      if (!existing) {
        const absAmt = roundMoney(Math.abs(tx.amount));
        const eligible = createdCards.filter(
            (entry) => entry.card.date <= tx.date && entry.remaining + 0.001 >= absAmt
        );

        let assignedCardId = null;
        let isLegacyUnassigned = true;

        if (eligible.length === 1) {
          assignedCardId = eligible[0].card._id;
          eligible[0].remaining = roundMoney(eligible[0].remaining - absAmt);
          isLegacyUnassigned = false;
        }

        await BuyMeCardTransaction.create({
          username,
          cardId: assignedCardId,
          type: tx.type,
          amount: roundMoney(tx.amount),
          date: tx.date,
          description: tx.description || (tx.type === 'withdrawal' ? 'BuyMe Spending' : 'Balance Correction'),
          isLegacyUnassigned,
          migratedFromTxId: legacyId
        });
      }
    }
  }

  // 3. Mark legacy records as migrated (never deleting historical records)
  await BuyMeTransaction.updateMany(
      { _id: { $in: legacyTxs.map((t) => t._id) } },
      { $set: { migrated: true } }
  );
};

// --- Core Aggregation: Derive All Card Balances & Global Dashboard Summary ---
const buildBuyMeDashboardPayload = async (user, targetMonth) => {
  const username = user.username;
  const todayStr = getTodayDateStr();

  const [rawCards, rawTransactions] = await Promise.all([
    BuyMeCard.find({ username }).sort({ date: -1, createdAt: -1 }).lean(),
    BuyMeCardTransaction.find({ username }).sort({ date: -1, createdAt: -1 }).lean()
  ]);

  const txByCardId = new Map();
  const unassignedTransactions = [];

  for (const tx of rawTransactions) {
    if (tx.cardId) {
      const key = tx.cardId.toString();
      if (!txByCardId.has(key)) txByCardId.set(key, []);
      txByCardId.get(key).push(tx);
    } else {
      unassignedTransactions.push(tx);
    }
  }

  let activeCardsBalance = 0;
  let totalAllocated = 0;
  let totalSpent = 0;
  let totalAdjustments = 0;
  let totalPersonalCost = 0;
  let totalCibusContribution = 0;
  let expiredUnusedBalance = 0;

  let monthlyAllocated = 0;
  let monthlyPersonalCost = 0;
  let monthlyCibusContribution = 0;

  const cardLookup = new Map();

  const cards = rawCards.map((card) => {
    const idStr = card._id.toString();
    const cardTxs = txByCardId.get(idStr) || [];

    let cardSpent = 0;
    let cardAdjustments = 0;

    for (const tx of cardTxs) {
      const amt = Number(tx.amount || 0);
      if (tx.type === 'withdrawal') {
        cardSpent += amt;
      } else if (tx.type === 'adjustment') {
        cardAdjustments += amt;
      }
    }

    const initialAmount = roundMoney(card.initialAmount);
    const spentAmount = roundMoney(cardSpent);
    const adjustmentAmount = roundMoney(cardAdjustments);
    const remainingBalance = roundMoney(Math.max(0, initialAmount - spentAmount + adjustmentAmount));

    const expired = isCardExpired(card.expirationDate, todayStr);
    const fullyUsed = remainingBalance <= 0;
    const status = expired ? 'expired' : (fullyUsed ? 'used' : 'active');
    const inactiveReason = expired ? 'expired' : (fullyUsed ? 'fully_used' : null);

    const personalCost = roundMoney(card.personalCost || 0);
    const cibusContribution = roundMoney(card.cibusContribution || 0);
    const personalCostRatio = initialAmount > 0 ? personalCost / initialAmount : 0;

    totalAllocated += initialAmount;
    totalSpent += spentAmount;
    totalAdjustments += adjustmentAmount;
    totalPersonalCost += personalCost;
    totalCibusContribution += cibusContribution;

    if (status === 'active') {
      activeCardsBalance += remainingBalance;
    } else if (status === 'expired' && remainingBalance > 0) {
      expiredUnusedBalance += remainingBalance;
    }

    if (targetMonth && card.cibusMonth === targetMonth) {
      monthlyAllocated += initialAmount;
      monthlyPersonalCost += personalCost;
      monthlyCibusContribution += cibusContribution;
    }

    const enriched = {
      ...card,
      _id: idStr,
      initialAmount,
      spentAmount,
      adjustmentAmount,
      remainingBalance,
      personalCost,
      cibusContribution,
      personalCostRatio,
      status,
      isActive: status === 'active',
      isExpired: expired,
      inactiveReason,
      transactions: cardTxs.map((t) => ({
        ...t,
        _id: t._id.toString(),
        cardId: idStr,
        cardName: card.name || 'BuyMe Card',
        personalCostRatio
      }))
    };

    cardLookup.set(idStr, enriched);
    return enriched;
  });

  // Include any legacy unassigned withdrawals/adjustments so totals match prior history
  let unassignedSpent = 0;
  let unassignedAdj = 0;
  for (const tx of unassignedTransactions) {
    if (tx.type === 'withdrawal') unassignedSpent += Number(tx.amount || 0);
    if (tx.type === 'adjustment') unassignedAdj += Number(tx.amount || 0);
  }
  totalSpent += unassignedSpent;
  totalAdjustments += unassignedAdj;

  const currentBalance = roundMoney(Math.max(0, activeCardsBalance - unassignedSpent + unassignedAdj));

  const activeCards = cards.filter((c) => c.isActive);
  const inactiveCards = cards.filter((c) => !c.isActive);

  // Unified chronological history (card creations + card spending + adjustments)
  const unifiedHistory = [
    ...cards.map((c) => ({
      _id: `card_${c._id}`,
      entityId: c._id,
      cardId: c._id,
      cardName: c.name || 'BuyMe Card',
      type: 'card_created',
      source: c.source,
      amount: c.initialAmount,
      date: c.date,
      expirationDate: c.expirationDate,
      cibusMonth: c.cibusMonth,
      personalCost: c.personalCost,
      cibusContribution: c.cibusContribution,
      description: c.name || 'BuyMe Card',
      createdAt: c.createdAt
    })),
    ...rawTransactions.map((tx) => {
      const linkedCard = tx.cardId ? cardLookup.get(tx.cardId.toString()) : null;
      return {
        ...tx,
        _id: tx._id.toString(),
        entityId: tx._id.toString(),
        cardId: tx.cardId ? tx.cardId.toString() : null,
        cardName: linkedCard ? (linkedCard.name || 'BuyMe Card') : 'Legacy Balance',
        personalCostRatio: linkedCard ? linkedCard.personalCostRatio : (totalAllocated > 0 ? totalPersonalCost / totalAllocated : 0)
      };
    })
  ].sort((a, b) => {
    if (b.date !== a.date) return b.date.localeCompare(a.date);
    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
  });

  const { availableCibus, budget, cibusSpent } = await getCibusMonthSummary(user, targetMonth);

  return {
    success: true,
    enabled: true,
    summary: {
      currentBalance,
      totalAllocated: roundMoney(totalAllocated),
      totalSpent: roundMoney(totalSpent),
      totalAdjustments: roundMoney(totalAdjustments),
      totalPersonalCost: roundMoney(totalPersonalCost),
      totalCibusContribution: roundMoney(totalCibusContribution),
      expiredUnusedBalance: roundMoney(expiredUnusedBalance),
      unassignedLegacySpent: roundMoney(unassignedSpent),
      activeCardCount: activeCards.length,
      inactiveCardCount: inactiveCards.length
    },
    monthly: {
      month: targetMonth,
      allocated: roundMoney(monthlyAllocated),
      personalCost: roundMoney(monthlyPersonalCost),
      cibusContribution: roundMoney(monthlyCibusContribution)
    },
    cibus: {
      month: targetMonth,
      budget,
      spent: cibusSpent,
      available: availableCibus,
      companyShare: Number(user.cibusCompanyShare ?? 66.67)
    },
    cards,
    activeCards,
    inactiveCards,
    transactions: unifiedHistory
  };
};

// --- Auth & User Settings Endpoints ---

router.post('/api/auth/register', async (req, res) => {
  try {
    const { username, password } = req.body;
    const existing = await User.findOne({ username });
    if (existing) return res.status(400).json({ success: false, message: 'Username exists.' });

    const user = new User({
      username,
      password,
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
      leaveSettings: {
        annualVacationEntitlement: 15,
        annualSickEntitlement: 12,
        halfVacationDayDeduction: 0.5,
        halfHolidayVacationDeduction: 0.5
      }
    });
    await user.save();
    res.json({
      success: true,
      theme: user.theme,
      viewMode: user.viewMode,
      defaultStartTime: user.defaultStartTime,
      defaultEndTime: user.defaultEndTime,
      workdayHours: user.workdayHours,
      workStartDate: user.workStartDate,
      cibusCompanyShare: user.cibusCompanyShare,
      cibusMonthlyBudget: user.cibusMonthlyBudget,
      defaultMealPrice: user.defaultMealPrice,
      buyMeEnabled: Boolean(user.buyMeEnabled),
      leaveSettings: user.leaveSettings
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const user = await User.findOne({ username, password });
    if (!user) return res.status(401).json({ success: false, message: 'Invalid credentials.' });

    res.json({
      success: true,
      theme: user.theme || 'light',
      viewMode: user.viewMode || 'list',
      defaultStartTime: user.defaultStartTime || '09:00',
      defaultEndTime: user.defaultEndTime || '18:00',
      workdayHours: user.workdayHours || defaultWorkdayHours,
      workStartDate: user.workStartDate || '',
      cibusCompanyShare: user.cibusCompanyShare ?? 66.67,
      cibusMonthlyBudget: user.cibusMonthlyBudget ?? 900,
      defaultMealPrice: user.defaultMealPrice ?? 45,
      buyMeEnabled: Boolean(user.buyMeEnabled),
      leaveSettings: user.leaveSettings || {
        annualVacationEntitlement: 15,
        annualSickEntitlement: 12,
        halfVacationDayDeduction: 0.5,
        halfHolidayVacationDeduction: 0.5
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/api/auth/preferences/:username', async (req, res) => {
  try {
    const user = await User.findOne({ username: req.params.username });
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      theme: user.theme || 'light',
      viewMode: user.viewMode || 'list',
      defaultStartTime: user.defaultStartTime || '09:00',
      defaultEndTime: user.defaultEndTime || '18:00',
      workdayHours: user.workdayHours || defaultWorkdayHours,
      workStartDate: user.workStartDate || '',
      cibusCompanyShare: user.cibusCompanyShare ?? 66.67,
      cibusMonthlyBudget: user.cibusMonthlyBudget ?? 900,
      defaultMealPrice: user.defaultMealPrice ?? 45,
      buyMeEnabled: Boolean(user.buyMeEnabled),
      leaveSettings: user.leaveSettings || {
        annualVacationEntitlement: 15,
        annualSickEntitlement: 12,
        halfVacationDayDeduction: 0.5,
        halfHolidayVacationDeduction: 0.5
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/leave-settings', async (req, res) => {
  try {
    const { username, leaveSettings } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { leaveSettings } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/change-password', async (req, res) => {
  try {
    const { username, oldPassword, newPassword } = req.body;
    const user = await User.findOne({ username, password: oldPassword });
    if (!user) return res.status(401).json({ success: false, message: 'Invalid current password.' });

    user.password = newPassword;
    await user.save();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/theme', async (req, res) => {
  try {
    const { username, theme } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { theme } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/viewmode', async (req, res) => {
  try {
    const { username, viewMode } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { viewMode } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/default-hours', async (req, res) => {
  try {
    const { username, defaultStartTime, defaultEndTime } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { defaultStartTime, defaultEndTime } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/workday-hours', async (req, res) => {
  try {
    const { username, workdayHours } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { workdayHours } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/work-start-date', async (req, res) => {
  try {
    const { username, workStartDate } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { workStartDate } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/cibus-settings', async (req, res) => {
  try {
    const { username, cibusCompanyShare, cibusMonthlyBudget, defaultMealPrice } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { cibusCompanyShare, cibusMonthlyBudget, defaultMealPrice } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/auth/buyme-settings', async (req, res) => {
  try {
    const { username, buyMeEnabled } = req.body;
    await User.findOneAndUpdate(
        { username },
        { $set: { buyMeEnabled: Boolean(buyMeEnabled) } }
    );
    res.json({ success: true, buyMeEnabled: Boolean(buyMeEnabled) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- Leave Balance Endpoints ---
router.get('/api/leave/balance', async (req, res) => {
  try {
    const { username, date, excludeDay } = req.query;
    if (!username || !date) return res.status(400).json({ error: 'Missing required query params' });

    const balanceData = await LeaveBalanceService.getLeaveBalance(username, date, excludeDay);
    res.json(balanceData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/leave/balance/preview', async (req, res) => {
  try {
    const { username, date, dayType, duration, existingDayId } = req.body;
    const previewData = await LeaveBalanceService.previewLeaveChange(username, date, dayType, duration, existingDayId);
    res.json(previewData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Work Data Endpoints ---
router.get('/api/workdata/:username/:month', async (req, res) => {
  try {
    const doc = await MonthData.findOne({ username: req.params.username, month: req.params.month });
    res.json(doc ? doc.data : {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/workdata/:username/:month', async (req, res) => {
  try {
    const { username, month } = req.params;
    const dayData = req.body;

    let doc = await MonthData.findOne({ username, month });
    let currentData = doc ? doc.data : {};
    currentData[dayData.day] = dayData;

    await MonthData.findOneAndUpdate(
        { username, month },
        { $set: { data: currentData } },
        { upsert: true, new: true }
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Expenses Endpoints ---
router.get('/api/expenses/:username/:month', async (req, res) => {
  try {
    const doc = await ExpensesData.findOne({ username: req.params.username, month: req.params.month });
    res.json(doc ? doc.data : { fuel: [], food: [], other: [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/expenses/:username/:month', async (req, res) => {
  const { username, month } = req.params;
  const expensesData = req.body;

  try {
    await withUserLock(username, async () => {
      const existingDoc = await ExpensesData.findOne({ username, month });
      const prevFuel = (existingDoc && existingDoc.data && existingDoc.data.fuel) ? existingDoc.data.fuel : [];
      const prevFood = (existingDoc && existingDoc.data && existingDoc.data.food) ? existingDoc.data.food : [];
      const prevOther = (existingDoc && existingDoc.data && existingDoc.data.other) ? existingDoc.data.other : [];

      const prevFuelIds = new Set(prevFuel.map((item) => item.id));
      const prevFoodIds = new Set(prevFood.map((item) => item.id));
      const prevOtherIds = new Set(prevOther.map((item) => item.id));
      const nowIso = new Date().toISOString();

      // Stamp createdAt on any newly added item if not already provided, without modifying legacy items
      const ensureCreatedAt = (items, prevIds) =>
          Array.isArray(items)
              ? items.map((item) => (!item.createdAt && !prevIds.has(item.id) ? { ...item, createdAt: nowIso } : item))
              : [];

      const normalizedExpensesData = {
        fuel: ensureCreatedAt(expensesData && expensesData.fuel, prevFuelIds),
        food: ensureCreatedAt(expensesData && expensesData.food, prevFoodIds),
        other: ensureCreatedAt(expensesData && expensesData.other, prevOtherIds)
      };

      const nextFood = normalizedExpensesData.food;
      const nextIds = new Set(nextFood.map((item) => item.id));
      const removedBuyMeLinked = prevFood.filter(
          (item) => item.isBuyMeTopUp && !nextIds.has(item.id)
      );

      await runWithOptionalTransaction(async (session) => {
        const updateOpts = { upsert: true, new: true };
        if (session) updateOpts.session = session;

        await ExpensesData.findOneAndUpdate(
            { username, month },
            { $set: { data: normalizedExpensesData } },
            updateOpts
        );

        // If a BuyMe Card Cibus purchase was deleted from Monthly Expenses, remove its linked BuyMeCard & card transactions
        if (removedBuyMeLinked.length > 0) {
          const cibusTxIds = removedBuyMeLinked.map((item) => item.id).filter(Boolean);
          const cardIdsFromFood = removedBuyMeLinked
              .map((item) => item.linkedBuyMeCardId || item.linkedBuyMeTxId)
              .filter((id) => id && mongoose.Types.ObjectId.isValid(id));

          const findQuery = BuyMeCard.find({
            username,
            $or: [
              ...(cibusTxIds.length ? [{ linkedCibusTransactionId: { $in: cibusTxIds } }] : []),
              ...(cardIdsFromFood.length ? [{ _id: { $in: cardIdsFromFood } }] : [])
            ]
          });
          if (session) findQuery.session(session);
          const cardsToRemove = await findQuery;
          const cardObjectIds = cardsToRemove.map((c) => c._id);

          if (cardObjectIds.length > 0) {
            const delTxQuery = BuyMeCardTransaction.deleteMany({ username, cardId: { $in: cardObjectIds } });
            const delCardQuery = BuyMeCard.deleteMany({ username, _id: { $in: cardObjectIds } });
            if (session) {
              delTxQuery.session(session);
              delCardQuery.session(session);
            }
            await delTxQuery;
            await delCardQuery;
          }
        }
      });
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- BuyMe Individual Gift Cards Endpoints ---

// GET Dashboard Data (triggers safe automatic migration once if legacy records exist)
router.get('/api/buyme/:username', async (req, res) => {
  const { username } = req.params;
  const now = new Date();
  const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const month = req.query.month || defaultMonth;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      await migrateLegacyBuyMeData(username);
      const payload = await buildBuyMeDashboardPayload(user, month);
      return { status: 200, body: payload };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST Create a New Individual BuyMe Card (Atomically creates Cibus purchase when source === 'cibus')
router.post('/api/buyme/:username/cards', async (req, res) => {
  const { username } = req.params;
  const { amount, date, expirationDate, name, source = 'cibus', idempotencyKey, month } = req.body;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      await migrateLegacyBuyMeData(username);

      const parsedAmount = roundMoney(amount);
      if (!parsedAmount || parsedAmount <= 0 || isNaN(parsedAmount)) {
        return { status: 400, body: { success: false, message: 'Card amount must be greater than 0.' } };
      }
      if (!isValidDateStr(date)) {
        return { status: 400, body: { success: false, message: 'A valid creation date (YYYY-MM-DD) is required.' } };
      }
      const cleanExpDate = expirationDate && String(expirationDate).trim() ? String(expirationDate).trim() : null;
      if (cleanExpDate && !isValidDateStr(cleanExpDate)) {
        return { status: 400, body: { success: false, message: 'Expiration date must be in YYYY-MM-DD format.' } };
      }

      const cardSource = source === 'manual' ? 'manual' : 'cibus';
      const cardName = (name && String(name).trim()) ? String(name).trim() : 'BuyMe Card';
      const targetMonth = month || date.slice(0, 7);

      // Idempotency check to prevent duplicate card creation
      if (idempotencyKey) {
        const existingCard = await BuyMeCard.findOne({ username, idempotencyKey }).lean();
        if (existingCard) {
          const payload = await buildBuyMeDashboardPayload(user, targetMonth);
          return { status: 200, body: { ...payload, duplicate: true, card: existingCard } };
        }
      }

      const cibusMonth = cardSource === 'cibus' ? date.slice(0, 7) : null;
      const companyShare = Number(user.cibusCompanyShare ?? 66.67);
      const personalCost = cardSource === 'cibus'
          ? roundMoney(parsedAmount * ((100 - companyShare) / 100))
          : 0;
      const cibusContribution = cardSource === 'cibus'
          ? roundMoney(parsedAmount - personalCost)
          : 0;
      const cibusTxId = cardSource === 'cibus' ? generateTxId() : null;

      let createdCard = null;
      let updatedExpensesData = null;

      await runWithOptionalTransaction(async (session) => {
        if (cardSource === 'cibus') {
          const { data: currentExpenses, availableCibus } = await getCibusMonthSummary(user, cibusMonth, session);
          if (parsedAmount > availableCibus + 0.001) {
            const err = new Error(`Insufficient Cibus balance for ${cibusMonth}. Available: ₪${availableCibus.toFixed(2)}`);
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
            ...(idempotencyKey ? { idempotencyKey } : {})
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
            ...(idempotencyKey ? { idempotencyKey } : {})
          });
          await cardDoc.save(session ? { session } : {});
          createdCard = cardDoc.toObject();
        }
      });

      const payload = await buildBuyMeDashboardPayload(user, targetMonth);
      return {
        status: 200,
        body: {
          ...payload,
          card: createdCard,
          cibusMonth,
          expensesData: updatedExpensesData
        }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// PUT Update an Individual BuyMe Card (name, expirationDate, date, initialAmount)
router.put('/api/buyme/:username/cards/:cardId', async (req, res) => {
  const { username, cardId } = req.params;
  const { name, expirationDate, date, initialAmount, month } = req.body;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const card = await BuyMeCard.findOne({ _id: cardId, username });
      if (!card) return { status: 404, body: { success: false, message: 'BuyMe card not found.' } };

      const nextName = (name !== undefined && String(name).trim()) ? String(name).trim() : card.name;
      const nextDate = date !== undefined ? date : card.date;
      if (!isValidDateStr(nextDate)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      const nextExpDate = expirationDate === undefined
          ? card.expirationDate
          : (expirationDate && String(expirationDate).trim() ? String(expirationDate).trim() : null);
      if (nextExpDate && !isValidDateStr(nextExpDate)) {
        return { status: 400, body: { success: false, message: 'Expiration date must be in YYYY-MM-DD format.' } };
      }

      const nextAmount = initialAmount !== undefined ? roundMoney(initialAmount) : roundMoney(card.initialAmount);
      if (!nextAmount || nextAmount <= 0 || isNaN(nextAmount)) {
        return { status: 400, body: { success: false, message: 'Card initial amount must be greater than 0.' } };
      }

      // Ensure card balance doesn't go negative after editing initialAmount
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
          const share = card.cibusCompanyShareAtTime ?? Number(user.cibusCompanyShare ?? 66.67);
          const personalCost = roundMoney(nextAmount * ((100 - share) / 100));
          const cibusContribution = roundMoney(nextAmount - personalCost);

          const { data: targetExpenses, availableCibus } = await getCibusMonthSummary(user, newMonth, session);
          const effectiveAvailable = oldMonth === newMonth
              ? roundMoney(availableCibus + Number(card.initialAmount))
              : availableCibus;

          if (nextAmount > effectiveAvailable + 0.001) {
            const err = new Error(`Insufficient Cibus balance for ${newMonth}. Available: ₪${effectiveAvailable.toFixed(2)}`);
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
            const { data: oldExpenses } = await getCibusMonthSummary(user, oldMonth, session);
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
            createdAt: (existingCibusEntry && existingCibusEntry.createdAt)
                || (card.createdAt ? new Date(card.createdAt).toISOString() : new Date().toISOString())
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

      const targetMonth = month || card.cibusMonth || nextDate.slice(0, 7);
      const payload = await buildBuyMeDashboardPayload(user, targetMonth);
      return {
        status: 200,
        body: {
          ...payload,
          affectedCibusMonths
        }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// DELETE an Individual BuyMe Card (Atomically deletes its card transactions & linked Cibus purchase)
router.delete('/api/buyme/:username/cards/:cardId', async (req, res) => {
  const { username, cardId } = req.params;
  const targetMonthParam = req.query.month;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const card = await BuyMeCard.findOne({ _id: cardId, username });
      if (!card) return { status: 404, body: { success: false, message: 'BuyMe card not found.' } };

      const affectedCibusMonth = card.source === 'cibus' ? card.cibusMonth : null;

      await runWithOptionalTransaction(async (session) => {
        if (affectedCibusMonth) {
          const { data: monthExpenses } = await getCibusMonthSummary(user, affectedCibusMonth, session);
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

      const now = new Date();
      const targetMonth = targetMonthParam || affectedCibusMonth || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const payload = await buildBuyMeDashboardPayload(user, targetMonth);
      return {
        status: 200,
        body: {
          ...payload,
          affectedCibusMonth
        }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST Spend from a Specific Active BuyMe Card
router.post('/api/buyme/:username/cards/:cardId/spend', async (req, res) => {
  const { username, cardId } = req.params;
  const { amount, date, description, idempotencyKey, month } = req.body;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const parsedAmount = roundMoney(amount);
      if (!parsedAmount || parsedAmount <= 0 || isNaN(parsedAmount)) {
        return { status: 400, body: { success: false, message: 'Spending amount must be greater than 0.' } };
      }
      if (!isValidDateStr(date)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      const targetMonth = month || date.slice(0, 7);

      // Idempotency check
      if (idempotencyKey) {
        const existingTx = await BuyMeCardTransaction.findOne({ username, idempotencyKey }).lean();
        if (existingTx) {
          const payload = await buildBuyMeDashboardPayload(user, targetMonth);
          return { status: 200, body: { ...payload, duplicate: true, transaction: existingTx } };
        }
      }

      const card = await BuyMeCard.findOne({ _id: cardId, username }).lean();
      if (!card) {
        return { status: 404, body: { success: false, message: 'Selected BuyMe card was not found.' } };
      }

      if (isCardExpired(card.expirationDate)) {
        return { status: 400, body: { success: false, message: 'This card has expired and cannot be used for spending.' } };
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
        description: (description && String(description).trim()) ? String(description).trim() : 'BuyMe Spending',
        ...(idempotencyKey ? { idempotencyKey } : {})
      });

      const payload = await buildBuyMeDashboardPayload(user, targetMonth);
      return {
        status: 200,
        body: {
          ...payload,
          transaction: tx.toObject()
        }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST Adjust a Specific BuyMe Card Balance
router.post('/api/buyme/:username/cards/:cardId/adjust', async (req, res) => {
  const { username, cardId } = req.params;
  const { amount, date, description, month } = req.body;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const parsedAmount = roundMoney(amount);
      if (!parsedAmount || parsedAmount === 0 || isNaN(parsedAmount)) {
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
        description: (description && String(description).trim()) ? String(description).trim() : 'Balance Correction'
      });

      const targetMonth = month || date.slice(0, 7);
      const payload = await buildBuyMeDashboardPayload(user, targetMonth);
      return { status: 200, body: { ...payload, transaction: tx.toObject() } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PUT Edit a BuyMe Card Spending / Adjustment Transaction
router.put('/api/buyme/:username/transactions/:txId', async (req, res) => {
  const { username, txId } = req.params;
  const { amount, date, description, month } = req.body;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const tx = await BuyMeCardTransaction.findOne({ _id: txId, username });
      if (!tx) return { status: 404, body: { success: false, message: 'Transaction not found.' } };

      const parsedAmount = roundMoney(amount);
      if (isNaN(parsedAmount) || (tx.type === 'adjustment' ? parsedAmount === 0 : parsedAmount <= 0)) {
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
        tx.description = String(description).trim() || tx.description;
      }
      await tx.save();

      const targetMonth = month || date.slice(0, 7);
      const payload = await buildBuyMeDashboardPayload(user, targetMonth);
      return { status: 200, body: { ...payload, transaction: tx.toObject() } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE a BuyMe Card Spending / Adjustment Transaction
router.delete('/api/buyme/:username/transactions/:txId', async (req, res) => {
  const { username, txId } = req.params;
  const targetMonthParam = req.query.month;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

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
              body: { success: false, message: 'Cannot delete this adjustment because it would make the card balance negative.' }
            };
          }
        }
      }

      await BuyMeCardTransaction.deleteOne({ _id: tx._id, username });

      const now = new Date();
      const targetMonth = targetMonthParam || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const payload = await buildBuyMeDashboardPayload(user, targetMonth);
      return { status: 200, body: payload };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- Saved Expenses (Templates) Endpoints ---
router.get('/api/saved-expenses/:username', async (req, res) => {
  try {
    const templates = await SavedExpense.find({ username: req.params.username }).sort({ createdAt: -1 });
    res.json(templates);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/saved-expenses/:username', async (req, res) => {
  try {
    const template = new SavedExpense({
      ...req.body,
      username: req.params.username
    });
    await template.save();
    res.json(template);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/api/saved-expenses/:username/:id', async (req, res) => {
  try {
    const template = await SavedExpense.findOneAndUpdate(
        { _id: req.params.id, username: req.params.username },
        req.body,
        { new: true }
    );
    if (!template) return res.status(404).json({ error: 'Template not found' });
    res.json(template);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/api/saved-expenses/:username/:id', async (req, res) => {
  try {
    const result = await SavedExpense.findOneAndDelete({ _id: req.params.id, username: req.params.username });
    if (!result) return res.status(404).json({ error: 'Template not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
