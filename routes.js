const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const router = express.Router();
const { User, MonthData, ExpensesData, SavedExpense, BuyMeTransaction } = require('./models');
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

// --- Helper Utilities for BuyMe & Cibus ---
const roundMoney = (val) => Math.round((Number(val) + Number.EPSILON) * 100) / 100;

const generateTxId = () => `bm_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

const isDateAfterWorkStart = (dateStr, workStartDate) => {
  if (!workStartDate) return true;
  const start = new Date(workStartDate);
  start.setHours(0, 0, 0, 0);
  const itemDate = new Date(dateStr);
  itemDate.setHours(0, 0, 0, 0);
  return itemDate >= start;
};

const getCibusMonthSummary = async (user, month, session = null) => {
  const query = ExpensesData.findOne({ username: user.username, month });
  if (session) query.session(session);
  const doc = await query;

  const data = doc && doc.data
      ? { fuel: doc.data.fuel || [], food: doc.data.food || [], other: doc.data.other || [] }
      : { fuel: [], food: [], other: [] };

  const cibusSpent = roundMoney(
      data.food
          .filter((item) => item.isCibus && isDateAfterWorkStart(item.date, user.workStartDate))
          .reduce((sum, item) => sum + Number(item.total || 0), 0)
  );

  const budget = Number(user.cibusMonthlyBudget ?? 900);
  const availableCibus = roundMoney(Math.max(0, budget - cibusSpent));

  return { data, cibusSpent, budget, availableCibus };
};

const computeBuyMeSummary = (transactions, targetMonth = null) => {
  let currentBalance = 0;
  let totalAllocated = 0;
  let totalSpent = 0;
  let totalAdjustments = 0;
  let totalPersonalCost = 0;
  let totalCibusContribution = 0;

  let monthlyAllocated = 0;
  let monthlyPersonalCost = 0;
  let monthlyCibusContribution = 0;

  for (const tx of transactions) {
    const amt = Number(tx.amount || 0);
    if (tx.type === 'deposit') {
      currentBalance += amt;
      totalAllocated += amt;
      totalPersonalCost += Number(tx.personalCost || 0);
      totalCibusContribution += Number(tx.cibusContribution || 0);

      if (targetMonth && tx.cibusMonth === targetMonth) {
        monthlyAllocated += amt;
        monthlyPersonalCost += Number(tx.personalCost || 0);
        monthlyCibusContribution += Number(tx.cibusContribution || 0);
      }
    } else if (tx.type === 'withdrawal') {
      currentBalance -= amt;
      totalSpent += amt;
    } else if (tx.type === 'adjustment') {
      currentBalance += amt;
      totalAdjustments += amt;
    }
  }

  return {
    summary: {
      currentBalance: roundMoney(currentBalance),
      totalAllocated: roundMoney(totalAllocated),
      totalSpent: roundMoney(totalSpent),
      totalAdjustments: roundMoney(totalAdjustments),
      totalPersonalCost: roundMoney(totalPersonalCost),
      totalCibusContribution: roundMoney(totalCibusContribution)
    },
    monthly: {
      month: targetMonth,
      allocated: roundMoney(monthlyAllocated),
      personalCost: roundMoney(monthlyPersonalCost),
      cibusContribution: roundMoney(monthlyCibusContribution)
    }
  };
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

// --- Auth & User Settings Endpoints ---

// Register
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

// Login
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

// Update Leave Settings
router.post('/api/auth/leave-settings', async (req, res) => {
  try {
    const { username, leaveSettings } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { leaveSettings } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Change Password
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

// Update Theme
router.post('/api/auth/theme', async (req, res) => {
  try {
    const { username, theme } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { theme } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update View Mode
router.post('/api/auth/viewmode', async (req, res) => {
  try {
    const { username, viewMode } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { viewMode } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update Default Hours (Global fallback)
router.post('/api/auth/default-hours', async (req, res) => {
  try {
    const { username, defaultStartTime, defaultEndTime } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { defaultStartTime, defaultEndTime } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update Specific Workday Target Hours
router.post('/api/auth/workday-hours', async (req, res) => {
  try {
    const { username, workdayHours } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { workdayHours } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update Work Start Date
router.post('/api/auth/work-start-date', async (req, res) => {
  try {
    const { username, workStartDate } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { workStartDate } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update Cibus Settings
router.post('/api/auth/cibus-settings', async (req, res) => {
  try {
    const { username, cibusCompanyShare, cibusMonthlyBudget, defaultMealPrice } = req.body;
    await User.findOneAndUpdate({ username }, { $set: { cibusCompanyShare, cibusMonthlyBudget, defaultMealPrice } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update BuyMe Feature Toggle (Never deletes historical data)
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
    if (!username || !date) return res.status(400).json({ error: "Missing required query params" });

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
      const prevFood = (existingDoc && existingDoc.data && existingDoc.data.food) ? existingDoc.data.food : [];
      const nextFood = (expensesData && expensesData.food) ? expensesData.food : [];

      const nextIds = new Set(nextFood.map((item) => item.id));
      const removedBuyMeLinked = prevFood.filter(
          (item) => item.isBuyMeTopUp && item.linkedBuyMeTxId && !nextIds.has(item.id)
      );

      await runWithOptionalTransaction(async (session) => {
        const updateOpts = { upsert: true, new: true };
        if (session) updateOpts.session = session;

        await ExpensesData.findOneAndUpdate(
            { username, month },
            { $set: { data: expensesData } },
            updateOpts
        );

        // Keep BuyMe history in sync if a BuyMe Top-up Cibus purchase was deleted from the Cibus view
        if (removedBuyMeLinked.length > 0) {
          const buyMeIds = removedBuyMeLinked.map((item) => item.linkedBuyMeTxId);
          const deleteQuery = BuyMeTransaction.deleteMany({
            username,
            _id: { $in: buyMeIds }
          });
          if (session) deleteQuery.session(session);
          await deleteQuery;
        }
      });
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- BuyMe Balance Endpoints ---

// Get BuyMe Dashboard Data (persistent balance, monthly summary, available Cibus, full history)
router.get('/api/buyme/:username', async (req, res) => {
  try {
    const { username } = req.params;
    const now = new Date();
    const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const month = req.query.month || defaultMonth;

    const user = await User.findOne({ username });
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    if (!user.buyMeEnabled) {
      return res.status(403).json({ success: false, message: 'BuyMe feature is disabled.' });
    }

    const transactions = await BuyMeTransaction.find({ username }).sort({ date: -1, createdAt: -1 }).lean();
    const { summary, monthly } = computeBuyMeSummary(transactions, month);
    const { availableCibus, budget, cibusSpent } = await getCibusMonthSummary(user, month);

    res.json({
      success: true,
      enabled: true,
      summary,
      monthly,
      cibus: {
        month,
        budget,
        spent: cibusSpent,
        available: availableCibus,
        companyShare: Number(user.cibusCompanyShare ?? 66.67)
      },
      transactions
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Atomic BuyMe Top-Up (Creates real Cibus purchase + linked BuyMe deposit)
router.post('/api/buyme/:username/topup', async (req, res) => {
  const { username } = req.params;
  const { amount, date, description, idempotencyKey } = req.body;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const parsedAmount = roundMoney(amount);
      if (!parsedAmount || parsedAmount <= 0 || isNaN(parsedAmount)) {
        return { status: 400, body: { success: false, message: 'Top-up amount must be greater than 0.' } };
      }
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      // Idempotency check to prevent duplicate allocations
      if (idempotencyKey) {
        const existing = await BuyMeTransaction.findOne({ username, idempotencyKey }).lean();
        if (existing) {
          const allTxs = await BuyMeTransaction.find({ username }).sort({ date: -1, createdAt: -1 }).lean();
          const cibusMonth = existing.cibusMonth || date.slice(0, 7);
          const { summary, monthly } = computeBuyMeSummary(allTxs, cibusMonth);
          const { data: expensesData, availableCibus, budget, cibusSpent } = await getCibusMonthSummary(user, cibusMonth);
          return {
            status: 200,
            body: {
              success: true,
              duplicate: true,
              transaction: existing,
              expensesData,
              summary,
              monthly,
              cibus: { month: cibusMonth, budget, spent: cibusSpent, available: availableCibus, companyShare: Number(user.cibusCompanyShare ?? 66.67) },
              transactions: allTxs
            }
          };
        }
      }

      const cibusMonth = date.slice(0, 7);
      const companyShare = Number(user.cibusCompanyShare ?? 66.67);
      const personalParticipation = (100 - companyShare) / 100;
      const personalCost = roundMoney(parsedAmount * personalParticipation);
      const cibusContribution = roundMoney(parsedAmount - personalCost);
      const cibusTxId = generateTxId();
      const txDescription = (description && description.trim()) ? description.trim() : 'BuyMe Top-up';

      let createdBuyMeTx = null;
      let updatedExpensesData = null;

      await runWithOptionalTransaction(async (session) => {
        const { data: currentExpenses, availableCibus } = await getCibusMonthSummary(user, cibusMonth, session);

        if (parsedAmount > availableCibus + 0.001) {
          const err = new Error(`Insufficient Cibus balance for ${cibusMonth}. Available: ₪${availableCibus.toFixed(2)}`);
          err.statusCode = 400;
          throw err;
        }

        // Operation B (prepare persistent BuyMe deposit)
        const buyMeDoc = new BuyMeTransaction({
          username,
          type: 'deposit',
          amount: parsedAmount,
          date,
          cibusMonth,
          linkedCibusTransactionId: cibusTxId,
          personalCost,
          cibusContribution,
          cibusCompanyShareAtTime: companyShare,
          description: txDescription,
          ...(idempotencyKey ? { idempotencyKey } : {})
        });

        await buyMeDoc.save(session ? { session } : {});
        createdBuyMeTx = buyMeDoc.toObject();

        // Operation A (create actual Cibus purchase inside ExpensesData.data.food)
        const cibusPurchase = {
          id: cibusTxId,
          date,
          description: txDescription,
          isCibus: true,
          isBuyMeTopUp: true,
          transactionType: 'buyme_topup',
          linkedBuyMeTxId: buyMeDoc._id.toString(),
          total: parsedAmount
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
          // Manual rollback for standalone MongoDB when no replica-set session is active
          if (!session && createdBuyMeTx) {
            await BuyMeTransaction.deleteOne({ _id: createdBuyMeTx._id });
          }
          throw expensesErr;
        }
      });

      const allTxs = await BuyMeTransaction.find({ username }).sort({ date: -1, createdAt: -1 }).lean();
      const { summary, monthly } = computeBuyMeSummary(allTxs, cibusMonth);
      const { availableCibus, budget, cibusSpent } = await getCibusMonthSummary(user, cibusMonth);

      return {
        status: 200,
        body: {
          success: true,
          transaction: createdBuyMeTx,
          expensesData: updatedExpensesData,
          cibusMonth,
          summary,
          monthly,
          cibus: {
            month: cibusMonth,
            budget,
            spent: cibusSpent,
            available: availableCibus,
            companyShare
          },
          transactions: allTxs
        }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// BuyMe Withdrawal / Spending (Does NOT modify historical Cibus transactions)
router.post('/api/buyme/:username/withdraw', async (req, res) => {
  const { username } = req.params;
  const { amount, date, description, month } = req.body;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const parsedAmount = roundMoney(amount);
      if (!parsedAmount || parsedAmount <= 0 || isNaN(parsedAmount)) {
        return { status: 400, body: { success: false, message: 'Withdrawal amount must be greater than 0.' } };
      }
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      const existingTxs = await BuyMeTransaction.find({ username }).lean();
      const { summary: currentSummary } = computeBuyMeSummary(existingTxs);

      if (parsedAmount > currentSummary.currentBalance + 0.001) {
        return {
          status: 400,
          body: {
            success: false,
            message: `Insufficient BuyMe balance. Available: ₪${currentSummary.currentBalance.toFixed(2)}`
          }
        };
      }

      const tx = new BuyMeTransaction({
        username,
        type: 'withdrawal',
        amount: parsedAmount,
        date,
        cibusMonth: null,
        linkedCibusTransactionId: null,
        personalCost: 0,
        cibusContribution: 0,
        description: (description && description.trim()) ? description.trim() : 'BuyMe Spending'
      });
      await tx.save();

      const targetMonth = month || date.slice(0, 7);
      const allTxs = await BuyMeTransaction.find({ username }).sort({ date: -1, createdAt: -1 }).lean();
      const { summary, monthly } = computeBuyMeSummary(allTxs, targetMonth);

      return {
        status: 200,
        body: {
          success: true,
          transaction: tx.toObject(),
          summary,
          monthly,
          transactions: allTxs
        }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// BuyMe Balance Adjustment (Audit-trailed positive or negative correction)
router.post('/api/buyme/:username/adjust', async (req, res) => {
  const { username } = req.params;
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
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      const existingTxs = await BuyMeTransaction.find({ username }).lean();
      const { summary: currentSummary } = computeBuyMeSummary(existingTxs);

      if (currentSummary.currentBalance + parsedAmount < -0.001) {
        return {
          status: 400,
          body: {
            success: false,
            message: `Adjustment would result in a negative balance. Current balance: ₪${currentSummary.currentBalance.toFixed(2)}`
          }
        };
      }

      const tx = new BuyMeTransaction({
        username,
        type: 'adjustment',
        amount: parsedAmount,
        date,
        cibusMonth: null,
        linkedCibusTransactionId: null,
        personalCost: 0,
        cibusContribution: 0,
        description: (description && description.trim()) ? description.trim() : 'Balance Adjustment'
      });
      await tx.save();

      const targetMonth = month || date.slice(0, 7);
      const allTxs = await BuyMeTransaction.find({ username }).sort({ date: -1, createdAt: -1 }).lean();
      const { summary, monthly } = computeBuyMeSummary(allTxs, targetMonth);

      return {
        status: 200,
        body: {
          success: true,
          transaction: tx.toObject(),
          summary,
          monthly,
          transactions: allTxs
        }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Edit BuyMe Transaction (Maintains linked Cibus transaction & balance integrity)
router.put('/api/buyme/:username/transactions/:id', async (req, res) => {
  const { username, id } = req.params;
  const { amount, date, description, month } = req.body;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const existingTx = await BuyMeTransaction.findOne({ _id: id, username });
      if (!existingTx) return { status: 404, body: { success: false, message: 'Transaction not found.' } };

      const parsedAmount = roundMoney(amount);
      if (isNaN(parsedAmount) || (existingTx.type === 'adjustment' ? parsedAmount === 0 : parsedAmount <= 0)) {
        return { status: 400, body: { success: false, message: 'Invalid transaction amount.' } };
      }
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { status: 400, body: { success: false, message: 'A valid date (YYYY-MM-DD) is required.' } };
      }

      // Validate that BuyMe balance won't become negative after edit
      const allTxsBefore = await BuyMeTransaction.find({ username }).lean();
      const simulatedTxs = allTxsBefore.map((t) =>
          t._id.toString() === id ? { ...t, amount: parsedAmount } : t
      );
      const { summary: simulatedSummary } = computeBuyMeSummary(simulatedTxs);
      if (simulatedSummary.currentBalance < -0.001) {
        return {
          status: 400,
          body: { success: false, message: 'This edit would result in a negative BuyMe balance.' }
        };
      }

      const nextDescription = (description !== undefined && description.trim())
          ? description.trim()
          : existingTx.description;

      let affectedCibusMonths = [];

      await runWithOptionalTransaction(async (session) => {
        if (existingTx.type === 'deposit') {
          const oldMonth = existingTx.cibusMonth;
          const newMonth = date.slice(0, 7);
          const share = existingTx.cibusCompanyShareAtTime ?? Number(user.cibusCompanyShare ?? 66.67);
          const personalCost = roundMoney(parsedAmount * ((100 - share) / 100));
          const cibusContribution = roundMoney(parsedAmount - personalCost);

          // Check Cibus budget availability in target month
          const { data: targetExpenses, availableCibus } = await getCibusMonthSummary(user, newMonth, session);
          const effectiveAvailable = oldMonth === newMonth
              ? roundMoney(availableCibus + Number(existingTx.amount))
              : availableCibus;

          if (parsedAmount > effectiveAvailable + 0.001) {
            const err = new Error(`Insufficient Cibus balance for ${newMonth}. Available: ₪${effectiveAvailable.toFixed(2)}`);
            err.statusCode = 400;
            throw err;
          }

          const linkedId = existingTx.linkedCibusTransactionId || generateTxId();

          // Update Cibus ExpensesData
          const updateOpts = { upsert: true, new: true };
          if (session) updateOpts.session = session;

          if (oldMonth && oldMonth !== newMonth) {
            const { data: oldExpenses } = await getCibusMonthSummary(user, oldMonth, session);
            const cleanedOld = {
              ...oldExpenses,
              food: oldExpenses.food.filter((f) => f.id !== linkedId && f.linkedBuyMeTxId !== id)
            };
            await ExpensesData.findOneAndUpdate(
                { username, month: oldMonth },
                { $set: { data: cleanedOld } },
                updateOpts
            );
            affectedCibusMonths.push(oldMonth);
          }

          const filteredTargetFood = targetExpenses.food.filter(
              (f) => f.id !== linkedId && f.linkedBuyMeTxId !== id
          );
          const updatedCibusEntry = {
            id: linkedId,
            date,
            description: nextDescription,
            isCibus: true,
            isBuyMeTopUp: true,
            transactionType: 'buyme_topup',
            linkedBuyMeTxId: id,
            total: parsedAmount
          };
          await ExpensesData.findOneAndUpdate(
              { username, month: newMonth },
              { $set: { data: { ...targetExpenses, food: [...filteredTargetFood, updatedCibusEntry] } } },
              updateOpts
          );
          affectedCibusMonths.push(newMonth);

          existingTx.amount = parsedAmount;
          existingTx.date = date;
          existingTx.cibusMonth = newMonth;
          existingTx.linkedCibusTransactionId = linkedId;
          existingTx.personalCost = personalCost;
          existingTx.cibusContribution = cibusContribution;
          existingTx.description = nextDescription;
          await existingTx.save(session ? { session } : {});
        } else {
          existingTx.amount = parsedAmount;
          existingTx.date = date;
          existingTx.description = nextDescription;
          await existingTx.save(session ? { session } : {});
        }
      });

      const targetMonth = month || existingTx.cibusMonth || date.slice(0, 7);
      const allTxs = await BuyMeTransaction.find({ username }).sort({ date: -1, createdAt: -1 }).lean();
      const { summary, monthly } = computeBuyMeSummary(allTxs, targetMonth);
      const { availableCibus, budget, cibusSpent } = await getCibusMonthSummary(user, targetMonth);

      return {
        status: 200,
        body: {
          success: true,
          transaction: existingTx.toObject(),
          affectedCibusMonths,
          summary,
          monthly,
          cibus: {
            month: targetMonth,
            budget,
            spent: cibusSpent,
            available: availableCibus,
            companyShare: Number(user.cibusCompanyShare ?? 66.67)
          },
          transactions: allTxs
        }
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// Delete BuyMe Transaction (Atomically removes linked Cibus purchase if deposit)
router.delete('/api/buyme/:username/transactions/:id', async (req, res) => {
  const { username, id } = req.params;
  const targetMonthParam = req.query.month;

  try {
    const result = await withUserLock(username, async () => {
      const user = await User.findOne({ username });
      if (!user) return { status: 404, body: { success: false, message: 'User not found.' } };
      if (!user.buyMeEnabled) {
        return { status: 403, body: { success: false, message: 'BuyMe feature is disabled.' } };
      }

      const existingTx = await BuyMeTransaction.findOne({ _id: id, username });
      if (!existingTx) return { status: 404, body: { success: false, message: 'Transaction not found.' } };

      const allTxsBefore = await BuyMeTransaction.find({ username }).lean();
      const remainingTxs = allTxsBefore.filter((t) => t._id.toString() !== id);
      const { summary: simulatedSummary } = computeBuyMeSummary(remainingTxs);

      if (simulatedSummary.currentBalance < -0.001) {
        return {
          status: 400,
          body: {
            success: false,
            message: 'Cannot delete this transaction because it would result in a negative BuyMe balance.'
          }
        };
      }

      const affectedMonth = existingTx.cibusMonth;

      await runWithOptionalTransaction(async (session) => {
        if (existingTx.type === 'deposit' && existingTx.cibusMonth) {
          const { data: monthExpenses } = await getCibusMonthSummary(user, existingTx.cibusMonth, session);
          const updatedFood = monthExpenses.food.filter(
              (f) => f.id !== existingTx.linkedCibusTransactionId && f.linkedBuyMeTxId !== id
          );
          const updateOpts = { upsert: true, new: true };
          if (session) updateOpts.session = session;
          await ExpensesData.findOneAndUpdate(
              { username, month: existingTx.cibusMonth },
              { $set: { data: { ...monthExpenses, food: updatedFood } } },
              updateOpts
          );
        }

        const deleteQuery = BuyMeTransaction.deleteOne({ _id: id, username });
        if (session) deleteQuery.session(session);
        await deleteQuery;
      });

      const now = new Date();
      const targetMonth = targetMonthParam || affectedMonth || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const allTxs = await BuyMeTransaction.find({ username }).sort({ date: -1, createdAt: -1 }).lean();
      const { summary, monthly } = computeBuyMeSummary(allTxs, targetMonth);
      const { availableCibus, budget, cibusSpent } = await getCibusMonthSummary(user, targetMonth);

      return {
        status: 200,
        body: {
          success: true,
          affectedCibusMonth: affectedMonth,
          summary,
          monthly,
          cibus: {
            month: targetMonth,
            budget,
            spent: cibusSpent,
            available: availableCibus,
            companyShare: Number(user.cibusCompanyShare ?? 66.67)
          },
          transactions: allTxs
        }
      };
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