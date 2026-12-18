import { describe, expect, it } from '@jest/globals';
import {
  isEarlyStartTime,
  activeCheckInWindow,
  checkOutPlan,
  computeDailyCredit,
  creditForAttendance,
  overtimeWorkedUntil,
  regularMinutesBetween,
  shiftFor,
} from './attendance-policy';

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

describe('attendance policy with an approved early start (7:00)', () => {
  const at = (ist: string) => new Date(`2026-12-21T${ist}:00.000+05:30`);
  const early = 7 * 60;

  it('opens check-in 7:00–7:30 as well as the regular windows', () => {
    expect(activeCheckInWindow(at('06:59'), early)).toBeNull();
    expect(activeCheckInWindow(at('07:00'), early)?.label).toBe('early');
    expect(activeCheckInWindow(at('07:30'), early)?.label).toBe('early');
    expect(activeCheckInWindow(at('07:31'), early)).toBeNull();
    expect(activeCheckInWindow(at('09:10'), early)?.label).toBe('morning');
    expect(activeCheckInWindow(at('07:00'))).toBeNull();
  });

  it('counts 8h 30m from 7:00, so the day ends at 3:30 PM', () => {
    expect(shiftFor(early)).toEqual({ start: 420, end: 930, checkOutBy: 945 });
    expect(regularMinutesBetween(at('07:05'), at('15:30'), early)).toBe(505);
    expect(regularMinutesBetween(at('07:05'), at('17:30'), early)).toBe(505);
    expect(regularMinutesBetween(at('06:50'), at('15:30'), early)).toBe(510);
    expect(creditForAttendance({ checkInTime: at('07:00'), checkOutTime: null, workingMinutes: null, shiftStartMinutes: early }, 60))
      .toMatchObject({ shortfallMinutes: 0, netOvertimeMinutes: 60 });
  });

  it('closes the day at 3:45 PM, recorded at 3:30 PM, and moves overtime with it', () => {
    const plan = checkOutPlan(at('07:00'), [], early);
    expect(plan.checkOutBy).toEqual(at('15:45'));
    expect(plan.autoCheckOutAt).toEqual(at('15:30'));
    const withOvertime = checkOutPlan(at('07:00'), [{ status: 'APPROVED', endTime: '17:00:00', approvedAt: null }], early);
    expect(withOvertime.overtimeEndsAt).toEqual(at('17:00'));
    expect(withOvertime.checkOutBy).toEqual(at('17:15'));
    expect(overtimeWorkedUntil(at('07:00'), at('16:30'), 90, early)).toBe(60);
  });

  it('leaves the regular day unchanged without an early start', () => {
    expect(shiftFor(null)).toEqual({ start: 540, end: 1050, checkOutBy: 1065 });
    expect(checkOutPlan(at('09:00'), []).checkOutBy).toEqual(at('17:45'));
  });
});

describe('early start times', () => {
  it('accepts any minute before 9:00 and refuses 9:00 or later', () => {
    expect(isEarlyStartTime(5 * 60 + 45)).toBe(true);
    expect(isEarlyStartTime(8 * 60 + 59)).toBe(true);
    expect(isEarlyStartTime(0)).toBe(true);
    expect(isEarlyStartTime(9 * 60)).toBe(false);
    expect(isEarlyStartTime(10 * 60)).toBe(false);
    expect(isEarlyStartTime(-1)).toBe(false);
    expect(isEarlyStartTime(7.5)).toBe(false);
  });
});
