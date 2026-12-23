import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Attendance, AttendanceStatus, EarlyStartStatus, NotificationType, OvertimeStatus, Prisma, Role } from '@prisma/client';
import { AuditService } from '../../common/audit/audit.module';
import { SETTING_KEYS } from '../../common/constants';
import { SettingsService } from '../../common/settings/settings.module';
import { AuthUser } from '../../common/types/auth.types';
import { minutesOfDayInTz, minutesToTime, timeToMinutes, todayDateString } from '../../common/utils/date.util';
import { isValidCoordinate } from '../../common/utils/geo.util';
import {
  normalizePagination,
  paginated,
  safeOrderBy,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WorkingCalendarService } from '../working-calendar/working-calendar.service';
import {
  CheckInDto,
  CheckOutDto,
  ListAttendanceDto,
  MonthlyReportDto,
  LiveLocationDto,
  RegularizeAttendanceDto,
} from './dto/attendance.dto';
import { LIVE_TICKET_TTL_MS, signLiveTicket, verifyLiveTicket } from './attendance-live-ticket';
import {
  activeCheckInWindow,
  ApprovedStart,
  atLocalMinutes,
  checkInStatus,
  checkInWindowsFor,
  checkOutPlan,
  clockAt,
  countedOvertimeMinutes,
  creditForAttendance,
  formatClock,
  isTempStaff,
  overtimeWorkedUntil,
  REQUIRED_DAILY_MINUTES,
  regularMinutesBetween,
  shiftFor,
  shiftStartForCheckIn,
  windowLabel,
  workdayEndOn,
} from './attendance-policy';

export const attendanceInclude = {
  employee: {
    select: {
      id: true,
      companyId: true,
      employeeNo: true,
      user: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  manager: {
    select: {
      id: true,
      companyId: true,
      title: true,
      user: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  overtimes: {
    select: { durationMinutes: true, workedMinutes: true, status: true, endTime: true, approvedAt: true },
  },
} satisfies Prisma.AttendanceInclude;

type AttendanceRecord = Prisma.AttendanceGetPayload<{ include: typeof attendanceInclude }>;
type AttendanceResponse = Omit<AttendanceRecord, 'overtimes' | 'lastLatitude' | 'lastLongitude' | 'lastLocationAt'> & {
  employeeName: string | null;
  employeeNo: string | null;
  approvedOvertimeMinutes: number;
  pendingOvertimeMinutes: number;
  /** Approved overtime that made up the 8 h 30 min day. */
  overtimeUsedForShortfall: number;
  /** Approved overtime left after the 8 h 30 min day is made up. */
  netOvertimeMinutes: number;
  /** While checked in: when today's overtime is planned to end. */
  overtimeEndsAt: Date | null;
  /** While checked in: last minute to check out in the app. */
  checkOutBy: Date | null;
  /** The day's regular hours, HH:mm (09:00–17:30, or from an approved early start). */
  shiftStart: string;
  shiftEnd: string;
};

const overtimeMinutes = (
  overtimes: { durationMinutes: number; workedMinutes?: number | null; status: OvertimeStatus }[],
  status: OvertimeStatus,
): number => overtimes
  .filter((overtime) => overtime.status === status)
  .reduce((sum, overtime) => sum + countedOvertimeMinutes(overtime), 0);

const attendanceResponse = (record: AttendanceRecord | null): AttendanceResponse | null => {
  if (!record) return null;
  const user = record.employee?.user ?? record.manager?.user;
  const employeeName = user ? `${user.firstName} ${user.lastName}`.trim() : null;
  // The last reported location is internal (it only feeds the live check-out
  // location) and an old last-known check-out location is never shown.
  const { overtimes = [], lastLatitude: _lat, lastLongitude: _lng, lastLocationAt: _at, ...attendance } = record;
  void _lat; void _lng; void _at;
  const hideCheckOutLocation = attendance.checkOutLocationSource === 'LAST_KNOWN';
  const credit = creditForAttendance(attendance, overtimeMinutes(overtimes, OvertimeStatus.APPROVED));
  const plan = attendance.checkInTime && !attendance.checkOutTime
    ? checkOutPlan(attendance.checkInTime, overtimes, attendance.shiftStartMinutes)
    : null;
  const shift = shiftFor(attendance.shiftStartMinutes);
  return {
    ...attendance,
    ...(hideCheckOutLocation
      ? { checkOutLatitude: null, checkOutLongitude: null, checkOutLocationAt: null }
      : {}),
    employeeName,
    employeeNo: record.employee?.employeeNo ?? null,
    approvedOvertimeMinutes: credit.approvedOvertimeMinutes,
    pendingOvertimeMinutes: overtimeMinutes(overtimes, OvertimeStatus.PENDING),
    overtimeUsedForShortfall: credit.overtimeUsedForShortfall,
    netOvertimeMinutes: credit.netOvertimeMinutes,
    overtimeEndsAt: plan?.overtimeEndsAt ?? null,
    checkOutBy: plan?.checkOutBy ?? null,
    shiftStart: minutesToTime(shift.start),
    shiftEnd: minutesToTime(shift.end),
  };
};

/** checkOutLocationSource when staff checked out with location off (marked absent). */
export const CHECK_OUT_LOCATION_OFF = 'LOCATION_OFF';
/** Automatic check-out with the phone's live location. */
export const CHECK_OUT_LIVE = 'LIVE';
/** Automatic check-out without a live location (marked half day). */
export const CHECK_OUT_NOT_CAPTURED = 'NOT_CAPTURED';
/** A location reported this long before an automatic check-out still counts as live. */
export const LIVE_LOCATION_WINDOW_MINUTES = 5;
/** Working time kept on a half day caused by a missing live location: half the day. */
const HALF_DAY_MINUTES = Math.floor(REQUIRED_DAILY_MINUTES / 2);

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly workingCalendar: WorkingCalendarService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private liveTicketSecret(): string {
    const secret = this.config?.get<string>('jwt.accessSecret') ?? this.config?.get<string>('JWT_ACCESS_SECRET');
    if (!secret) throw new Error('JWT access secret is not configured');
    return `live-location|${secret}`;
  }

  /** The data of a silent push asking the phone for its live location now. */
  liveLocationTicket(attendanceId: string, now = new Date()): Record<string, string> {
    const expiresAt = now.getTime() + LIVE_TICKET_TTL_MS;
    return {
      type: 'LIVE_LOCATION_REQUEST',
      attendanceId,
      expires: String(expiresAt),
      signature: signLiveTicket(this.liveTicketSecret(), attendanceId, expiresAt),
    };
  }

  /**
   * The phone answering a live location request, possibly from the
   * background: checked by its signed ticket instead of a login session.
   */
  async reportLiveLocation(dto: LiveLocationDto): Promise<{ recorded: boolean }> {
    if (!verifyLiveTicket(this.liveTicketSecret(), dto.attendanceId, Number(dto.expires), dto.signature)) {
      throw new ForbiddenException('This location request has expired');
    }
    if (!isValidCoordinate(dto.latitude, dto.longitude)) {
      throw new BadRequestException('Valid latitude and longitude are required');
    }
    const updated = await this.prisma.attendance.updateMany({
      where: { id: dto.attendanceId, checkInTime: { not: null }, checkOutTime: null },
      data: { lastLatitude: dto.latitude, lastLongitude: dto.longitude, lastLocationAt: new Date() },
    });
    return { recorded: updated.count > 0 };
  }

  async resolveEmployeeId(actor: AuthUser): Promise<string> {
    if (actor.employeeId) return actor.employeeId;
    const employee = await this.prisma.employee.findUnique({
      where: { userId: actor.id },
      select: { id: true },
    });
    if (!employee) throw new ForbiddenException('Employee profile not found');
    return employee.id;
  }

  async resolveManagerId(actor: AuthUser): Promise<string> {
    if (actor.managerId) return actor.managerId;
    const manager = await this.prisma.manager.findUnique({
      where: { userId: actor.id },
      select: { id: true },
    });
    if (!manager) throw new ForbiddenException('Manager profile not found');
    return manager.id;
  }

  /** Temp staff check in at any time from 9:00 to 17:30 (attendance-policy isTempStaff). */
  async isTempStaff(staff: { employeeId: string } | { managerId: string }): Promise<boolean> {
    if (!('employeeId' in staff)) return false;
    const employee = await this.prisma.employee.findUnique({
      where: { id: staff.employeeId },
      select: { employeeNo: true, designation: true, designationRecord: { select: { name: true } } },
    });
    return isTempStaff(employee && { ...employee, designationName: employee.designationRecord?.name });
  }

  private async resolveStaff(actor: AuthUser): Promise<{ employeeId: string } | { managerId: string }> {
    if (actor.role === Role.EMPLOYEE) {
      return { employeeId: await this.resolveEmployeeId(actor) };
    }
    if (actor.role === Role.MANAGER) {
      return { managerId: await this.resolveManagerId(actor) };
    }
    throw new ForbiddenException('Staff profile not found');
  }

  /**
   * The approved special start covering `date`: minutes after midnight for an
   * early start, 'any' for a special check-in day (check in at any time),
   * null when there is none.
   */
  async approvedEarlyStart(
    staff: { employeeId: string } | { managerId: string },
    date: Date,
  ): Promise<ApprovedStart> {
    const request = await this.prisma.earlyStartRequest.findFirst({
      where: { ...staff, status: EarlyStartStatus.APPROVED, date: { lte: date }, endDate: { gte: date } },
      orderBy: { createdAt: 'desc' },
      select: { startTime: true },
    });
    if (!request) return null;
    return request.startTime ? timeToMinutes(request.startTime) : 'any';
  }

  async checkIn(dto: CheckInDto, actor: AuthUser): Promise<unknown> {
    const staff = await this.resolveStaff(actor);
    const now = new Date();
    if (!(await this.workingCalendar.isWorkingDate(todayDateString(now), actor.companyId))) {
      throw new BadRequestException('Today is marked as a non-working day in the working calendar');
    }
    const earlyStart = await this.approvedEarlyStart(staff, new Date(todayDateString(now)));
    const tempStaff = await this.isTempStaff(staff);
    if (!activeCheckInWindow(now, earlyStart, tempStaff)) {
      if (earlyStart === 'any') {
        const until = checkInWindowsFor(earlyStart, tempStaff)[0].end;
        throw new BadRequestException(
          `Check-in is closed. On your special check-in days you can check in until ${formatClock(until)}.`,
        );
      }
      const windows = checkInWindowsFor(earlyStart, tempStaff).map(windowLabel).join(', ');
      throw new BadRequestException(`Check-in is closed. You can check in between ${windows}.`);
    }
    // Check-in location is always captured so admins can see where staff
    // started from (Attendance → Open map), the same as at check-out.
    if (!isValidCoordinate(dto.latitude, dto.longitude)) {
      throw new BadRequestException(
        'Your location is required to check in. Allow location access and try again.',
      );
    }
    // Server timestamp — never trust client time.
    const today = new Date(todayDateString(now));
    const existing = await this.prisma.attendance.findUnique({
      where: 'employeeId' in staff
        ? { employeeId_date: { employeeId: staff.employeeId, date: today } }
        : { managerId_date: { managerId: staff.managerId, date: today } },
    });
    if (existing?.checkInTime) {
      throw new BadRequestException('You have already checked in today');
    }
    const base = {
      checkInTime: now,
      // The approved early start (or, on a special day, this check-in) sets
      // the whole day: hours, check-out, overtime.
      shiftStartMinutes: shiftStartForCheckIn(now, earlyStart),
      checkInLatitude: dto.latitude,
      checkInLongitude: dto.longitude,
      status: AttendanceStatus.PRESENT,
    };
    const record = existing
      ? await this.prisma.attendance.update({
        where: { id: existing.id }, data: base, include: attendanceInclude,
        })
      : await this.prisma.attendance.create({
          data: { ...staff, date: today, ...base }, include: attendanceInclude,
        });
    await this.audit.log({
      action: 'ATTENDANCE_CHECK_IN', module: 'attendance',
      entity: 'Attendance', entityId: record.id, userId: actor.id,
    });
    return attendanceResponse(record);
  }

  async checkOut(dto: CheckOutDto, actor: AuthUser): Promise<unknown> {
    const staff = await this.resolveStaff(actor);
    // Check-out location is always captured so admins can see where staff
    // left from (Attendance → Open map). The app may instead say the phone's
    // location is off: the check-out is then accepted and the day is absent.
    if (!isValidCoordinate(dto.latitude, dto.longitude) && dto.locationOff !== true) {
      throw new BadRequestException(
        'Your location is required to check out. Allow location access and try again.',
      );
    }
    const now = new Date();
    const today = new Date(todayDateString(now));
    const record = await this.prisma.attendance.findUnique({
      where: 'employeeId' in staff
        ? { employeeId_date: { employeeId: staff.employeeId, date: today } }
        : { managerId_date: { managerId: staff.managerId, date: today } },
      include: attendanceInclude,
    });
    if (!record?.checkInTime) {
      throw new BadRequestException('No active check-in found for today');
    }
    if (record.checkOutTime) {
      throw new BadRequestException('You have already checked out today');
    }
    if (now.getTime() < record.checkInTime.getTime()) {
      throw new BadRequestException('Check-out cannot be before check-in');
    }
    // Reminders ask everyone to check out by 17:45. Someone who applied for
    // overtime and follows them would lose it, so hold them until then.
    const shift = shiftFor(record.shiftStartMinutes);
    const { overtimeEndsAt } = checkOutPlan(record.checkInTime, record.overtimes ?? [], record.shiftStartMinutes);
    if (
      overtimeEndsAt && now < overtimeEndsAt &&
      minutesOfDayInTz(now) <= shift.checkOutBy
    ) {
      throw new BadRequestException(
        `You applied for overtime until ${clockAt(overtimeEndsAt)}. Stay checked in and check out when you finish. If you are leaving early, check out after ${clockAt(atLocalMinutes(record.checkInTime, shift.checkOutBy))}.`,
      );
    }
    const updated = await this.closeAttendance(
      record,
      now,
      actor.companyId,
      { latitude: dto.latitude, longitude: dto.longitude },
      // Staff checking out themselves must send their current location; with
      // location off the day is marked absent.
      { requireDeviceLocation: true },
    );
    if (!updated) throw new BadRequestException('You have already checked out today');
    await this.audit.log({
      action: 'ATTENDANCE_CHECK_OUT', module: 'attendance',
      entity: 'Attendance', entityId: record.id, userId: actor.id,
      newValues: {
        workingMinutes: updated.workingMinutes,
        ...(updated.checkOutLocationSource === CHECK_OUT_LOCATION_OFF
          ? { status: updated.status, locationOff: true }
          : {}),
      } as unknown as Prisma.InputJsonValue,
    });
    return attendanceResponse(updated);
  }

  /**
   * Closes an open attendance record. Only regular time (up to 17:30) is
   * counted as working minutes — time after that is overtime and counts only
   * once an overtime request is approved. With an overtime request the real
   * check-out time is kept and the overtime worked until then is recorded;
   * otherwise the check-out is recorded at 17:30 at the latest. Returns null if the record was
   * already closed (e.g. by the 17:30 auto check-out racing a manual one).
   */
  async closeAttendance(
    record: Pick<Attendance, 'id' | 'checkInTime' | 'status' | 'shiftStartMinutes'>,
    checkOutTime: Date,
    companyId: string | null | undefined,
    location?: { latitude?: number; longitude?: number },
    options: { requireDeviceLocation?: boolean } = {},
  ): Promise<AttendanceRecord | null> {
    if (!record.checkInTime) return null;
    const deviceLocation = isValidCoordinate(location?.latitude, location?.longitude)
      ? { latitude: location!.latitude!, longitude: location!.longitude! }
      : null;
    // A staff member checking out with location off: the day is marked absent.
    const locationOff = options.requireDeviceLocation === true && !deviceLocation;
    // Automatic check-out: only the phone's live location counts, sent in
    // answer to the end-of-day request. Never a last known location; without
    // a live one the day is a half day.
    const automatic = !deviceLocation && !locationOff;
    const live = automatic ? await this.liveCheckOutLocation(record.id, checkOutTime) : null;
    const notCaptured = automatic && !live;
    const overtime = await this.prisma.overtime.findFirst({
      where: { attendanceId: record.id, status: { not: OvertimeStatus.REJECTED } },
      select: { id: true, durationMinutes: true },
    });
    const cappedCheckOut = overtime
      ? checkOutTime
      : new Date(Math.min(checkOutTime.getTime(), workdayEndOn(record.checkInTime, record.shiftStartMinutes).getTime()));
    const workingMinutes = regularMinutesBetween(record.checkInTime, cappedCheckOut, record.shiftStartMinutes);
    const minHalfDay = await this.settings.getNumber(
      SETTING_KEYS.MIN_HALF_DAY_MINUTES, 240, companyId ?? undefined,
    );
    const status = locationOff
      ? AttendanceStatus.ABSENT
      : notCaptured || workingMinutes < minHalfDay ? AttendanceStatus.HALF_DAY : record.status;
    const closed = await this.prisma.attendance.updateMany({
      where: { id: record.id, checkOutTime: null },
      data: {
        checkOutTime: cappedCheckOut,
        checkOutLatitude: deviceLocation?.latitude ?? live?.latitude ?? null,
        checkOutLongitude: deviceLocation?.longitude ?? live?.longitude ?? null,
        checkOutLocationSource: deviceLocation
          ? 'DEVICE'
          : locationOff ? CHECK_OUT_LOCATION_OFF : live ? CHECK_OUT_LIVE : CHECK_OUT_NOT_CAPTURED,
        checkOutLocationAt: deviceLocation ? cappedCheckOut : live?.at ?? null,
        // An absent day counts no working time; a half day at most half the day.
        workingMinutes: locationOff
          ? 0
          : notCaptured ? Math.min(workingMinutes, HALF_DAY_MINUTES) : workingMinutes,
        status,
      },
    });
    if (closed.count === 0) return null;
    // An automatic check-out leaves workedMinutes empty: the full time counts.
    if (overtime && deviceLocation) {
      await this.prisma.overtime.update({
        where: { id: overtime.id },
        data: {
          workedMinutes: overtimeWorkedUntil(
            record.checkInTime, cappedCheckOut, overtime.durationMinutes, record.shiftStartMinutes,
          ),
        },
      });
    }
    return this.prisma.attendance.findUnique({ where: { id: record.id }, include: attendanceInclude });
  }

  /**
   * Someone checked out at the end of the day and then applied for overtime:
   * reopen the day so they check out again when they finish. The location of
   * the first check-out is kept as their last known location.
   */
  async reopenForOvertime(record: Attendance): Promise<void> {
    await this.prisma.attendance.update({
      where: { id: record.id },
      data: {
        checkOutTime: null,
        checkOutLatitude: null,
        checkOutLongitude: null,
        checkOutLocationSource: null,
        checkOutLocationAt: null,
        workingMinutes: null,
        liveLocationRequests: 0,
        liveLocationRequestedAt: null,
        ...(record.checkOutLocationSource === 'DEVICE'
          ? {
              lastLatitude: record.checkOutLatitude,
              lastLongitude: record.checkOutLongitude,
              lastLocationAt: record.checkOutLocationAt,
            }
          : {}),
      },
    });
  }

  /**
   * The phone's live location for an automatic check-out at [checkOutTime]:
   * a location the app reported from LIVE_LOCATION_WINDOW_MINUTES before that
   * time on (in answer to the end-of-day request, or while open). Older
   * reports are not live and are never used.
   */
  async liveCheckOutLocation(
    attendanceId: string,
    checkOutTime: Date,
  ): Promise<{ latitude: number; longitude: number; at: Date } | null> {
    const attendance = await this.prisma.attendance.findUnique({
      where: { id: attendanceId },
      select: { lastLatitude: true, lastLongitude: true, lastLocationAt: true },
    });
    if (!attendance?.lastLocationAt) return null;
    if (!isValidCoordinate(attendance.lastLatitude ?? undefined, attendance.lastLongitude ?? undefined)) return null;
    const liveFrom = checkOutTime.getTime() - LIVE_LOCATION_WINDOW_MINUTES * 60_000;
    if (attendance.lastLocationAt.getTime() < liveFrom) return null;
    return { latitude: attendance.lastLatitude!, longitude: attendance.lastLongitude!, at: attendance.lastLocationAt };
  }

  /**
   * Stores the app's current location for today's open attendance (sent
   * while the app is in the foreground). Used as the check-out location if
   * the staff member is checked out automatically.
   */
  async reportLocation(dto: CheckInDto, actor: AuthUser): Promise<{ recorded: boolean }> {
    if (!isValidCoordinate(dto.latitude, dto.longitude)) {
      throw new BadRequestException('Valid latitude and longitude are required');
    }
    const staff = await this.resolveStaff(actor);
    const today = new Date(todayDateString(new Date()));
    const updated = await this.prisma.attendance.updateMany({
      where: { ...staff, date: today, checkInTime: { not: null }, checkOutTime: null },
      data: { lastLatitude: dto.latitude, lastLongitude: dto.longitude, lastLocationAt: new Date() },
    });
    return { recorded: updated.count > 0 };
  }

  /** Whether check-in is open right now, plus the windows (with today's approved early start). */
  async checkInWindow(actor: AuthUser): Promise<unknown> {
    const now = new Date();
    const staff = actor.role === Role.EMPLOYEE || actor.role === Role.MANAGER
      ? await this.resolveStaff(actor).catch(() => null)
      : null;
    const earlyStart = staff ? await this.approvedEarlyStart(staff, new Date(todayDateString(now))) : null;
    return checkInStatus(now, earlyStart, staff ? await this.isTempStaff(staff) : false);
  }

  /**
   * Monthly attendance for one staff member: every recorded day with its
   * check-in/out times and locations, regular minutes, approved overtime and
   * how that overtime was applied (shortfall first, remainder = overtime).
   */
  async monthlyReport(query: MonthlyReportDto, actor: AuthUser) {
    let owner: { employeeId: string } | { managerId: string };
    if (actor.role === Role.EMPLOYEE) {
      owner = { employeeId: await this.resolveEmployeeId(actor) };
    } else if (query.employeeId) {
      owner = { employeeId: query.employeeId };
    } else if (query.managerId) {
      owner = { managerId: query.managerId };
    } else if (actor.role === Role.MANAGER) {
      owner = { managerId: await this.resolveManagerId(actor) };
    } else {
      throw new BadRequestException('Provide employeeId or managerId');
    }

    const profile = 'employeeId' in owner
      ? await this.prisma.employee.findUnique({
          where: { id: owner.employeeId },
          select: { companyId: true, employeeNo: true, user: { select: { firstName: true, lastName: true } } },
        })
      : await this.prisma.manager.findUnique({
          where: { id: owner.managerId },
          select: { companyId: true, user: { select: { firstName: true, lastName: true } } },
        });
    if (!profile) throw new NotFoundException('Staff profile not found');
    if (actor.role !== Role.SUPER_ADMIN && profile.companyId !== actor.companyId) {
      throw new ForbiddenException('Staff member is outside your company');
    }

    const [year, month] = query.month.split('-').map(Number);
    const from = new Date(Date.UTC(year, month - 1, 1));
    const to = new Date(Date.UTC(year, month, 0));
    const [records, overtimes] = await Promise.all([
      this.prisma.attendance.findMany({
        where: { ...owner, date: { gte: from, lte: to } },
        orderBy: { date: 'asc' },
      }),
      this.prisma.overtime.findMany({
        where: { ...owner, date: { gte: from, lte: to } },
        orderBy: { date: 'asc' },
        select: {
          id: true, date: true, startTime: true, endTime: true, durationMinutes: true,
          workedMinutes: true, status: true, reason: true, attendanceId: true,
        },
      }),
    ]);

    const dayKey = (date: Date): string => date.toISOString().slice(0, 10);
    const overtimeByDay = new Map<string, typeof overtimes>();
    for (const overtime of overtimes) {
      const key = dayKey(overtime.date);
      overtimeByDay.set(key, [...(overtimeByDay.get(key) ?? []), overtime]);
    }
    const keys = new Set([...records.map((r) => dayKey(r.date)), ...overtimeByDay.keys()]);
    const recordByDay = new Map(records.map((r) => [dayKey(r.date), r]));

    const totals = {
      daysPresent: 0, daysAbsent: 0, daysOnLeave: 0, regularMinutes: 0, approvedOvertimeMinutes: 0,
      pendingOvertimeMinutes: 0, overtimeUsedForShortfall: 0,
      remainingShortfallMinutes: 0, netOvertimeMinutes: 0, creditedMinutes: 0,
    };
    const days = [...keys].sort().map((date) => {
      const record = recordByDay.get(date);
      const dayOvertimes = overtimeByDay.get(date) ?? [];
      const approved = overtimeMinutes(dayOvertimes, OvertimeStatus.APPROVED);
      const pending = overtimeMinutes(dayOvertimes, OvertimeStatus.PENDING);
      // Checked out with location off: absent, even with check-in times.
      const worked = !!record?.checkInTime && record.status !== AttendanceStatus.ABSENT;
      // Today's shortfall is not final until the day ends.
      const open = worked && !record?.checkOutTime;
      const split = creditForAttendance(record, approved);
      // An open day is split against its projected hours, but hours that have
      // not been worked yet are not reported as worked.
      const credit = open ? { ...split, regularMinutes: 0, creditedMinutes: approved } : split;
      if (worked) totals.daysPresent += 1;
      else if (record?.status === AttendanceStatus.ABSENT) totals.daysAbsent += 1;
      else if (record?.status === AttendanceStatus.LEAVE) totals.daysOnLeave += 1;
      totals.regularMinutes += credit.regularMinutes;
      totals.approvedOvertimeMinutes += credit.approvedOvertimeMinutes;
      totals.pendingOvertimeMinutes += pending;
      totals.overtimeUsedForShortfall += credit.overtimeUsedForShortfall;
      totals.netOvertimeMinutes += credit.netOvertimeMinutes;
      totals.creditedMinutes += credit.creditedMinutes;
      if (worked && !open) totals.remainingShortfallMinutes += credit.remainingShortfallMinutes;
      return {
        date,
        attendanceId: record?.id ?? null,
        status: record?.status ?? null,
        checkInTime: record?.checkInTime ?? null,
        checkOutTime: record?.checkOutTime ?? null,
        checkInLatitude: record?.checkInLatitude ?? null,
        checkInLongitude: record?.checkInLongitude ?? null,
        // An old last-known check-out location is never shown.
        checkOutLatitude: record?.checkOutLocationSource === 'LAST_KNOWN' ? null : record?.checkOutLatitude ?? null,
        checkOutLongitude: record?.checkOutLocationSource === 'LAST_KNOWN' ? null : record?.checkOutLongitude ?? null,
        autoCheckedOut: !!record?.checkOutTime && (
          [CHECK_OUT_LIVE, CHECK_OUT_NOT_CAPTURED, 'LAST_KNOWN'].includes(record.checkOutLocationSource ?? '') ||
          (record.checkOutLocationSource == null && record.checkOutLatitude == null)
        ),
        checkOutLocationSource: record?.checkOutLocationSource ?? null,
        checkOutLocationAt: record?.checkOutLocationAt ?? null,
        inProgress: open,
        shiftStart: minutesToTime(shiftFor(record?.shiftStartMinutes).start),
        shiftEnd: minutesToTime(shiftFor(record?.shiftStartMinutes).end),
        pendingOvertimeMinutes: pending,
        overtimes: dayOvertimes,
        ...credit,
      };
    });

    const user = profile.user;
    return {
      month: query.month,
      requiredDailyMinutes: REQUIRED_DAILY_MINUTES,
      staff: {
        ...owner,
        name: `${user.firstName} ${user.lastName}`.trim(),
        employeeNo: 'employeeNo' in profile ? profile.employeeNo : null,
      },
      totals,
      days,
    };
  }

  async today(actor: AuthUser): Promise<unknown> {
    const staff = await this.resolveStaff(actor);
    const today = new Date(todayDateString(new Date()));
    const record = await this.prisma.attendance.findUnique({
      where: 'employeeId' in staff
        ? { employeeId_date: { employeeId: staff.employeeId, date: today } }
        : { managerId_date: { managerId: staff.managerId, date: today } },
      include: attendanceInclude,
    });
    return attendanceResponse(record);
  }

  async regularize(dto: RegularizeAttendanceDto, actor: AuthUser): Promise<unknown> {
    if (!!dto.employeeId === !!dto.managerId) {
      throw new BadRequestException('Provide exactly one employeeId or managerId');
    }
    const owner = dto.employeeId
      ? { employeeId: dto.employeeId }
      : { managerId: dto.managerId! };
    const staffCompany = dto.employeeId
      ? await this.prisma.employee.findUnique({ where: { id: dto.employeeId }, select: { companyId: true } })
      : await this.prisma.manager.findUnique({ where: { id: dto.managerId! }, select: { companyId: true } });
    if (!staffCompany) throw new NotFoundException('Staff profile not found');
    if (actor.role !== Role.SUPER_ADMIN && staffCompany.companyId !== actor.companyId) {
      throw new ForbiddenException('Staff member is outside your company');
    }

    const date = new Date(`${dto.date.slice(0, 10)}T00:00:00.000Z`);
    const existing = await this.prisma.attendance.findUnique({
      where: dto.employeeId
        ? { employeeId_date: { employeeId: dto.employeeId, date } }
        : { managerId_date: { managerId: dto.managerId!, date } },
    });
    const record = existing
      ? await this.prisma.attendance.update({
          where: { id: existing.id }, data: { status: dto.status }, include: attendanceInclude,
        })
      : await this.prisma.attendance.create({
          data: { ...owner, date, status: dto.status }, include: attendanceInclude,
        });
    await this.audit.log({
      action: 'REGULARIZE_ATTENDANCE', module: 'attendance',
      entity: 'Attendance', entityId: record.id, userId: actor.id,
      oldValues: existing ? { status: existing.status } as Prisma.InputJsonValue : undefined,
      newValues: { status: dto.status, date: dto.date } as Prisma.InputJsonValue,
    });
    const staffUserId = record.employee?.user.id ?? record.manager?.user.id;
    if (staffUserId && staffUserId !== actor.id) {
      const label = dto.status.replace('_', ' ').toLowerCase();
      await this.notifications.notify({
        userId: staffUserId,
        title: 'Attendance updated',
        message: `Your attendance for ${dto.date.slice(0, 10)} was marked as ${label} by an administrator.`,
        type: NotificationType.ATTENDANCE_UPDATED,
        referenceType: 'attendance',
        referenceId: record.id,
      });
    }
    return attendanceResponse(record);
  }

  async list(query: ListAttendanceDto, actor: AuthUser) {
    const { skip, take, page, limit, sortBy, sortOrder } = normalizePagination(query);
    const and: Prisma.AttendanceWhereInput[] = [];
    if (actor.role === Role.EMPLOYEE) {
      and.push(await this.resolveStaff(actor));
    } else if (query.mine && actor.role === Role.MANAGER) {
      and.push(await this.resolveStaff(actor));
    } else if (actor.role === Role.MANAGER) {
      const manager = await this.resolveStaff(actor);
      if (!('managerId' in manager)) throw new ForbiddenException('Manager profile not found');
      and.push({
        OR: [
          { manager: { companyId: actor.companyId ?? '__none__' } },
          { employee: { companyId: actor.companyId ?? '__none__' } },
        ],
      });
    } else {
      if (query.employeeId) and.push({ employeeId: query.employeeId });
      if (query.managerId) and.push({ managerId: query.managerId });
      if (actor.role !== Role.SUPER_ADMIN) {
        and.push({ OR: [{ employee: { companyId: actor.companyId ?? '__none__' } }, { manager: { companyId: actor.companyId ?? '__none__' } }] });
      }
    }
    if (query.status) and.push({ status: query.status });
    if (query.dateFrom || query.dateTo) {
      and.push({
        date: {
          ...(query.dateFrom ? { gte: new Date(query.dateFrom) } : {}),
          ...(query.dateTo ? { lte: new Date(query.dateTo) } : {}),
        },
      });
    }
    const where: Prisma.AttendanceWhereInput = and.length ? { AND: and } : {};
    const [items, total] = await this.prisma.$transaction([
      this.prisma.attendance.findMany({
        where, skip, take,
        orderBy: safeOrderBy(sortBy, sortOrder, ['date', 'createdAt', 'status']),
        include: attendanceInclude,
      }),
      this.prisma.attendance.count({ where }),
    ]);
    return paginated(items.map((record) => attendanceResponse(record)!), page, limit, total);
  }

  async getById(id: string, actor: AuthUser): Promise<unknown> {
    const record = await this.prisma.attendance.findUnique({ where: { id }, include: attendanceInclude });
    if (!record) throw new NotFoundException('Attendance record not found');
    if (actor.role === Role.EMPLOYEE) {
      const employeeId = await this.resolveEmployeeId(actor);
      if (record.employeeId !== employeeId) throw new ForbiddenException('You cannot access another staff attendance record');
    } else if (actor.role === Role.MANAGER) {
      if (record.employee?.companyId !== actor.companyId && record.manager?.companyId !== actor.companyId) {
        throw new ForbiddenException('Attendance is outside your company');
      }
    } else if (actor.role !== Role.SUPER_ADMIN && record.employee?.companyId !== actor.companyId && record.manager?.companyId !== actor.companyId) {
      throw new ForbiddenException('Attendance record is outside your company');
    }
    return attendanceResponse(record);
  }
}
