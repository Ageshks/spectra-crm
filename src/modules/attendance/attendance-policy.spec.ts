import { describe, expect, it } from '@jest/globals';
import {
  creditForAttendance,
  isEarlyStartTime,
  activeCheckInWindow,
  checkInStatus,
  checkOutPlan,
  computeDailyCredit,
  creditForAttendance,
  isTempStaff,
  overtimeWorkedUntil,
  regularMinutesBetween,
  shiftFor,
  shiftStartForCheckIn,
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

describe('special check-in days', () => {
  it('lets staff check in at any time until 3:00 PM IST', () => {
    expect(activeCheckInWindow(new Date('2026-12-22T00:30:00.000Z'), 'any')?.label).toBe('special'); // 6:00
    expect(activeCheckInWindow(new Date('2026-12-22T05:30:00.000Z'), 'any')?.label).toBe('special'); // 11:00
    expect(activeCheckInWindow(new Date('2026-12-22T09:30:59.000Z'), 'any')?.label).toBe('special'); // 15:00
    expect(activeCheckInWindow(new Date('2026-12-22T09:31:00.000Z'), 'any')).toBeNull(); // 15:01
  });

  it('starts the 8h 30m day at the check-in minute', () => {
    const at1015 = new Date('2026-12-22T04:45:00.000Z'); // 10:15 IST
    const start = shiftStartForCheckIn(at1015, 'any');
    expect(start).toBe(10 * 60 + 15);
    expect(shiftFor(start)).toEqual({ start: 615, end: 615 + 510, checkOutBy: 615 + 525 }); // ends 6:45 PM
    // Early start and regular days are unchanged.
    expect(shiftStartForCheckIn(at1015, 7 * 60)).toBe(420);
    expect(shiftStartForCheckIn(at1015, null)).toBeNull();
  });

  it('reports the special day in the check-in status', () => {
    const status = checkInStatus(new Date('2026-12-22T04:45:00.000Z'), 'any');
    expect(status).toMatchObject({ open: true, window: 'special', earlyStart: null, specialCheckInUntil: '15:00' });
    expect(checkInStatus(new Date('2026-12-22T04:45:00.000Z'), null).specialCheckInUntil).toBeNull();
  });
});

describe('temp staff check-in', () => {
  it('recognises temp staff by designation or SGPLTEMP number', () => {
    expect(isTempStaff({ designationName: 'Temp Staff' })).toBe(true);
    expect(isTempStaff({ designation: 'temp staff' })).toBe(true);
    expect(isTempStaff({ employeeNo: 'SGPLTEMP2026000004' })).toBe(true);
    expect(isTempStaff({ employeeNo: 'SGPLEMP2026000001', designationName: 'Field Technician' })).toBe(false);
    expect(isTempStaff(null)).toBe(false);
  });

  it('lets temp staff check in at any time from 9:00 to 5:30 PM IST', () => {
    expect(activeCheckInWindow(new Date('2026-12-22T03:29:00.000Z'), null, true)).toBeNull(); // 8:59
    expect(activeCheckInWindow(new Date('2026-12-22T03:30:00.000Z'), null, true)?.label).toBe('temp'); // 9:00
    expect(activeCheckInWindow(new Date('2026-12-22T06:30:00.000Z'), null, true)?.label).toBe('temp'); // 12:00
    expect(activeCheckInWindow(new Date('2026-12-22T12:00:59.000Z'), null, true)?.label).toBe('temp'); // 17:30
    expect(activeCheckInWindow(new Date('2026-12-22T12:01:00.000Z'), null, true)).toBeNull(); // 17:31
    // Regular staff are still limited to the windows.
    expect(activeCheckInWindow(new Date('2026-12-22T06:30:00.000Z'), null, false)).toBeNull();
  });

  it('keeps an approved early start and a special day for temp staff', () => {
    expect(activeCheckInWindow(new Date('2026-12-22T01:30:00.000Z'), 7 * 60, true)?.label).toBe('early'); // 7:00
    expect(activeCheckInWindow(new Date('2026-12-22T11:00:00.000Z'), 'any', true)?.label).toBe('special'); // 16:30
    expect(checkInStatus(new Date('2026-12-22T11:00:00.000Z'), 'any', true).specialCheckInUntil).toBe('17:30');
    expect(checkInStatus(new Date('2026-12-22T06:30:00.000Z'), null, true)).toMatchObject({ open: true, window: 'temp', tempStaff: true });
  });
});

describe('creditForAttendance on an absent day', () => {
  it('counts an absent day with check-in times like a day without one', () => {
    const absent = creditForAttendance({
      checkInTime: new Date('2026-11-18T03:35:00.000Z'),
      checkOutTime: new Date('2026-11-18T12:00:00.000Z'),
      workingMinutes: 0,
      status: 'ABSENT',
    }, 0);
    expect(absent.regularMinutes).toBe(0);
    expect(absent.remainingShortfallMinutes).toBe(0);
  });
});
