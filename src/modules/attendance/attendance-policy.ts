/**
 * Attendance timing policy (application timezone, default Asia/Kolkata).
 *
 * * Check-in is only accepted inside the check-in windows:
 *   09:00–09:30 (morning) and 13:30–14:15 (afternoon).
 * * Regular working time is 09:00–17:30. From 17:30 to 17:45 staff confirm
 *   their check-out with location (recorded at 17:30, status by hours
 *   worked). Anyone who has not checked out by 17:45 is checked out
 *   automatically at 17:30 without a location and marked HALF_DAY.
 * * The daily requirement is 8 h 30 min. Approved overtime first covers any
 *   shortfall of that day; only the remainder counts as overtime.
 */
import { minutesOfDayInTz, minutesToTime, startOfDayInTz } from '../../common/utils/date.util';

export interface CheckInWindow {
  label: 'morning' | 'afternoon';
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

/** The window `now` falls in, or null when check-in is closed. */
export const activeCheckInWindow = (now: Date = new Date()): CheckInWindow | null => {
  const minute = minutesOfDayInTz(now);
  return CHECK_IN_WINDOWS.find((window) => minute >= window.start && minute <= window.end) ?? null;
};

/** The instant at which `minutes` past local midnight falls on the day of `day`. */
export const atLocalMinutes = (day: Date, minutes: number): Date =>
  new Date(startOfDayInTz(day).getTime() + minutes * 60_000);

/** End of regular working time (17:30) on the day of `day`. */
export const workdayEndOn = (day: Date): Date => atLocalMinutes(day, WORKDAY_END_MINUTES);

export const checkInStatus = (now: Date = new Date()) => {
  const minute = minutesOfDayInTz(now);
  const active = activeCheckInWindow(now);
  const next = CHECK_IN_WINDOWS.find((window) => window.start > minute) ?? null;
  return {
    open: !!active,
    window: active?.label ?? null,
    closesAt: active ? atLocalMinutes(now, active.end + 1) : null,
    nextOpensAt: next ? atLocalMinutes(now, next.start) : null,
    windows: CHECK_IN_WINDOWS.map((window) => ({
      label: window.label,
      start: minutesToTime(window.start),
      end: minutesToTime(window.end),
    })),
    workdayStart: minutesToTime(WORKDAY_START_MINUTES),
    workdayEnd: minutesToTime(WORKDAY_END_MINUTES),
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

/** Regular minutes between check-in and check-out, clipped to 09:00–17:30. */
export const regularMinutesBetween = (checkIn: Date, checkOut: Date): number => {
  const start = Math.max(checkIn.getTime(), atLocalMinutes(checkIn, WORKDAY_START_MINUTES).getTime());
  const end = Math.min(checkOut.getTime(), workdayEndOn(checkIn).getTime());
  return Math.max(0, Math.floor((end - start) / 60_000));
};

export interface CreditableAttendance {
  checkInTime: Date | null;
  checkOutTime: Date | null;
  workingMinutes: number | null;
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
  if (!attendance?.checkInTime) {
    return {
      ...computeDailyCredit(REQUIRED_DAILY_MINUTES, approvedOvertimeMinutes),
      regularMinutes: 0,
      creditedMinutes: Math.max(0, approvedOvertimeMinutes),
    };
  }
  const regular = attendance.checkOutTime
    ? attendance.workingMinutes ?? regularMinutesBetween(attendance.checkInTime, attendance.checkOutTime)
    : regularMinutesBetween(attendance.checkInTime, workdayEndOn(attendance.checkInTime));
  return computeDailyCredit(regular, approvedOvertimeMinutes);
};

/** Hours and minutes for messages, e.g. 1h 30m. */
export const formatDuration = (minutes: number): string => {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours === 0) return `${mins}m`;
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
};
