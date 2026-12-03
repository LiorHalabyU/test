const express = require('express');
const router = express.Router();
const { SavedExpense } = require('../models');
const { requireAuth } = require('../middleware/auth');
const { isValidObjectId, sanitizeSavedExpensePayload } = require('../utils/validators');

router.get('/', requireAuth, async (req, res, next) => {
  try {
    const templates = await SavedExpense.find({ username: req.user.username })
      .sort({ createdAt: -1 })
      .lean();
    res.json(templates);
  } catch (err) {
    next(err);
  }
});

router.post('/', requireAuth, async (req, res, next) => {
  try {
    const { data, error } = sanitizeSavedExpensePayload(req.body);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    const template = new SavedExpense({
      ...data,
      username: req.user.username
    });
    await template.save();
    res.status(201).json(template);
  } catch (err) {
    next(err);
  }
});

router.put('/:id', requireAuth, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid template ID.' });
    }

    const { data, error } = sanitizeSavedExpensePayload(req.body);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    const template = await SavedExpense.findOneAndUpdate(
      { _id: id, username: req.user.username },
      { $set: data },
      { new: true }
    ).lean();

    if (!template) {
      return res.status(404).json({ success: false, message: 'Template not found.' });
    }
    res.json(template);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireAuth, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid template ID.' });
    }

    const result = await SavedExpense.findOneAndDelete({ _id: id, username: req.user.username });
    if (!result) {
      return res.status(404).json({ success: false, message: 'Template not found.' });
    }
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
