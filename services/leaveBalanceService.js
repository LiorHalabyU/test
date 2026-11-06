const { User, MonthData } = require('../models');

class LeaveBalanceService {
    static getDaysInMonth(year, month) {
        return new Date(year, month, 0).getDate();
    }

    static calculateAccrual(workStartDateStr, targetDateStr, annualEntitlement) {
        if (!workStartDateStr || !annualEntitlement) return 0;

        const startDate = new Date(workStartDateStr);
        const targetDate = new Date(targetDateStr);

        if (targetDate < startDate) return 0;

        const startYear = startDate.getFullYear();
        const startMonth = startDate.getMonth() + 1;
        const targetYear = targetDate.getFullYear();
        const targetMonth = targetDate.getMonth() + 1;

        const monthlyAccrualRate = annualEntitlement / 12;
        let totalAccrual = 0;

        for (let y = startYear; y <= targetYear; y++) {
            const mStart = (y === startYear) ? startMonth : 1;
            const mEnd = (y === targetYear) ? targetMonth : 12;

            for (let m = mStart; m <= mEnd; m++) {
                if (y === startYear && m === startMonth) {
                    const daysInStartMonth = this.getDaysInMonth(y, m);
                    const startDay = startDate.getDate();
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
        const user = await User.findOne({ username });
        if (!user) throw new Error("User not found");

        const leaveSettings = user.leaveSettings || {
            annualVacationEntitlement: 15,
            annualSickEntitlement: 12,
            halfVacationDayDeduction: 0.5,
            halfHolidayVacationDeduction: 0.5
        };

        const accruedVacation = this.calculateAccrual(user.workStartDate, dateStr, leaveSettings.annualVacationEntitlement);
        const accruedSick = this.calculateAccrual(user.workStartDate, dateStr, leaveSettings.annualSickEntitlement);

        let usedVacation = 0;
        let usedSick = 0;

        const targetYear = new Date(dateStr).getFullYear();
        const targetMonth = new Date(dateStr).getMonth() + 1;

        const pastRecords = await MonthData.find({ username });

        pastRecords.forEach(record => {
            const [recYear, recMonth] = record.month.split('-').map(Number);

            if (recYear < targetYear || (recYear === targetYear && recMonth <= targetMonth)) {
                const days = Object.values(record.data || {});
                days.forEach(day => {
                    if (excludeDayId && recYear === targetYear && recMonth === targetMonth && String(day.day) === String(excludeDayId)) {
                        return;
                    }

                    const isBeforeRequestedDate = new Date(`${record.month}-${String(day.day).padStart(2, '0')}`) <= new Date(dateStr);

                    if (isBeforeRequestedDate) {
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
                });
            }
        });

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
            canApply: (projectedBalance.vacation >= 0 && projectedBalance.sick >= 0)
        };
    }
}

module.exports = LeaveBalanceService;