import { describe, expect, it } from '@jest/globals';
import { activeCheckInWindow, computeDailyCredit, creditForAttendance, regularMinutesBetween } from './attendance-policy';

describe('attendance policy', () => {
  it('opens check-in only 09:00–09:30 and 13:30–14:15 IST', () => {
    expect(activeCheckInWindow(new Date('2026-12-08T03:30:00.000Z'))?.label).toBe('morning'); // 09:00
    expect(activeCheckInWindow(new Date('2026-12-08T04:00:59.000Z'))?.label).toBe('morning'); // 09:30
    expect(activeCheckInWindow(new Date('2026-12-08T04:01:00.000Z'))).toBeNull(); // 09:31
    expect(activeCheckInWindow(new Date('2026-12-08T08:00:00.000Z'))?.label).toBe('afternoon'); // 13:30
    expect(activeCheckInWindow(new Date('2026-12-08T08:46:00.000Z'))).toBeNull(); // 14:16
  });

  it('fills the daily shortfall with approved overtime before counting overtime', () => {
    // Afternoon check-in 14:00 → 17:30 = 210 min; 300 short; 120 OT approved.
    expect(computeDailyCredit(210, 120)).toMatchObject({
      shortfallMinutes: 300,
      overtimeUsedForShortfall: 120,
      remainingShortfallMinutes: 180,
      netOvertimeMinutes: 0,
      creditedMinutes: 330,
    });
    // Full day + 90 min OT → all of it is overtime.
    expect(computeDailyCredit(510, 90)).toMatchObject({
      overtimeUsedForShortfall: 0,
      netOvertimeMinutes: 90,
      creditedMinutes: 600,
    });
    // 20 min late + 60 min OT → 20 fills the gap, 40 is overtime.
    expect(computeDailyCredit(490, 60)).toMatchObject({
      overtimeUsedForShortfall: 20,
      remainingShortfallMinutes: 0,
      netOvertimeMinutes: 40,
    });
  });

  it('clips regular minutes to 09:00–17:30', () => {
    expect(regularMinutesBetween(
      new Date('2026-12-08T03:30:00.000Z'), // 09:00
      new Date('2026-12-08T14:00:00.000Z'), // 19:30
    )).toBe(510);
  });

  it('splits overtime against the hours worked that day', () => {
    const checkOutTime = new Date('2026-12-08T12:00:00.000Z'); // 17:30
    const late = { checkInTime: new Date('2026-12-08T08:00:00.000Z'), checkOutTime, workingMinutes: 240 }; // 13:30
    // 4 h 30 min short: 2 h of overtime all goes to the day, 5 h leaves 30 min.
    expect(creditForAttendance(late, 120)).toMatchObject({ overtimeUsedForShortfall: 120, netOvertimeMinutes: 0, remainingShortfallMinutes: 150 });
    expect(creditForAttendance(late, 300)).toMatchObject({ overtimeUsedForShortfall: 270, netOvertimeMinutes: 30, remainingShortfallMinutes: 0 });
  });

  it('projects an open day to 17:30 and deducts nothing without a check-in', () => {
    const open = { checkInTime: new Date('2026-12-08T04:00:00.000Z'), checkOutTime: null, workingMinutes: null }; // 09:30
    expect(creditForAttendance(open, 120)).toMatchObject({ shortfallMinutes: 30, overtimeUsedForShortfall: 30, netOvertimeMinutes: 90 });
    expect(creditForAttendance(null, 60)).toMatchObject({ overtimeUsedForShortfall: 0, netOvertimeMinutes: 60 });
  });
});
