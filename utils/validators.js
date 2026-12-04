const mongoose = require('mongoose');

const DEFAULT_WORKDAY_HOURS = { 0: 9, 1: 9, 2: 9, 3: 9, 4: 9 };
const DEFAULT_LEAVE_SETTINGS = {
  annualVacationEntitlement: 15,
  annualSickEntitlement: 12,
  halfVacationDayDeduction: 0.5,
  halfHolidayVacationDeduction: 0.5
};
const DEFAULT_NAV_SHORTCUTS = {
  search: true,
  leaveBalance: true,
  notifications: true
};

const NAV_SHORTCUT_KEYS = ['search', 'leaveBalance', 'notifications'];

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const roundMoney = (val) => Math.round((Number(val) + Number.EPSILON) * 100) / 100;

const isPlainString = (val) => typeof val === 'string';

const isValidMonthStr = (str) => typeof str === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(str);

const isValidDateStr = (str) => {
  if (typeof str !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(str)) {
    return false;
  }
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
};

const isValidTimeStr = (str) => str === '' || (typeof str === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(str));

const isValidObjectId = (id) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);

const stripDangerousKeys = (obj) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (DANGEROUS_KEYS.has(k) || k.startsWith('$') || k.includes('.')) continue;
    clean[k] = typeof v === 'object' && v !== null && !Array.isArray(v) ? stripDangerousKeys(v) : v;
  }
  return clean;
};

// Existing users without navShortcuts in DB default to all three shortcuts enabled
const normalizeNavShortcuts = (raw) => ({
  search: raw && typeof raw.search === 'boolean' ? raw.search : DEFAULT_NAV_SHORTCUTS.search,
  leaveBalance: raw && typeof raw.leaveBalance === 'boolean' ? raw.leaveBalance : DEFAULT_NAV_SHORTCUTS.leaveBalance,
  notifications: raw && typeof raw.notifications === 'boolean' ? raw.notifications : DEFAULT_NAV_SHORTCUTS.notifications
});

const formatUserProfile = (user) => ({
  username: user.username,
  theme: user.theme || 'light',
  viewMode: user.viewMode || 'list',
  defaultStartTime: user.defaultStartTime || '09:00',
  defaultEndTime: user.defaultEndTime || '18:00',
  workdayHours: user.workdayHours || DEFAULT_WORKDAY_HOURS,
  workStartDate: user.workStartDate || '',
  cibusCompanyShare: user.cibusCompanyShare ?? 66.67,
  cibusMonthlyBudget: user.cibusMonthlyBudget ?? 900,
  defaultMealPrice: user.defaultMealPrice ?? 45,
  buyMeEnabled: Boolean(user.buyMeEnabled),
  leaveSettings: user.leaveSettings || DEFAULT_LEAVE_SETTINGS,
  navShortcuts: normalizeNavShortcuts(user.navShortcuts),
  // Existing users without onboardingCompleted in DB are treated as already onboarded
  onboardingCompleted: user.onboardingCompleted !== false,
  onboardingCompletedAt: user.onboardingCompletedAt || null
});

const sanitizeDayPayload = (dayNumber, raw = {}) => {
  const num = Number(dayNumber);
  if (!Number.isInteger(num) || num < 1 || num > 31) {
    return { error: 'Day must be an integer between 1 and 31.' };
  }

  const start = raw.start === undefined || raw.start === null ? '' : String(raw.start).trim();
  const end = raw.end === undefined || raw.end === null ? '' : String(raw.end).trim();
  if (!isValidTimeStr(start) || !isValidTimeStr(end)) {
    return { error: 'Start and end times must be in HH:MM format.' };
  }

  const holidayType = ['full', 'half-vacation', 'half-work'].includes(raw.holidayType) ? raw.holidayType : 'full';
  const vacationType = ['full', 'half'].includes(raw.vacationType) ? raw.vacationType : 'full';
  const syncStatus = ['pending', 'entered', 'submitted'].includes(raw.syncStatus) ? raw.syncStatus : 'pending';

  let customTarget;
  if (raw.customTarget !== undefined && raw.customTarget !== null && raw.customTarget !== '') {
    const parsedTarget = Number(raw.customTarget);
    if (Number.isNaN(parsedTarget) || parsedTarget < 0 || parsedTarget > 24) {
      return { error: 'Custom target hours must be between 0 and 24.' };
    }
    customTarget = parsedTarget;
  } else if (raw.customTarget === '') {
    customTarget = '';
  }

  const sanitized = {
    day: num,
    start,
    end,
    isVacation: Boolean(raw.isVacation),
    isSick: Boolean(raw.isSick),
    isWFH: Boolean(raw.isWFH),
    isOffDay: Boolean(raw.isOffDay),
    isReservedDuty: Boolean(raw.isReservedDuty),
    isHoliday: Boolean(raw.isHoliday),
    holidayType,
    vacationType,
    syncStatus
  };

  if (customTarget !== undefined) {
    sanitized.customTarget = customTarget;
  }
  if (typeof raw.holidayName === 'string' && raw.holidayName.trim()) {
    sanitized.holidayName = raw.holidayName.trim().slice(0, 120);
  }

  return { data: sanitized };
};

const sanitizePreferencesPatch = (body = {}) => {
  const update = {};

  if (body.theme !== undefined) {
    if (!['light', 'dark', 'auto'].includes(body.theme)) {
      return { error: 'Invalid theme preference.' };
    }
    update.theme = body.theme;
  }

  if (body.viewMode !== undefined) {
    if (!['list', 'calendar'].includes(body.viewMode)) {
      return { error: 'Invalid view mode.' };
    }
    update.viewMode = body.viewMode;
  }

  if (body.defaultStartTime !== undefined) {
    if (!isValidTimeStr(body.defaultStartTime) || body.defaultStartTime === '') {
      return { error: 'Invalid defaultStartTime.' };
    }
    update.defaultStartTime = body.defaultStartTime;
  }

  if (body.defaultEndTime !== undefined) {
    if (!isValidTimeStr(body.defaultEndTime) || body.defaultEndTime === '') {
      return { error: 'Invalid defaultEndTime.' };
    }
    update.defaultEndTime = body.defaultEndTime;
  }

  if (body.workdayHours !== undefined) {
    if (!body.workdayHours || typeof body.workdayHours !== 'object' || Array.isArray(body.workdayHours)) {
      return { error: 'Invalid workdayHours.' };
    }
    const cleanHours = {};
    for (let i = 0; i <= 6; i++) {
      if (body.workdayHours[i] !== undefined) {
        const val = Number(body.workdayHours[i]);
        if (Number.isNaN(val) || val < 0 || val > 24) {
          return { error: 'Workday hours must be between 0 and 24.' };
        }
        cleanHours[i] = val;
      }
    }
    update.workdayHours = cleanHours;
  }

  if (body.workStartDate !== undefined) {
    if (body.workStartDate !== '' && !isValidDateStr(body.workStartDate)) {
      return { error: 'workStartDate must be empty or YYYY-MM-DD.' };
    }
    update.workStartDate = body.workStartDate;
  }

  if (body.cibusCompanyShare !== undefined) {
    const val = Number(body.cibusCompanyShare);
    if (Number.isNaN(val) || val < 0 || val > 100) {
      return { error: 'cibusCompanyShare must be between 0 and 100.' };
    }
    update.cibusCompanyShare = val;
  }

  if (body.cibusMonthlyBudget !== undefined) {
    const val = Number(body.cibusMonthlyBudget);
    if (Number.isNaN(val) || val < 0 || val > 100000) {
      return { error: 'cibusMonthlyBudget must be a valid non-negative number.' };
    }
    update.cibusMonthlyBudget = val;
  }

  if (body.defaultMealPrice !== undefined) {
    const val = Number(body.defaultMealPrice);
    if (Number.isNaN(val) || val <= 0 || val > 10000) {
      return { error: 'defaultMealPrice must be greater than 0.' };
    }
    update.defaultMealPrice = val;
  }

  if (body.buyMeEnabled !== undefined) {
    update.buyMeEnabled = Boolean(body.buyMeEnabled);
  }

  if (body.leaveSettings !== undefined) {
    const ls = body.leaveSettings;
    if (!ls || typeof ls !== 'object' || Array.isArray(ls)) {
      return { error: 'Invalid leaveSettings.' };
    }
    const cleanLeave = {
      annualVacationEntitlement: Number(ls.annualVacationEntitlement ?? 15),
      annualSickEntitlement: Number(ls.annualSickEntitlement ?? 12),
      halfVacationDayDeduction: Number(ls.halfVacationDayDeduction ?? 0.5),
      halfHolidayVacationDeduction: Number(ls.halfHolidayVacationDeduction ?? 0.5)
    };
    for (const [k, v] of Object.entries(cleanLeave)) {
      if (Number.isNaN(v) || v < 0 || v > 365) {
        return { error: `Invalid leave setting: ${k}.` };
      }
    }
    update.leaveSettings = cleanLeave;
  }

  if (body.navShortcuts !== undefined) {
    const ns = body.navShortcuts;
    if (!ns || typeof ns !== 'object' || Array.isArray(ns)) {
      return { error: 'Invalid navShortcuts.' };
    }
    let providedCount = 0;
    for (const key of NAV_SHORTCUT_KEYS) {
      if (ns[key] !== undefined) {
        if (typeof ns[key] !== 'boolean') {
          return { error: `Invalid navShortcuts value for ${key}.` };
        }
        update[`navShortcuts.${key}`] = ns[key];
        providedCount += 1;
      }
    }
    if (providedCount === 0) {
      return { error: 'Invalid navShortcuts.' };
    }
  }

  if (body.onboardingCompleted !== undefined) {
    if (body.onboardingCompleted !== true) {
      return { error: 'onboardingCompleted can only be set to true.' };
    }
    update.onboardingCompleted = true;
    update.onboardingCompletedAt = new Date();
  }

  if (Object.keys(update).length === 0) {
    return { error: 'No valid preference fields provided.' };
  }

  return { data: update };
};

const sanitizeSavedExpensePayload = (body = {}) => {
  const category = body.category;
  if (!['food', 'fuel', 'other'].includes(category)) {
    return { error: 'Category must be food, fuel, or other.' };
  }
  const templateName = isPlainString(body.templateName) ? body.templateName.trim().slice(0, 120) : '';
  if (!templateName) {
    return { error: 'Template name is required.' };
  }
  const amount = roundMoney(body.amount);
  if (Number.isNaN(amount) || amount <= 0 || amount > 1000000) {
    return { error: 'Amount must be greater than 0.' };
  }

  const doc = { category, templateName, amount };

  if (category === 'food') {
    doc.description = isPlainString(body.description) ? body.description.trim().slice(0, 200) : '';
    doc.isCibus = Boolean(body.isCibus);
  } else if (category === 'fuel') {
    doc.station = isPlainString(body.station) ? body.station.trim().slice(0, 120) : '';
    if (body.pricePerLiter !== undefined && body.pricePerLiter !== null && body.pricePerLiter !== '') {
      const ppl = roundMoney(body.pricePerLiter);
      if (Number.isNaN(ppl) || ppl < 0 || ppl > 1000) {
        return { error: 'Price per liter must be a valid non-negative number.' };
      }
      doc.pricePerLiter = ppl;
    }
  } else if (category === 'other') {
    doc.description = isPlainString(body.description) ? body.description.trim().slice(0, 200) : '';
    doc.isCibus = Boolean(body.isCibus);
    doc.isOutOfWork = Boolean(body.isOutOfWork);
  }

  return { data: doc };
};

module.exports = {
  DEFAULT_WORKDAY_HOURS,
  DEFAULT_LEAVE_SETTINGS,
  DEFAULT_NAV_SHORTCUTS,
  roundMoney,
  isPlainString,
  isValidMonthStr,
  isValidDateStr,
  isValidTimeStr,
  isValidObjectId,
  stripDangerousKeys,
  normalizeNavShortcuts,
  formatUserProfile,
  sanitizeDayPayload,
  sanitizePreferencesPatch,
  sanitizeSavedExpensePayload
};
