const express = require('express');
const router = express.Router();
const { User, MonthData, ExpensesData, SavedExpense } = require('./models');
const LeaveBalanceService = require('./services/leaveBalanceService');

const defaultWorkdayHours = {
  0: 9, 1: 9, 2: 9, 3: 9, 4: 9
};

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
  try {
    const { username, month } = req.params;
    const expensesData = req.body;

    await ExpensesData.findOneAndUpdate(
        { username, month },
        { $set: { data: expensesData } },
        { upsert: true, new: true }
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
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