const mongoose = require('mongoose');

const defaultWorkdayHours = {
  0: 9, // Sunday
  1: 9, // Monday
  2: 9, // Tuesday
  3: 9, // Wednesday
  4: 9  // Thursday
};

const UserSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  theme: { type: String, default: 'light' },
  viewMode: { type: String, default: 'list' },
  defaultStartTime: { type: String, default: '09:00' },
  defaultEndTime: { type: String, default: '18:00' },
  workdayHours: { type: Object, default: defaultWorkdayHours },
  workStartDate: { type: String, default: '' },
  cibusCompanyShare: { type: Number, default: 66.67 },
  cibusMonthlyBudget: { type: Number, default: 900 },
  defaultMealPrice: { type: Number, default: 45 },
  leaveSettings: {
    annualVacationEntitlement: { type: Number, default: 15 },
    annualSickEntitlement: { type: Number, default: 12 },
    halfVacationDayDeduction: { type: Number, default: 0.5 },
    halfHolidayVacationDeduction: { type: Number, default: 0.5 }
  }
});

const MonthDataSchema = new mongoose.Schema({
  username: { type: String, required: true },
  month: { type: String, required: true },
  data: { type: Object, default: {} }
}, { minimize: false });

const ExpensesDataSchema = new mongoose.Schema({
  username: { type: String, required: true },
  month: { type: String, required: true },
  data: {
    fuel: { type: Array, default: [] },
    food: { type: Array, default: [] },
    other: { type: Array, default: [] }
  }
}, { minimize: false });

const SavedExpenseSchema = new mongoose.Schema({
  username: { type: String, required: true },
  category: { type: String, required: true, enum: ['food', 'fuel', 'other'] },
  templateName: { type: String, required: true },
  amount: { type: Number, required: true },
  // Category specific fields
  description: { type: String }, // food, other
  isCibus: { type: Boolean },    // food
  station: { type: String },     // fuel
  pricePerLiter: { type: Number } // fuel
}, { timestamps: true });

MonthDataSchema.index({ username: 1, month: 1 }, { unique: true });
ExpensesDataSchema.index({ username: 1, month: 1 }, { unique: true });
SavedExpenseSchema.index({ username: 1, category: 1 });

module.exports = {
  User: mongoose.model('User', UserSchema),
  MonthData: mongoose.model('MonthData', MonthDataSchema),
  ExpensesData: mongoose.model('ExpensesData', ExpensesDataSchema),
  SavedExpense: mongoose.model('SavedExpense', SavedExpenseSchema)
};