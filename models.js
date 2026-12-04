const mongoose = require('mongoose');

const defaultWorkdayHours = {
  0: 9, // Sunday
  1: 9, // Monday
  2: 9, // Tuesday
  3: 9, // Wednesday
  4: 9  // Thursday
};

const defaultNavShortcuts = {
  search: true,
  leaveBalance: true,
  notifications: true
};

const UserSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true },
  password: { type: String, required: true, select: false },
  theme: { type: String, default: 'light' },
  viewMode: { type: String, default: 'list' },
  defaultStartTime: { type: String, default: '09:00' },
  defaultEndTime: { type: String, default: '18:00' },
  workdayHours: { type: Object, default: defaultWorkdayHours },
  workStartDate: { type: String, default: '' },
  cibusCompanyShare: { type: Number, default: 66.67 },
  cibusMonthlyBudget: { type: Number, default: 900 },
  defaultMealPrice: { type: Number, default: 45 },
  buyMeEnabled: { type: Boolean, default: false },
  leaveSettings: {
    annualVacationEntitlement: { type: Number, default: 15 },
    annualSickEntitlement: { type: Number, default: 12 },
    halfVacationDayDeduction: { type: Number, default: 0.5 },
    halfHolidayVacationDeduction: { type: Number, default: 0.5 }
  },
  navShortcuts: {
    search: { type: Boolean, default: true },
    leaveBalance: { type: Boolean, default: true },
    notifications: { type: Boolean, default: true }
  },
  // Defaults to true so pre-existing users without this field skip first-time onboarding.
  // Newly registered users explicitly start with onboardingCompleted: false in routes/auth.js.
  onboardingCompleted: { type: Boolean, default: true },
  onboardingCompletedAt: { type: Date, default: null },
  // Apple Shortcuts quick-punch scoped token (hashed at rest, hidden by default)
  shortcutTokenId: { type: String, default: null, select: false },
  shortcutTokenHash: { type: String, default: null, select: false },
  shortcutTokenCreatedAt: { type: Date, default: null }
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
  description: { type: String },   // food, other
  isCibus: { type: Boolean },      // food, other
  isOutOfWork: { type: Boolean },  // other
  station: { type: String },       // fuel
  pricePerLiter: { type: Number }  // fuel
}, { timestamps: true });

// Legacy single-balance model kept read-only for automatic safe migration
const BuyMeTransactionSchema = new mongoose.Schema({
  username: { type: String, required: true },
  type: { type: String, required: true, enum: ['deposit', 'withdrawal', 'adjustment'] },
  amount: { type: Number, required: true },
  date: { type: String, required: true },
  cibusMonth: { type: String, default: null },
  linkedCibusTransactionId: { type: String, default: null },
  personalCost: { type: Number, default: 0 },
  cibusContribution: { type: Number, default: 0 },
  cibusCompanyShareAtTime: { type: Number, default: null },
  description: { type: String, default: '' },
  idempotencyKey: { type: String, default: undefined },
  migrated: { type: Boolean, default: false }
}, { timestamps: true });

// Individual BuyMe Gift Card Model
const BuyMeCardSchema = new mongoose.Schema({
  username: { type: String, required: true },
  name: { type: String, default: 'BuyMe Card' },
  initialAmount: { type: Number, required: true },
  date: { type: String, required: true }, // YYYY-MM-DD creation date
  expirationDate: { type: String, default: null }, // Optional YYYY-MM-DD
  source: { type: String, enum: ['cibus', 'manual'], default: 'cibus' },
  cibusMonth: { type: String, default: null }, // YYYY-MM when funded by Cibus
  linkedCibusTransactionId: { type: String, default: null },
  personalCost: { type: Number, default: 0 },
  cibusContribution: { type: Number, default: 0 },
  cibusCompanyShareAtTime: { type: Number, default: null },
  idempotencyKey: { type: String, default: undefined },
  migratedFromTxId: { type: String, default: undefined }
}, { timestamps: true });

// Card-Linked BuyMe Spending / Adjustment Transaction Model
const BuyMeCardTransactionSchema = new mongoose.Schema({
  username: { type: String, required: true },
  cardId: { type: mongoose.Schema.Types.ObjectId, ref: 'BuyMeCard', default: null },
  type: { type: String, required: true, enum: ['withdrawal', 'adjustment'] },
  amount: { type: Number, required: true }, // Positive for withdrawal; signed (+/-) for adjustment
  date: { type: String, required: true },   // YYYY-MM-DD
  description: { type: String, default: '' },
  idempotencyKey: { type: String, default: undefined },
  isLegacyUnassigned: { type: Boolean, default: false },
  migratedFromTxId: { type: String, default: undefined }
}, { timestamps: true });

UserSchema.index(
  { shortcutTokenId: 1 },
  { unique: true, partialFilterExpression: { shortcutTokenId: { $type: 'string' } } }
);
MonthDataSchema.index({ username: 1, month: 1 }, { unique: true });
ExpensesDataSchema.index({ username: 1, month: 1 }, { unique: true });
SavedExpenseSchema.index({ username: 1, category: 1 });

BuyMeCardSchema.index({ username: 1, date: -1, createdAt: -1 });
BuyMeCardSchema.index({ username: 1, linkedCibusTransactionId: 1 });
BuyMeCardSchema.index(
  { username: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);
BuyMeCardSchema.index(
  { username: 1, migratedFromTxId: 1 },
  { unique: true, partialFilterExpression: { migratedFromTxId: { $type: 'string' } } }
);

BuyMeCardTransactionSchema.index({ username: 1, cardId: 1, date: -1, createdAt: -1 });
BuyMeCardTransactionSchema.index({ username: 1, date: -1, createdAt: -1 });
BuyMeCardTransactionSchema.index(
  { username: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);
BuyMeCardTransactionSchema.index(
  { username: 1, migratedFromTxId: 1 },
  { unique: true, partialFilterExpression: { migratedFromTxId: { $type: 'string' } } }
);

const User = mongoose.model('User', UserSchema);
const BuyMeTransaction = mongoose.model('BuyMeTransaction', BuyMeTransactionSchema);
const BuyMeCard = mongoose.model('BuyMeCard', BuyMeCardSchema);
const BuyMeCardTransaction = mongoose.model('BuyMeCardTransaction', BuyMeCardTransactionSchema);

const syncIndexes = () => {
  User.syncIndexes().catch((err) => console.error('Failed to sync User indexes:', err.message));
  BuyMeCard.syncIndexes().catch((err) => console.error('Failed to sync BuyMeCard indexes:', err.message));
  BuyMeCardTransaction.syncIndexes().catch((err) => console.error('Failed to sync BuyMeCardTransaction indexes:', err.message));
};

if (mongoose.connection.readyState === 1) {
  syncIndexes();
} else {
  mongoose.connection.once('open', syncIndexes);
}

module.exports = {
  defaultWorkdayHours,
  defaultNavShortcuts,
  User,
  MonthData: mongoose.model('MonthData', MonthDataSchema),
  ExpensesData: mongoose.model('ExpensesData', ExpensesDataSchema),
  SavedExpense: mongoose.model('SavedExpense', SavedExpenseSchema),
  BuyMeTransaction,
  BuyMeCard,
  BuyMeCardTransaction
};
