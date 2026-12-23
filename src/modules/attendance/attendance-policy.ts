/**
 * Attendance timing policy (application timezone, default Asia/Kolkata).
 *
 * * Check-in is only accepted inside the check-in windows:
 *   09:00–09:30 (morning) and 13:30–14:15 (afternoon).
 * * Regular working time is 09:00–17:30. From 17:30 to 17:45 staff confirm
 *   their check-out with location (recorded at 17:30, status by hours
 *   worked). Anyone who has not checked out by 17:45 is checked out
 *   automatically at 17:30 with their last known location. Missing the
 *   check-out never changes the day's status; only hours worked do.
 * * Staff with overtime stay checked in and check out when it ends, at the
 *   latest 15 minutes after its planned end (see checkOutPlan).
 * * The daily requirement is 8 h 30 min. Approved overtime first covers any
 *   shortfall of that day; only the remainder counts as overtime.
 * * Early start: with an approved early check-in request the day starts
 *   earlier, at any time before 9:00 chosen by the staff member. Check-in then also opens at that time for 30
 *   minutes, and every time above moves with it: the 8 h 30 min day, the
 *   15-minute check-out window and the overtime window (see shiftFor).
 *   The start is stored on the attendance record (shiftStartMinutes).
 * * Special check-in over dates: with an approved request for a range of
 *   dates without a start time, staff may check in at any time until 3:00 PM
 *   on each of those days. Their day starts at that check-in minute (stored
 *   as shiftStartMinutes), so the 8 h 30 min day, the check-out window and
 *   the overtime window run from it.
 * * Temp staff (designation "Temp Staff", or an SGPLTEMP employee number)
 *   have no check-in windows: they can check in at any time from 9:00 to
 *   17:30. Their day is otherwise the regular one.
 */
import { minutesOfDayInTz, minutesToTime, startOfDayInTz, timeToMinutes } from '../../common/utils/date.util';

export interface CheckInWindow {
  label: 'early' | 'special' | 'temp' | 'morning' | 'afternoon';
  /** Minutes since local midnight, inclusive. */
  start: number;
  /** Minutes since local midnight, inclusive. */
  end: number;
}

export const CHECK_IN_WINDOWS: readonly CheckInWindow[] = [
  { label: 'morning', start: 9 * 60, end: 9 * 60 + 30 },
  { label: 'afternoon', start: 13 * 60 + 30, end: 14 * 60 + 15 },
];

export const WORKDAY_START_MINUTES = 9 * 60;
export const WORKDAY_END_MINUTES = 17 * 60 + 30;
export const REQUIRED_DAILY_MINUTES = WORKDAY_END_MINUTES - WORKDAY_START_MINUTES; // 510
/** Last minute (17:45, inclusive) to confirm check-out with location. */
export const CHECKOUT_CONFIRM_DEADLINE_MINUTES = 17 * 60 + 45;

/** Time allowed to check out after planned overtime ends (or is rejected). */
export const CHECKOUT_GRACE_MINUTES = CHECKOUT_CONFIRM_DEADLINE_MINUTES - WORKDAY_END_MINUTES; // 15

/** Length of the early check-in window that opens at an approved early start. */
export const EARLY_CHECK_IN_WINDOW_MINUTES = 30;

/** Temp staff check in at any time from 9:00 to 17:30. */
export const TEMP_STAFF_CHECK_IN_WINDOW: CheckInWindow = { label: 'temp', start: 9 * 60, end: 17 * 60 + 30 };

/** Temp staff: designation "Temp Staff" or an SGPLTEMP employee number. */
export const isTempStaff = (employee: {
  employeeNo?: string | null;
  designation?: string | null;
  designationName?: string | null;
} | null | undefined): boolean => {
  if (!employee) return false;
  const named = (value?: string | null) => (value ?? '').trim().toLowerCase() === 'temp staff';
  return named(employee.designationName) || named(employee.designation)
    || (employee.employeeNo ?? '').toUpperCase().startsWith('SGPLTEMP');
};

/** Latest check-in on a special check-in day (3:00 PM), so the day ends the same night. */
export const LATEST_SPECIAL_CHECK_IN_MINUTES = 15 * 60;

/** After this minute nobody can check in any more that day (absences are marked then). */
export const CHECK_IN_CLOSES_FOR_THE_DAY_MINUTES = LATEST_SPECIAL_CHECK_IN_MINUTES;

/**
 * The day's approved start: minutes after midnight for an early start,
 * 'any' for a special check-in day (check in at any time), null: regular.
 */
export type ApprovedStart = number | 'any' | null | undefined;

/** An early start can be any time before the regular 9:00 start. */
export const isEarlyStartTime = (minutes: number): boolean =>
  Number.isInteger(minutes) && minutes >= 0 && minutes < WORKDAY_START_MINUTES;

export interface Shift {
  /** Minutes since local midnight. */
  start: number;
  /** start + 8 h 30 min. */
  end: number;
  /** Last minute (inclusive) to confirm the check-out: end + 15 min. */
  checkOutBy: number;
}

/** The working day for a start time (null: the regular 9:00 start). */
export const shiftFor = (startMinutes?: number | null): Shift => {
  const start = startMinutes ?? WORKDAY_START_MINUTES;
  const end = start + REQUIRED_DAILY_MINUTES;
  return { start, end, checkOutBy: end + CHECKOUT_GRACE_MINUTES };
};

export const earlyCheckInWindow = (startMinutes: number): CheckInWindow => ({
  label: 'early',
  start: startMinutes,
  end: startMinutes + EARLY_CHECK_IN_WINDOW_MINUTES,
});

export const windowLabel = (window: CheckInWindow): string =>
  `${formatClock(window.start)}–${formatClock(window.end)}`;

/** 12-hour clock label, e.g. 1:30 PM. */
export const formatClock = (minutes: number): string => {
  const hours24 = Math.floor(minutes / 60);
  const mins = minutes % 60;
  const suffix = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${String(mins).padStart(2, '0')} ${suffix}`;
};

export const CHECK_IN_WINDOWS_TEXT = CHECK_IN_WINDOWS.map(windowLabel).join(' and ');

export const specialCheckInWindow: CheckInWindow = { label: 'special', start: 0, end: LATEST_SPECIAL_CHECK_IN_MINUTES };

/**
 * Check-in windows of a day: the regular ones plus an approved early start,
 * or the whole special day. Temp staff have 9:00–17:30 in place of the
 * regular windows (and, on a special day, also until 17:30).
 */
export const checkInWindowsFor = (approved?: ApprovedStart, tempStaff = false): CheckInWindow[] => {
  if (approved === 'any') {
    return tempStaff ? [{ ...specialCheckInWindow, end: TEMP_STAFF_CHECK_IN_WINDOW.end }] : [specialCheckInWindow];
  }
  const regular = tempStaff ? [TEMP_STAFF_CHECK_IN_WINDOW] : [...CHECK_IN_WINDOWS];
  return approved == null ? regular : [earlyCheckInWindow(approved), ...regular];
};

/**
 * The start of the day for a check-in at `now`: the approved early start, the
 * check-in minute itself on a special day, null (9:00) otherwise.
 */
export const shiftStartForCheckIn = (now: Date, approved?: ApprovedStart): number | null =>
  approved === 'any' ? minutesOfDayInTz(now) : approved ?? null;

/** The window `now` falls in, or null when check-in is closed. */
export const activeCheckInWindow = (
  now: Date = new Date(),
  approved?: ApprovedStart,
  tempStaff = false,
): CheckInWindow | null => {
  const minute = minutesOfDayInTz(now);
  return checkInWindowsFor(approved, tempStaff).find((window) => minute >= window.start && minute <= window.end) ?? null;
};

/** The instant at which `minutes` past local midnight falls on the day of `day`. */
export const atLocalMinutes = (day: Date, minutes: number): Date =>
  new Date(startOfDayInTz(day).getTime() + minutes * 60_000);

/** End of regular working time (17:30, or 8 h 30 min after an early start) on the day of `day`. */
export const workdayEndOn = (day: Date, shiftStartMinutes?: number | null): Date =>
  atLocalMinutes(day, shiftFor(shiftStartMinutes).end);

export const checkInStatus = (now: Date = new Date(), approved?: ApprovedStart, tempStaff = false) => {
  const minute = minutesOfDayInTz(now);
  const windows = checkInWindowsFor(approved, tempStaff);
  const active = activeCheckInWindow(now, approved, tempStaff);
  const next = windows.find((window) => window.start > minute) ?? null;
  const earlyStartMinutes = typeof approved === 'number' ? approved : null;
  // A special day starts at the check-in; until then show it as starting now.
  const shift = shiftFor(approved === 'any' ? Math.min(minute, LATEST_SPECIAL_CHECK_IN_MINUTES) : earlyStartMinutes);
  return {
    open: !!active,
    window: active?.label ?? null,
    closesAt: active ? atLocalMinutes(now, active.end + 1) : null,
    nextOpensAt: next ? atLocalMinutes(now, next.start) : null,
    windows: windows.map((window) => ({
      label: window.label,
      start: minutesToTime(window.start),
      end: minutesToTime(window.end),
    })),
    /** Approved early start for today (HH:mm), or null. */
    earlyStart: earlyStartMinutes == null ? null : minutesToTime(earlyStartMinutes),
    /** Approved special check-in today: check in any time until this (HH:mm), or null. */
    specialCheckInUntil: approved === 'any' ? minutesToTime(windows[0].end) : null,
    /** Temp staff: check in at any time from 9:00 to 17:30. */
    tempStaff,
    workdayStart: minutesToTime(shift.start),
    workdayEnd: minutesToTime(shift.end),
    requiredDailyMinutes: REQUIRED_DAILY_MINUTES,
    serverTime: now,
  };
};

export interface DailyCredit {
  /** Minutes worked inside regular time (check-in → check-out, capped at 17:30). */
  regularMinutes: number;
  /** Approved overtime minutes for the day. */
  approvedOvertimeMinutes: number;
  /** 510 − regular, never negative. */
  shortfallMinutes: number;
  /** Portion of approved overtime used to cover the shortfall. */
  overtimeUsedForShortfall: number;
  /** Shortfall still uncovered after applying approved overtime. */
  remainingShortfallMinutes: number;
  /** Approved overtime beyond the daily requirement — the real overtime. */
  netOvertimeMinutes: number;
  /** regular + approved overtime. */
  creditedMinutes: number;
}

/**
 * Applies the "overtime fills the daily requirement first" rule.
 * Pass the already-approved overtime only.
 */
export const computeDailyCredit = (
  regularMinutes: number,
  approvedOvertimeMinutes: number,
): DailyCredit => {
  const regular = Math.max(0, Math.min(regularMinutes, REQUIRED_DAILY_MINUTES));
  const approved = Math.max(0, approvedOvertimeMinutes);
  const shortfall = REQUIRED_DAILY_MINUTES - regular;
  const used = Math.min(approved, shortfall);
  return {
    regularMinutes: regular,
    approvedOvertimeMinutes: approved,
    shortfallMinutes: shortfall,
    overtimeUsedForShortfall: used,
    remainingShortfallMinutes: shortfall - used,
    netOvertimeMinutes: approved - used,
    creditedMinutes: regular + approved,
  };
};

/** Regular minutes between check-in and check-out, clipped to the day's shift (09:00–17:30 by default). */
export const regularMinutesBetween = (checkIn: Date, checkOut: Date, shiftStartMinutes?: number | null): number => {
  const shift = shiftFor(shiftStartMinutes);
  const start = Math.max(checkIn.getTime(), atLocalMinutes(checkIn, shift.start).getTime());
  const end = Math.min(checkOut.getTime(), atLocalMinutes(checkIn, shift.end).getTime());
  return Math.max(0, Math.floor((end - start) / 60_000));
};

export interface CreditableAttendance {
  checkInTime: Date | null;
  checkOutTime: Date | null;
  workingMinutes: number | null;
  /** Approved early start of the day; null or missing: 9:00. */
  shiftStartMinutes?: number | null;
  /** An ABSENT day counts like a day without a check-in (no shortfall). */
  status?: string | null;
}

/**
 * Splits a day's approved overtime into the part that makes up the
 * 8 h 30 min day and the part that is real overtime. This is the single
 * place the split is made, so every screen shows the same figures.
 *
 * While the day is still open the regular time is projected to 17:30 (the
 * moment the shift closes). Days without a check-in (leave, absence) are not
 * expected to meet the requirement, so nothing is deducted for them.
 */
export const creditForAttendance = (
  attendance: CreditableAttendance | null | undefined,
  approvedOvertimeMinutes: number,
): DailyCredit => {
  if (!attendance?.checkInTime || attendance.status === 'ABSENT') {
    return {
      ...computeDailyCredit(REQUIRED_DAILY_MINUTES, approvedOvertimeMinutes),
      regularMinutes: 0,
      creditedMinutes: Math.max(0, approvedOvertimeMinutes),
    };
  }
  const shiftStart = attendance.shiftStartMinutes;
  const regular = attendance.checkOutTime
    ? attendance.workingMinutes ?? regularMinutesBetween(attendance.checkInTime, attendance.checkOutTime, shiftStart)
    : regularMinutesBetween(attendance.checkInTime, workdayEndOn(attendance.checkInTime, shiftStart), shiftStart);
  return computeDailyCredit(regular, approvedOvertimeMinutes);
};

/** Overtime minutes that count: what was worked, or the full request if unknown. */
export const countedOvertimeMinutes = (
  overtime: { durationMinutes: number; workedMinutes?: number | null },
): number => overtime.workedMinutes ?? overtime.durationMinutes;

/** Overtime worked by checking out at `checkOut`, at most the requested time. */
export const overtimeWorkedUntil = (
  checkIn: Date,
  checkOut: Date,
  durationMinutes: number,
  shiftStartMinutes?: number | null,
): number => {
  const worked = Math.floor((checkOut.getTime() - workdayEndOn(checkIn, shiftStartMinutes).getTime()) / 60_000);
  return Math.max(0, Math.min(worked, durationMinutes));
};

export interface PlannedOvertime {
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  endTime: string;
  /** When it was approved or rejected. */
  approvedAt: Date | null;
}

export interface CheckOutPlan {
  /** Planned end of the overtime, or null when there is none. */
  overtimeEndsAt: Date | null;
  /** Last minute to check out in the app. */
  checkOutBy: Date;
  /** From this instant the day is closed automatically. */
  autoCloseFrom: Date;
  /** The check-out time recorded by an automatic check-out. */
  autoCheckOutAt: Date;
}

/**
 * When a checked-in day has to be closed. Without overtime: by 17:45. With
 * pending or approved overtime: by 15 minutes after its planned end. After a
 * rejection: 15 minutes from the decision, but never before 17:45.
 */
export const checkOutPlan = (
  checkIn: Date,
  overtimes: readonly PlannedOvertime[],
  shiftStartMinutes?: number | null,
): CheckOutPlan => {
  const shift = shiftFor(shiftStartMinutes);
  const build = (by: Date, rest: Omit<CheckOutPlan, 'checkOutBy' | 'autoCloseFrom'>): CheckOutPlan => ({
    checkOutBy: by,
    // checkOutBy is inclusive to the end of that minute.
    autoCloseFrom: new Date(by.getTime() + 60_000),
    ...rest,
  });
  const active = overtimes.find((overtime) => overtime.status !== 'REJECTED');
  if (active) {
    const end = Math.max(timeToMinutes(active.endTime), shift.end);
    const endsAt = atLocalMinutes(checkIn, end);
    return build(atLocalMinutes(checkIn, end + CHECKOUT_GRACE_MINUTES), {
      overtimeEndsAt: endsAt,
      autoCheckOutAt: endsAt,
    });
  }
  const rejectedAt = Math.max(0, ...overtimes.map((overtime) => overtime.approvedAt?.getTime() ?? 0));
  const standard = atLocalMinutes(checkIn, shift.checkOutBy).getTime();
  return build(new Date(Math.max(standard, rejectedAt + CHECKOUT_GRACE_MINUTES * 60_000)), {
    overtimeEndsAt: null,
    autoCheckOutAt: atLocalMinutes(checkIn, shift.end),
  });
};

/** Local clock label of an instant, e.g. 7:45 PM. */
export const clockAt = (instant: Date): string => formatClock(minutesOfDayInTz(instant));

/** Hours and minutes for messages, e.g. 1h 30m. */
export const formatDuration = (minutes: number): string => {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours === 0) return `${mins}m`;
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
};
