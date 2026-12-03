const crypto = require('crypto');
const { BuyMeTransaction, BuyMeCard, BuyMeCardTransaction } = require('../models');
const { roundMoney, isValidDateStr } = require('../utils/validators');
const { getCibusMonthSummary } = require('./expensesService');

const generateTxId = () => `bm_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

const getTodayDateStr = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

const isCardExpired = (expirationDate, todayStr = getTodayDateStr()) => {
  if (!expirationDate || !isValidDateStr(expirationDate)) return false;
  return expirationDate < todayStr;
};

// Safe, idempotent migration from legacy single-balance BuyMeTransaction records
const migrateLegacyBuyMeData = async (username) => {
  const legacyTxs = await BuyMeTransaction.find({
    username,
    migrated: { $ne: true }
  })
    .sort({ date: 1, createdAt: 1 })
    .lean();

  if (!legacyTxs.length) return;

  const createdCards = [];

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
          name: isDeposit ? defaultName : tx.description || 'Starting Balance Card',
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
      createdCards.push({
        card,
        remaining: roundMoney(card.initialAmount)
      });
    }
  }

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

  await BuyMeTransaction.updateMany(
    { _id: { $in: legacyTxs.map((t) => t._id) } },
    { $set: { migrated: true } }
  );
};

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
      if (tx.type === 'withdrawal') cardSpent += amt;
      else if (tx.type === 'adjustment') cardAdjustments += amt;
    }

    const initialAmount = roundMoney(card.initialAmount);
    const spentAmount = roundMoney(cardSpent);
    const adjustmentAmount = roundMoney(cardAdjustments);
    const remainingBalance = roundMoney(Math.max(0, initialAmount - spentAmount + adjustmentAmount));

    const expired = isCardExpired(card.expirationDate, todayStr);
    const fullyUsed = remainingBalance <= 0;
    const status = expired ? 'expired' : fullyUsed ? 'used' : 'active';
    const inactiveReason = expired ? 'expired' : fullyUsed ? 'fully_used' : null;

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
        cardName: linkedCard ? linkedCard.name || 'BuyMe Card' : 'Legacy Balance',
        personalCostRatio: linkedCard
          ? linkedCard.personalCostRatio
          : totalAllocated > 0
            ? totalPersonalCost / totalAllocated
            : 0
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

module.exports = {
  generateTxId,
  getTodayDateStr,
  isCardExpired,
  migrateLegacyBuyMeData,
  buildBuyMeDashboardPayload
};
