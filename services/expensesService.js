const { ExpensesData } = require('../models');
const { roundMoney } = require('../utils/validators');

const isDateAfterWorkStart = (dateStr, workStartDate) => {
  if (!workStartDate || !dateStr) return true;
  return String(dateStr) >= String(workStartDate);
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
  const doc = await query.lean();

  const data =
    doc && doc.data
      ? {
          fuel: Array.isArray(doc.data.fuel) ? doc.data.fuel : [],
          food: Array.isArray(doc.data.food) ? doc.data.food : [],
          other: Array.isArray(doc.data.other) ? doc.data.other : []
        }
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

const getTrailingMonths = (anchorMonth, count = 12) => {
  const [yearStr, monthStr] = anchorMonth.split('-');
  const year = Number(yearStr);
  const monthIndex = Number(monthStr) - 1;
  const boundedCount = Math.min(24, Math.max(1, Number(count) || 12));

  const months = [];
  for (let offset = boundedCount - 1; offset >= 0; offset -= 1) {
    const dt = new Date(year, monthIndex - offset, 1);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    months.push(`${y}-${m}`);
  }
  return months;
};

const formatMonthShort = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  const date = new Date(y, m - 1, 1);
  const shortMonth = date.toLocaleString('en-US', { month: 'short' });
  return `${shortMonth} '${String(y).slice(-2)}`;
};

const formatMonthFull = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });
};

const computeMonthCategoryTotals = (rawExpenses, cibusUserSharePercent, workStartDate) => {
  const fuelList = Array.isArray(rawExpenses?.fuel) ? rawExpenses.fuel : [];
  const foodList = Array.isArray(rawExpenses?.food) ? rawExpenses.food : [];
  const otherList = Array.isArray(rawExpenses?.other) ? rawExpenses.other : [];

  let fuel = 0;
  for (const item of fuelList) {
    if (isDateAfterWorkStart(item.date, workStartDate)) {
      fuel += Number(item.total || 0);
    }
  }

  let cibus = 0;
  let food = 0;
  for (const item of foodList) {
    if (!isDateAfterWorkStart(item.date, workStartDate)) continue;
    const itemTotal = Number(item.total || 0);
    if (!item.isCibus) {
      food += itemTotal;
      continue;
    }
    const cibusPortion = getCibusPortionFromItem(item);
    const regularPortion = Math.max(0, itemTotal - cibusPortion);
    cibus += cibusPortion * cibusUserSharePercent;
    food += regularPortion;
  }

  let other = 0;
  for (const item of otherList) {
    if (!isDateAfterWorkStart(item.date, workStartDate)) continue;
    if (item.isOutOfWork) continue;

    const itemTotal = Number(item.total || 0);
    if (!item.isCibus) {
      other += itemTotal;
      continue;
    }
    const cibusPortion = getCibusPortionFromItem(item);
    const regularPortion = Math.max(0, itemTotal - cibusPortion);
    cibus += cibusPortion * cibusUserSharePercent;
    other += regularPortion;
  }

  const roundedCibus = roundMoney(cibus);
  const roundedFood = roundMoney(food);
  const roundedFuel = roundMoney(fuel);
  const roundedOther = roundMoney(other);

  return {
    cibus: roundedCibus,
    food: roundedFood,
    fuel: roundedFuel,
    other: roundedOther,
    total: roundMoney(roundedCibus + roundedFood + roundedFuel + roundedOther)
  };
};

const getTrailingAnalytics = async (user, anchorMonth, count = 12) => {
  const candidateMonths = getTrailingMonths(anchorMonth, count);
  const startMonthPrefix = user.workStartDate ? user.workStartDate.slice(0, 7) : null;
  const eligibleMonths = startMonthPrefix
    ? candidateMonths.filter((m) => m >= startMonthPrefix)
    : candidateMonths;

  if (!eligibleMonths.length) return [];

  const docs = await ExpensesData.find({
    username: user.username,
    month: { $in: eligibleMonths }
  }).lean();

  const byMonth = new Map();
  for (const doc of docs) {
    byMonth.set(doc.month, doc.data || { fuel: [], food: [], other: [] });
  }

  const cibusCompanyShare = Number(user.cibusCompanyShare ?? 66.67);
  const cibusUserSharePercent = 1 - cibusCompanyShare / 100;

  const monthlyResults = eligibleMonths.map((month) => {
    const raw = byMonth.get(month) || { fuel: [], food: [], other: [] };
    return {
      month,
      ...computeMonthCategoryTotals(raw, cibusUserSharePercent, user.workStartDate)
    };
  });

  const firstActiveIndex = monthlyResults.findIndex((entry) => entry.total > 0);
  if (firstActiveIndex === -1) return [];

  return monthlyResults.slice(firstActiveIndex).map((entry) => ({
    ...entry,
    shortLabel: formatMonthShort(entry.month),
    fullLabel: formatMonthFull(entry.month)
  }));
};

module.exports = {
  isDateAfterWorkStart,
  getCibusPortionFromItem,
  getCibusMonthSummary,
  getTrailingMonths,
  computeMonthCategoryTotals,
  getTrailingAnalytics
};
