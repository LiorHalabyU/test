const { User, MonthData } = require('../models');
const { DEFAULT_LEAVE_SETTINGS } = require('../utils/validators');

class LeaveBalanceService {
  static getDaysInMonth(year, month) {
    return new Date(year, month, 0).getDate();
  }

  static parseYMD(dateStr) {
    const [year, month, day] = String(dateStr).split('-').map(Number);
    return { year, month, day };
  }

  static calculateAccrual(workStartDateStr, targetDateStr, annualEntitlement) {
    if (!workStartDateStr || !annualEntitlement) return 0;
    if (targetDateStr < workStartDateStr) return 0;

    const { year: startYear, month: startMonth, day: startDay } = this.parseYMD(workStartDateStr);
    const { year: targetYear, month: targetMonth } = this.parseYMD(targetDateStr);

    const monthlyAccrualRate = annualEntitlement / 12;
    let totalAccrual = 0;

    for (let y = startYear; y <= targetYear; y++) {
      const mStart = y === startYear ? startMonth : 1;
      const mEnd = y === targetYear ? targetMonth : 12;

      for (let m = mStart; m <= mEnd; m++) {
        if (y === startYear && m === startMonth) {
          const daysInStartMonth = this.getDaysInMonth(y, m);
          const workedDaysInMonth = daysInStartMonth - startDay + 1;
          totalAccrual += monthlyAccrualRate * (workedDaysInMonth / daysInStartMonth);
        } else {
          totalAccrual += monthlyAccrualRate;
        }
      }
    }
    return totalAccrual;
  }

  static async getLeaveBalance(username, dateStr, excludeDayId = null) {
    const user = await User.findOne({ username }).lean();
    if (!user) {
      const err = new Error('User not found');
      err.statusCode = 404;
      throw err;
    }

    const leaveSettings = user.leaveSettings || DEFAULT_LEAVE_SETTINGS;

    const accruedVacation = this.calculateAccrual(
      user.workStartDate,
      dateStr,
      leaveSettings.annualVacationEntitlement
    );
    const accruedSick = this.calculateAccrual(
      user.workStartDate,
      dateStr,
      leaveSettings.annualSickEntitlement
    );

    let usedVacation = 0;
    let usedSick = 0;

    const targetMonthStr = dateStr.slice(0, 7);

    // Indexed range query avoids loading future months or hydrating full Mongoose documents
    const pastRecords = await MonthData.find({
      username,
      month: { $lte: targetMonthStr }
    }).lean();

    for (const record of pastRecords) {
      const days = Object.values(record.data || {});
      for (const day of days) {
        if (
          excludeDayId &&
          record.month === targetMonthStr &&
          String(day.day) === String(excludeDayId)
        ) {
          continue;
        }

        const recDateStr = `${record.month}-${String(day.day).padStart(2, '0')}`;
        if (recDateStr <= dateStr) {
          if (day.isVacation) {
            if (day.vacationType === 'half') {
              usedVacation += leaveSettings.halfVacationDayDeduction;
            } else {
              usedVacation += 1.0;
            }
          } else if (day.isHoliday && day.holidayType === 'half-vacation') {
            usedVacation += leaveSettings.halfHolidayVacationDeduction;
          }

          if (day.isSick) {
            usedSick += 1.0;
          }
        }
      }
    }

    return {
      date: dateStr,
      balance: {
        vacation: Math.max(0, accruedVacation - usedVacation),
        sick: Math.max(0, accruedSick - usedSick)
      },
      accrued: {
        vacation: accruedVacation,
        sick: accruedSick
      },
      used: {
        vacation: usedVacation,
        sick: usedSick
      },
      settings: leaveSettings
    };
  }

  static async previewLeaveChange(username, date, dayType, duration, existingDayId) {
    const currentBalanceData = await this.getLeaveBalance(username, date, existingDayId);

    const deduction = { vacation: 0, sick: 0 };
    const { settings } = currentBalanceData;

    if (dayType === 'vacation') {
      if (duration === 'full') deduction.vacation = 1.0;
      if (duration === 'half') deduction.vacation = settings.halfVacationDayDeduction;
    } else if (dayType === 'sick') {
      deduction.sick = 1.0;
    } else if (dayType === 'half-holiday-vacation') {
      deduction.vacation = settings.halfHolidayVacationDeduction;
    }

    const projectedBalance = {
      vacation: currentBalanceData.balance.vacation - deduction.vacation,
      sick: currentBalanceData.balance.sick - deduction.sick
    };

    return {
      date,
      currentBalance: currentBalanceData.balance,
      deduction,
      projectedBalance,
      canApply: projectedBalance.vacation >= 0 && projectedBalance.sick >= 0
    };
  }
}

module.exports = LeaveBalanceService;
