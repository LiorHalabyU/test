const express = require('express');
const router = express.Router();
const { User, MonthData } = require('../models');
const { requireAuth } = require('../middleware/auth');
const { requireShortcutAuth, generateShortcutToken } = require('../middleware/shortcutAuth');
const { authRateLimiter, createRateLimiter } = require('../middleware/rateLimit');
const { verifyPassword } = require('../utils/password');
const { isPlainString, sanitizeDayPayload } = require('../utils/validators');
const { withUserLock } = require('../utils/userLock');

const DEFAULT_TIMEZONE = 'Asia/Jerusalem';

const shortcutPunchRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 30,
  message: 'Too many shortcut punch requests. Please try again in a few minutes.'
});

const getLocalDateTimeParts = (timeZone) => {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });

  const parts = {};
  for (const part of formatter.formatToParts(new Date())) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  // Normalize midnight edge case where Intl hour12:false can emit "24"
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const minute = parts.minute;
  const monthStr = `${parts.year}-${parts.month}`;
  const dayNum = Number(parts.day);
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const timeStr = `${hour}:${minute}`;

  return { monthStr, dayNum, dateStr, timeStr };
};

const createEmptyDay = (dayNum) => ({
  day: dayNum,
  start: '',
  end: '',
  isVacation: false,
  isSick: false,
  isWFH: false,
  isOffDay: false,
  isReservedDuty: false,
  isHoliday: false,
  holidayType: 'full',
  vacationType: 'full',
  syncStatus: 'pending'
});

// Check whether the authenticated user currently has an active shortcut token
router.get('/status', requireAuth, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const user = await User.findById(req.user._id)
      .select('+shortcutTokenId shortcutTokenCreatedAt')
      .lean();

    if (!user) {
      return res.status(401).json({ success: false, message: 'Invalid session.' });
    }

    res.json({
      success: true,
      hasToken: Boolean(user.shortcutTokenId),
      createdAt: user.shortcutTokenCreatedAt || null
    });
  } catch (err) {
    next(err);
  }
});

// Generate or rotate the user's personal shortcut token (requires current password)
router.post('/token', requireAuth, authRateLimiter, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');

    const password = req.body && req.body.password;
    if (!isPlainString(password) || password.length < 1 || password.length > 128) {
      return res.status(400).json({
        success: false,
        message: 'Current password is required.'
      });
    }

    const result = await withUserLock(req.user.username, async () => {
      const user = await User.findById(req.user._id).select('+password');
      if (!user) {
        return { status: 401, body: { success: false, message: 'Invalid session.' } };
      }

      const { valid } = await verifyPassword(password, user.password);
      if (!valid) {
        return { status: 401, body: { success: false, message: 'Incorrect password.' } };
      }

      const { rawToken, tokenId, tokenHash } = generateShortcutToken();
      const createdAt = new Date();

      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            shortcutTokenId: tokenId,
            shortcutTokenHash: tokenHash,
            shortcutTokenCreatedAt: createdAt
          }
        }
      );

      return {
        status: 201,
        body: {
          success: true,
          token: rawToken,
          createdAt,
          message: 'Shortcut token generated. Copy it now — it will not be shown again.'
        }
      };
    });

    return res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// Immediately revoke the user's shortcut token
router.delete('/token', requireAuth, authRateLimiter, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');

    await withUserLock(req.user.username, async () => {
      await User.updateOne(
        { _id: req.user._id },
        {
          $set: {
            shortcutTokenId: null,
            shortcutTokenHash: null,
            shortcutTokenCreatedAt: null
          }
        }
      );
    });

    res.json({
      success: true,
      message: 'Shortcut token revoked.'
    });
  } catch (err) {
    next(err);
  }
});

// Scoped quick-punch endpoint called directly by Apple Shortcuts
router.post('/quick-punch', shortcutPunchRateLimiter, requireShortcutAuth, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');

    const rawAction = req.body && req.body.action !== undefined ? req.body.action : 'toggle';
    if (!isPlainString(rawAction) || !['toggle', 'start', 'end'].includes(rawAction)) {
      return res.status(400).json({
        success: false,
        message: 'Action must be "toggle", "start", or "end".'
      });
    }

    const rawTimezone = req.body && req.body.timezone !== undefined ? req.body.timezone : DEFAULT_TIMEZONE;
    if (!isPlainString(rawTimezone) || rawTimezone.trim().length === 0 || rawTimezone.length > 64) {
      return res.status(400).json({
        success: false,
        message: 'Invalid timezone.'
      });
    }

    let dtParts;
    try {
      dtParts = getLocalDateTimeParts(rawTimezone.trim());
    } catch {
      return res.status(400).json({
        success: false,
        message: 'Unrecognized IANA timezone.'
      });
    }

    const { monthStr, dayNum, dateStr, timeStr } = dtParts;

    if (req.user.workStartDate && dateStr < req.user.workStartDate) {
      return res.status(400).json({
        success: false,
        changed: false,
        status: 'before_start_date',
        date: dateStr,
        message: 'Your work start date is in the future.'
      });
    }

    const outcome = await withUserLock(req.user.username, async () => {
      const doc = await MonthData.findOne({
        username: req.user.username,
        month: monthStr
      }).lean();

      const existingDay =
        doc && doc.data && doc.data[dayNum]
          ? { ...createEmptyDay(dayNum), ...doc.data[dayNum], day: dayNum }
          : createEmptyDay(dayNum);

      if (existingDay.isOffDay) {
        return {
          status: 200,
          body: {
            success: true,
            changed: false,
            status: 'off_day',
            date: dateStr,
            message: 'Today is marked as an off day.'
          }
        };
      }

      let performedAction = null;

      if (rawAction === 'toggle') {
        if (!existingDay.start) {
          performedAction = 'start';
        } else if (!existingDay.end) {
          performedAction = 'end';
        } else {
          return {
            status: 200,
            body: {
              success: true,
              changed: false,
              status: 'already_completed',
              date: dateStr,
              start: existingDay.start,
              end: existingDay.end,
              message: `Work day already completed (${existingDay.start} - ${existingDay.end}).`
            }
          };
        }
      } else if (rawAction === 'start') {
        if (existingDay.start) {
          return {
            status: 200,
            body: {
              success: true,
              changed: false,
              status: 'already_started',
              date: dateStr,
              start: existingDay.start,
              end: existingDay.end || '',
              message: `Work already started at ${existingDay.start}.`
            }
          };
        }
        performedAction = 'start';
      } else if (rawAction === 'end') {
        if (existingDay.end) {
          return {
            status: 200,
            body: {
              success: true,
              changed: false,
              status: 'already_ended',
              date: dateStr,
              start: existingDay.start || '',
              end: existingDay.end,
              message: `Work already ended at ${existingDay.end}.`
            }
          };
        }
        if (!existingDay.start) {
          return {
            status: 409,
            body: {
              success: false,
              changed: false,
              status: 'not_started',
              date: dateStr,
              message: 'Cannot end work before starting work today.'
            }
          };
        }
        performedAction = 'end';
      }

      const nextDay = {
        ...existingDay,
        day: dayNum,
        [performedAction]: timeStr
      };

      const { data: sanitizedDay, error } = sanitizeDayPayload(dayNum, nextDay);
      if (error) {
        return {
          status: 400,
          body: { success: false, message: error }
        };
      }

      await MonthData.findOneAndUpdate(
        { username: req.user.username, month: monthStr },
        { $set: { [`data.${sanitizedDay.day}`]: sanitizedDay } },
        { upsert: true, new: true }
      );

      const label = performedAction === 'start' ? 'Started work' : 'Ended work';
      return {
        status: 200,
        body: {
          success: true,
          changed: true,
          action: performedAction,
          date: dateStr,
          time: timeStr,
          day: sanitizedDay,
          message: `${label} at ${timeStr}`
        }
      };
    });

    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
