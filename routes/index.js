const express = require('express');
const router = express.Router();

const authRoutes = require('./auth');
const userRoutes = require('./user');
const workdataRoutes = require('./workdata');
const leaveRoutes = require('./leave');
const expensesRoutes = require('./expenses');
const savedExpensesRoutes = require('./savedExpenses');
const buymeRoutes = require('./buyme');
const shortcutsRoutes = require('./shortcuts');

router.use('/api/auth', authRoutes);
router.use('/api/user', userRoutes);
router.use('/api/workdata', workdataRoutes);
router.use('/api/leave', leaveRoutes);
router.use('/api/expenses', expensesRoutes);
router.use('/api/saved-expenses', savedExpensesRoutes);
router.use('/api/buyme', buymeRoutes);
router.use('/api/shortcuts', shortcutsRoutes);

module.exports = router;
