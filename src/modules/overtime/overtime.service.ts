import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AttendanceStatus, NotificationType, OvertimePaymentStatus, OvertimeStatus, Prisma, Role, WorkAssignmentStatus } from '@prisma/client';
import { Cron } from '@nestjs/schedule';
import { AuditService } from '../../common/audit/audit.module';
import { AuthUser } from '../../common/types/auth.types';
import {
  addDays,
  minutesOfDayInTz,
  minutesToTime,
  timeToMinutes,
  todayDateString,
} from '../../common/utils/date.util';
import {
  normalizePagination,
  paginated,
  PaginatedResult,
  safeOrderBy,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import {
  atLocalMinutes,
  CHECKOUT_GRACE_MINUTES,
  checkOutPlan,
  clockAt,
  countedOvertimeMinutes,
  creditForAttendance,
  CreditableAttendance,
  formatClock,
  formatDuration,
  REQUIRED_DAILY_MINUTES,
  shiftFor,
  workdayEndOn,
} from '../attendance/attendance-policy';
import {
  AttendanceService,
  CHECK_OUT_NOT_CAPTURED,
  LIVE_LOCATION_WINDOW_MINUTES,
} from '../attendance/attendance.service';

/** Silent live-location requests per automatic check-out, and the gap between them. */
const LIVE_LOCATION_MAX_REQUESTS = 3;
const LIVE_LOCATION_RETRY_MINUTES = 5;
import { NotificationsService } from '../notifications/notifications.service';
import {
  CreateOvertimeDto,
  ListOvertimeDto,
  OvertimeDecisionDto,
  RecordOvertimePaymentDto,
} from './dto/overtime.dto';

const overtimeInclude = {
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
  approvedBy: { select: { id: true, firstName: true, lastName: true } },
  attendance: {
    select: { id: true, checkInTime: true, checkOutTime: true, workingMinutes: true, shiftStartMinutes: true },
  },
} satisfies Prisma.OvertimeInclude;

type OvertimeRecord = Prisma.OvertimeGetPayload<{ include: typeof overtimeInclude }>;

/**
 * How this overtime is applied: it first makes up the hours missing from the
 * 8 h 30 min day, and only the rest is overtime. For a pending request this
 * is what approving it would give; rejected overtime counts for nothing.
 */
export const overtimeSplit = (
  record: Pick<OvertimeRecord, 'durationMinutes' | 'workedMinutes' | 'status'> & {
    attendance: CreditableAttendance | null;
  },
) => {
  const minutes = record.status === OvertimeStatus.REJECTED ? 0 : countedOvertimeMinutes(record);
  const credit = creditForAttendance(record.attendance, minutes);
  return {
    requiredDailyMinutes: REQUIRED_DAILY_MINUTES,
    shortfallMinutes: credit.shortfallMinutes,
    overtimeUsedForShortfall: credit.overtimeUsedForShortfall,
    netOvertimeMinutes: credit.netOvertimeMinutes,
  };
};

const overtimeResponse = (record: OvertimeRecord) => ({ ...record, ...overtimeSplit(record) });

/** e.g. "30m makes up the 8h 30m day and 1h 30m is overtime". */
const splitText = (split: ReturnType<typeof overtimeSplit>): string => {
  const day = `the ${formatDuration(split.requiredDailyMinutes)} day`;
  if (split.overtimeUsedForShortfall === 0) return 'all of it is overtime';
  if (split.netOvertimeMinutes === 0) return `all of it makes up ${day}`;
  return `${formatDuration(split.overtimeUsedForShortfall)} makes up ${day} and ${formatDuration(split.netOvertimeMinutes)} is overtime`;
};

/** Overtime can only be requested for time after the day's end and before midnight. */
const LATEST_OVERTIME_END_MINUTES = 23 * 60 + 59;
/**
 * Staff may submit overtime only inside this window on the day itself: from
 * 15 minutes before regular time ends to 15 minutes after (17:15–17:45 for
 * the regular day, inclusive of the last minute; it moves with an early
 * start). Requests are therefore planned overtime, so their end time may lie
 * in the future.
 */
export const OVERTIME_APPLY_LEAD_MINUTES = 15;
export const overtimeApplyWindow = (shiftStartMinutes?: number | null) => {
  const { end } = shiftFor(shiftStartMinutes);
  return { start: end - OVERTIME_APPLY_LEAD_MINUTES, end: end + CHECKOUT_GRACE_MINUTES };
};
const applyWindowText = (shiftStartMinutes?: number | null): string => {
  const window = overtimeApplyWindow(shiftStartMinutes);
  return `${formatClock(window.start)} and ${formatClock(window.end)}`;
};
const insideApplyWindow = (now: Date, shiftStartMinutes?: number | null): boolean => {
  const minute = minutesOfDayInTz(now);
  const window = overtimeApplyWindow(shiftStartMinutes);
  return minute >= window.start && minute <= window.end;
};
/** Reminder goes out ten minutes before regular time ends (17:20). */
const OVERTIME_REMINDER_LEAD_MINUTES = 10;
type OvertimeOwner = { employeeId: string; managerId?: never } | { managerId: string; employeeId?: never };

@Injectable()
export class OvertimeService {
  private readonly logger = new Logger(OvertimeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly attendance: AttendanceService,
    private readonly notifications: NotificationsService,
  ) {}

  private async resolveOwner(actor: AuthUser, employeeOverride?: string): Promise<OvertimeOwner> {
    if (actor.role === Role.EMPLOYEE) {
      return { employeeId: await this.attendance.resolveEmployeeId(actor) };
    }
    if (actor.role === Role.MANAGER) {
      return { managerId: await this.attendance.resolveManagerId(actor) };
    }
    if (employeeOverride) return { employeeId: employeeOverride };
    throw new BadRequestException('employeeId is required');
  }

  private async ownerCompanyId(owner: OvertimeOwner): Promise<string | null> {
    if (owner.employeeId) {
      return (await this.prisma.employee.findUnique({
        where: { id: owner.employeeId },
        select: { companyId: true },
      }))?.companyId ?? null;
    }
    return (await this.prisma.manager.findUnique({
      where: { id: owner.managerId },
      select: { companyId: true },
    }))?.companyId ?? null;
  }

  /**
   * The job-in-progress rule: overtime is allowed only when the staff member
   * has work in progress, or finished a job after regular time ended that day
   * (so a job completed at 8 PM can still be claimed afterwards).
   */
  private async hasOvertimeWork(owner: OvertimeOwner, day: Date, shiftStartMinutes?: number | null): Promise<boolean> {
    const after = workdayEndOn(day, shiftStartMinutes);
    const before = atLocalMinutes(addDays(day, 1), 0);
    const completedLate = { completedAt: { gte: after, lt: before } };
    if (owner.employeeId) {
      return !!await this.prisma.workAssignment.findFirst({
        where: {
          employeeId: owner.employeeId,
          OR: [{ status: WorkAssignmentStatus.IN_PROGRESS }, completedLate],
        },
        select: { id: true },
      });
    }
    return !!await this.prisma.workOrder.findFirst({
      where: { managerId: owner.managerId, OR: [{ status: 'IN_PROGRESS' }, completedLate] },
      select: { id: true },
    });
  }

  /**
   * Resolves the requested overtime span. Overtime always starts when the
   * day's regular time ends (17:30, earlier after an early start). Staff
   * apps always send 17:30 as startTime, so for them it is ignored; for
   * admins it is optional and checked by the caller. Older app versions send
   * only `requestedMinutes`.
   */
  private overtimeSpan(dto: CreateOvertimeDto, dayEnd: number, isStaffRequest: boolean): { start: number; end: number } {
    const start = dto.startTime && !isStaffRequest ? timeToMinutes(dto.startTime) : dayEnd;
    if (dto.endTime) return { start, end: timeToMinutes(dto.endTime) };
    if (dto.requestedMinutes) return { start, end: dayEnd + dto.requestedMinutes };
    throw new BadRequestException('Provide the overtime end time');
  }

  async request(dto: CreateOvertimeDto, actor: AuthUser): Promise<unknown> {
    const owner = await this.resolveOwner(actor, dto.employeeId);
    const companyId = await this.ownerCompanyId(owner);
    if (!companyId || (actor.role !== Role.SUPER_ADMIN && companyId !== actor.companyId)) {
      throw new ForbiddenException('Staff member is outside your company');
    }
    const date = dto.date.slice(0, 10);
    const day = new Date(`${date}T00:00:00.000Z`);
    if (Number.isNaN(day.getTime())) throw new BadRequestException('Invalid date');

    const now = new Date();
    const today = todayDateString(now);
    const isStaffRequest = actor.role === Role.EMPLOYEE || actor.role === Role.MANAGER;
    if (isStaffRequest && date !== today) {
      throw new BadRequestException('Overtime can be requested for today only, near the end of your working day');
    }

    const record = await this.prisma.attendance.findFirst({ where: { ...owner, date: day } });
    if (isStaffRequest && !insideApplyWindow(now, record?.shiftStartMinutes)) {
      throw new BadRequestException(`Overtime can be requested only between ${applyWindowText(record?.shiftStartMinutes)}`);
    }
    if (!record?.checkInTime) {
      throw new BadRequestException('Overtime requires an attendance check-in for that day');
    }
    if (isStaffRequest && record.status === AttendanceStatus.ABSENT) {
      throw new BadRequestException(
        'You checked out with location turned off, so today is marked absent. Overtime cannot be requested.',
      );
    }
    const dayEnd = shiftFor(record.shiftStartMinutes).end;
    const dayEndText = formatClock(dayEnd);
    const localDay = atLocalMinutes(day, 12 * 60); // any instant inside that local day
    if (isStaffRequest && !(await this.hasOvertimeWork(owner, localDay, record.shiftStartMinutes))) {
      throw new BadRequestException(
        `Overtime can be requested only while you have work in progress, or for work completed after ${dayEndText}`,
      );
    }

    const { start, end } = this.overtimeSpan(dto, dayEnd, isStaffRequest);
    if (start !== dayEnd) {
      throw new BadRequestException(`Overtime starts at ${dayEndText}, when regular working time ends`);
    }
    if (end <= start) throw new BadRequestException(`Overtime end time must be after ${dayEndText}`);
    if (end > LATEST_OVERTIME_END_MINUTES) {
      throw new BadRequestException('Overtime must end before midnight');
    }
    // Staff submit planned overtime inside the apply window, so only
    // admin-recorded overtime has to lie in the past.
    if (!isStaffRequest && date === today && atLocalMinutes(localDay, end) > now) {
      throw new BadRequestException('Overtime end time cannot be in the future');
    }
    const durationMinutes = end - start;

    const dup = await this.prisma.overtime.findFirst({
      where: { attendanceId: record.id, status: { not: OvertimeStatus.REJECTED } },
    });
    if (dup) throw new BadRequestException('An overtime entry already exists for this day');

    const created = await this.prisma.overtime.create({
      data: {
        ...owner,
        attendanceId: record.id,
        date: record.date,
        startTime: `${minutesToTime(start)}:00`,
        endTime: `${minutesToTime(end)}:00`,
        durationMinutes,
        breakMinutes: 0,
        reason: dto.reason,
        status: OvertimeStatus.PENDING,
      },
      include: overtimeInclude,
    });
    await this.audit.log({
      action: 'REQUEST_OVERTIME', module: 'overtime',
      entity: 'Overtime', entityId: created.id, userId: actor.id,
      newValues: { durationMinutes, startTime: created.startTime, endTime: created.endTime } as Prisma.InputJsonValue,
    });
    // Already checked out at the end of the day: they are working on after all.
    if (isStaffRequest && record.checkOutTime && record.checkOutTime >= workdayEndOn(record.checkInTime, record.shiftStartMinutes)) {
      await this.attendance.reopenForOvertime(record);
    }
    if (isStaffRequest) {
      const plan = checkOutPlan(record.checkInTime, [
        { status: OvertimeStatus.PENDING, endTime: `${minutesToTime(end)}:00`, approvedAt: null },
      ], record.shiftStartMinutes);
      await this.notifications.notify({
        userId: actor.id,
        title: 'Overtime request sent',
        message: `You asked to work until ${formatClock(end)}. Stay checked in, then check out with location on when you finish, by ${clockAt(plan.checkOutBy)}. You do not need to check out by ${formatClock(shiftFor(record.shiftStartMinutes).checkOutBy)}.`,
        type: NotificationType.OVERTIME_DECISION,
        referenceType: 'overtime',
        referenceId: created.id,
      });
    }
    const staffUser = created.employee?.user ?? created.manager?.user;
    const staffName = staffUser ? `${staffUser.firstName} ${staffUser.lastName}`.trim() : 'A staff member';
    await this.notifications.notifyCompanyRoles(
      companyId,
      [Role.ADMIN, Role.MANAGER],
      {
        title: 'Overtime approval needed',
        message: `${staffName} requested ${formatDuration(durationMinutes)} on ${date} (${formatClock(start)}–${formatClock(end)}). If approved, ${splitText(overtimeSplit(created))}.`,
        type: NotificationType.OVERTIME_REQUESTED,
        referenceType: 'overtime',
        referenceId: created.id,
      },
      [actor.id],
    );
    return overtimeResponse(created);
  }

  async eligibilityToday(actor: AuthUser): Promise<unknown> {
    const owner = await this.resolveOwner(actor);
    const now = new Date();
    const today = todayDateString(now);
    const attendance = await this.prisma.attendance.findFirst({
      where: { ...owner, date: new Date(`${today}T00:00:00.000Z`) },
    });
    // Once checked in the day's start is on the record; before that, an
    // approved early start for today decides.
    // A special check-in day has no start until the check-in itself.
    const approved = attendance?.checkInTime ? attendance.shiftStartMinutes : await this.attendance.approvedEarlyStart(
      owner.employeeId ? { employeeId: owner.employeeId } : { managerId: owner.managerId! },
      new Date(`${today}T00:00:00.000Z`),
    );
    const shiftStart = typeof approved === 'number' ? approved : null;
    const ongoingWork = await this.hasOvertimeWork(owner, now, shiftStart);
    const window = overtimeApplyWindow(shiftStart);
    const eligibleAt = atLocalMinutes(now, window.start);
    const applicationDeadline = atLocalMinutes(now, window.end + 1);
    const existing = attendance ? await this.prisma.overtime.findFirst({
      where: { attendanceId: attendance.id, status: { not: OvertimeStatus.REJECTED } },
      include: overtimeInclude,
    }) : null;
    const shortfallMinutes = creditForAttendance(attendance, 0).shortfallMinutes;
    return {
      employeeId: owner.employeeId ?? null,
      managerId: owner.managerId ?? null,
      date: today,
      attendanceId: attendance?.id ?? null,
      checkInTime: attendance?.checkInTime ?? null,
      checkOutTime: attendance?.checkOutTime ?? null,
      eligibleAt,
      applicationDeadline,
      earliestStartTime: minutesToTime(shiftFor(shiftStart).end),
      shiftStart: minutesToTime(shiftFor(shiftStart).start),
      hasOngoingWork: ongoingWork,
      canApply: !!attendance?.checkInTime && !existing && insideApplyWindow(now, shiftStart) && ongoingWork,
      requiredDailyMinutes: REQUIRED_DAILY_MINUTES,
      shortfallMinutes,
      existingRequest: existing ? overtimeResponse(existing) : null,
    };
  }

  /**
   * Ten minutes before regular time ends (17:20, earlier after an early
   * start) — remind staff with work in progress. Runs every minute and
   * picks the people whose day ends ten minutes from now.
   */
  @Cron('* * * * *', {
    name: 'overtime-ten-minute-reminder',
    timeZone: 'Asia/Kolkata',
  })
  async remindBeforeOvertimeEligibility(now: Date = new Date()): Promise<void> {
    const minute = minutesOfDayInTz(now);
    const today = new Date(`${todayDateString(now)}T00:00:00.000Z`);
    const attendances = await this.prisma.attendance.findMany({
      where: {
        OR: [{ employeeId: { not: null } }, { managerId: { not: null } }],
        date: today,
        checkInTime: { not: null },
        checkOutTime: null,
      },
      select: {
        id: true,
        shiftStartMinutes: true,
        employee: {
          select: {
            userId: true,
            assignments: {
              where: { status: WorkAssignmentStatus.IN_PROGRESS },
              select: { id: true },
              take: 1,
            },
          },
        },
        manager: {
          select: {
            userId: true,
            workOrders: { where: { status: 'IN_PROGRESS' }, select: { id: true }, take: 1 },
          },
        },
      },
      take: 1000,
    });

    for (const attendance of attendances) {
      const shift = shiftFor(attendance.shiftStartMinutes);
      if (shift.end - OVERTIME_REMINDER_LEAD_MINUTES !== minute) continue;
      const userId = attendance.employee?.userId ?? attendance.manager?.userId;
      const hasOngoingWork = attendance.employee
        ? attendance.employee.assignments.length > 0
        : (attendance.manager?.workOrders.length ?? 0) > 0;
      if (!userId || !hasOngoingWork) continue;
      const existingReminder = await this.prisma.notification.findFirst({
        where: {
          userId,
          type: NotificationType.OVERTIME_REMINDER,
          referenceId: attendance.id,
          message: { contains: '10 minutes' },
        },
        select: { id: true },
      });
      if (existingReminder) continue;

      await this.notifications.notify({
        userId,
        title: 'Overtime application reminder',
        message: `Regular working time ends in 10 minutes (${formatClock(shift.end)}). Check out with location on between ${formatClock(shift.end)} and ${formatClock(shift.checkOutBy)}, otherwise you are checked out automatically with your last known location. If your work continues, apply from Overtime in your staff profile before ${formatClock(shift.checkOutBy)} instead, stay checked in, and check out when you finish. Overtime starts at ${formatClock(shift.end)} once approved, and first makes up any hours you are short of 8h 30m.`,
        type: NotificationType.OVERTIME_REMINDER,
        referenceType: 'overtime_reminder',
        referenceId: attendance.id,
      });
    }
  }

  /**
   * When regular time ends (17:30, earlier after an early start) — ask
   * everyone still checked in without overtime to confirm check-out with
   * location within 15 minutes. The push opens the app's Attendance screen
   * (ATTENDANCE_*).
   */
  @Cron('* * * * *', { name: 'attendance-confirm-checkout', timeZone: 'Asia/Kolkata' })
  async askToConfirmCheckout(now: Date = new Date()): Promise<void> {
    const minute = minutesOfDayInTz(now);
    const today = new Date(`${todayDateString(now)}T00:00:00.000Z`);
    const attendances = await this.prisma.attendance.findMany({
      where: {
        OR: [{ employeeId: { not: null } }, { managerId: { not: null } }],
        date: today,
        checkInTime: { not: null },
        checkOutTime: null,
        overtimes: { none: { status: { not: OvertimeStatus.REJECTED } } },
      },
      select: {
        id: true,
        shiftStartMinutes: true,
        employee: { select: { userId: true } },
        manager: { select: { userId: true } },
      },
      take: 1000,
    });
    for (const attendance of attendances) {
      const shift = shiftFor(attendance.shiftStartMinutes);
      if (shift.end !== minute) continue;
      const userId = attendance.employee?.userId ?? attendance.manager?.userId;
      if (!userId) continue;
      const by = formatClock(shift.checkOutBy);
      await this.notifications.notify({
        userId,
        title: 'Confirm your check-out',
        message: `Regular working time has ended. Turn on location and check out in the app before ${by}. After that you are checked out automatically at ${formatClock(shift.end)} with your last known location. Still working? Apply for overtime before ${by} instead and check out when you finish.`,
        type: NotificationType.ATTENDANCE_REMINDER,
        referenceType: 'attendance',
        referenceId: attendance.id,
      });
    }
  }

  /** When planned overtime ends — ask staff still checked in to check out. */
  @Cron('* * * * *', { name: 'overtime-end-checkout-reminder', timeZone: 'Asia/Kolkata' })
  async remindOvertimeCheckout(): Promise<void> {
    const now = new Date();
    const ending = await this.prisma.overtime.findMany({
      where: {
        date: new Date(`${todayDateString(now)}T00:00:00.000Z`),
        endTime: `${minutesToTime(minutesOfDayInTz(now))}:00`,
        status: { not: OvertimeStatus.REJECTED },
        attendance: { is: { checkInTime: { not: null }, checkOutTime: null } },
      },
      include: overtimeInclude,
      take: 1000,
    });
    for (const overtime of ending) {
      const userId = overtime.employee?.user.id ?? overtime.manager?.user.id;
      if (!userId || !overtime.attendance?.checkInTime) continue;
      const plan = checkOutPlan(overtime.attendance.checkInTime, [overtime], overtime.attendance.shiftStartMinutes);
      await this.notifications.notify({
        userId,
        title: 'Overtime ended — check out',
        message: `Your overtime was planned until ${clockAt(now)}. Turn on location and check out in the app by ${clockAt(plan.checkOutBy)}.`,
        type: NotificationType.ATTENDANCE_REMINDER,
        referenceType: 'attendance',
        referenceId: overtime.attendance.id,
      });
    }
  }

  /**
   * From the end of each open day until its automatic check-out, asks the
   * phone (silent push) for its live location, up to LIVE_LOCATION_MAX_REQUESTS
   * times, LIVE_LOCATION_RETRY_MINUTES apart, unless a live one already came in.
   */
  private async requestLiveLocations(
    attendance: { id: string; lastLocationAt: Date | null; liveLocationRequests: number; liveLocationRequestedAt: Date | null },
    plan: { autoCheckOutAt: Date; autoCloseFrom: Date },
    userId: string | undefined,
    now: Date,
  ): Promise<void> {
    if (!userId || now < plan.autoCheckOutAt || now >= plan.autoCloseFrom) return;
    const liveFrom = plan.autoCheckOutAt.getTime() - LIVE_LOCATION_WINDOW_MINUTES * 60_000;
    if (attendance.lastLocationAt && attendance.lastLocationAt.getTime() >= liveFrom) return;
    if (attendance.liveLocationRequests >= LIVE_LOCATION_MAX_REQUESTS) return;
    const last = attendance.liveLocationRequestedAt;
    // A request made before this end (e.g. for a changed overtime end) does not count.
    const lastForThisEnd = last && last.getTime() >= plan.autoCheckOutAt.getTime() ? last : null;
    if (lastForThisEnd && now.getTime() - lastForThisEnd.getTime() < LIVE_LOCATION_RETRY_MINUTES * 60_000) return;
    const requests = lastForThisEnd ? attendance.liveLocationRequests + 1 : 1;
    await this.prisma.attendance.update({
      where: { id: attendance.id },
      data: { liveLocationRequests: requests, liveLocationRequestedAt: now },
    });
    await this.notifications.requestLiveLocation(userId, this.attendance.liveLocationTicket(attendance.id, now));
  }

  /**
   * Checks out everyone who has not done so by their deadline (checkOutPlan),
   * with the phone's live location (asked for from the end of the day). With
   * no live location the day is a half day. Without overtime: after 17:45, recorded
   * at 17:30 (both earlier after an early start). With overtime: 15 minutes after its planned
   * end, recorded at that end, and the full overtime counts. Runs every minute so it also closes
   * any day left open (e.g. server downtime).
   */
  @Cron('* * * * *', { name: 'attendance-workday-end-auto-checkout', timeZone: 'Asia/Kolkata' })
  async autoCheckoutAfterStandardShift(): Promise<void> {
    const now = new Date();
    const today = new Date(`${todayDateString(now)}T00:00:00.000Z`);
    // Each day's own deadline (checkOutPlan) decides, so early days close
    // 15 minutes after their own end.
    const attendances = await this.prisma.attendance.findMany({
      where: {
        OR: [{ employeeId: { not: null } }, { managerId: { not: null } }],
        checkInTime: { not: null },
        checkOutTime: null,
        date: { lte: today },
      },
      select: {
        id: true,
        checkInTime: true,
        status: true,
        shiftStartMinutes: true,
        lastLocationAt: true,
        liveLocationRequests: true,
        liveLocationRequestedAt: true,
        overtimes: { select: { status: true, endTime: true, approvedAt: true } },
        employee: {
          select: {
            userId: true,
            companyId: true,
            assignments: {
              where: { status: WorkAssignmentStatus.IN_PROGRESS },
              select: { id: true },
              take: 1,
            },
          },
        },
        manager: {
          select: {
            userId: true,
            companyId: true,
            workOrders: { where: { status: 'IN_PROGRESS' }, select: { id: true }, take: 1 },
          },
        },
      },
      take: 500,
    });
    for (const attendance of attendances) {
      if (!attendance.checkInTime) continue;
      const plan = checkOutPlan(attendance.checkInTime, attendance.overtimes ?? [], attendance.shiftStartMinutes);
      const userId = attendance.employee?.userId ?? attendance.manager?.userId;
      const companyId = attendance.employee?.companyId ?? attendance.manager?.companyId;
      if (now < plan.autoCloseFrom) {
        await this.requestLiveLocations(attendance, plan, userId, now).catch((error: unknown) =>
          this.logger.warn(`Live location request failed: ${error instanceof Error ? error.message : String(error)}`),
        );
        continue;
      }
      const closed = await this.attendance.closeAttendance(
        attendance,
        plan.autoCheckOutAt,
        companyId,
      );
      if (!closed || !userId) continue;
      const hasOngoingWork = attendance.employee
        ? attendance.employee.assignments.length > 0
        : (attendance.manager?.workOrders.length ?? 0) > 0;
      const captured = closed.checkOutLocationSource !== CHECK_OUT_NOT_CAPTURED;
      const text = captured
        ? `You did not check out by ${clockAt(plan.checkOutBy)}, so you were checked out automatically at ${clockAt(plan.autoCheckOutAt)} with your phone's live location.`
        : `You did not check out by ${clockAt(plan.checkOutBy)}, so you were checked out automatically at ${clockAt(plan.autoCheckOutAt)}. Your phone's live location could not be captured, so today is marked Half Day. Check out yourself by ${clockAt(plan.checkOutBy)} to avoid this.`;
      await this.notifications.notify({
        userId,
        title: 'Auto checked out',
        message: hasOngoingWork && !plan.overtimeEndsAt
          ? `${text} Your work is still in progress. Time after ${clockAt(plan.autoCheckOutAt)} counts only as approved overtime.`
          : text,
        type: NotificationType.ATTENDANCE_AUTO_CHECKOUT,
        referenceType: 'attendance',
        referenceId: attendance.id,
      });
    }
  }

  async list(query: ListOvertimeDto, actor: AuthUser): Promise<PaginatedResult<unknown>> {
    const { skip, take, page, limit, sortBy, sortOrder, search } = normalizePagination(query);
    const and: Prisma.OvertimeWhereInput[] = [];
    if (actor.role !== Role.SUPER_ADMIN) {
      and.push({
        OR: [
          { employee: { companyId: actor.companyId ?? '__none__' } },
          { manager: { companyId: actor.companyId ?? '__none__' } },
        ],
      });
    }
    if (actor.role === Role.EMPLOYEE) {
      and.push({ employeeId: await this.attendance.resolveEmployeeId(actor) });
    } else if (query.mine && actor.role === Role.MANAGER) {
      and.push({ managerId: await this.attendance.resolveManagerId(actor) });
    } else if (query.employeeId) {
      and.push({ employeeId: query.employeeId });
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
    const where: Prisma.OvertimeWhereInput = {
      ...(and.length ? { AND: and } : {}),
      ...(search ? { reason: { contains: search, mode: 'insensitive' } } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.overtime.findMany({
        where, skip, take,
        orderBy: safeOrderBy(sortBy, sortOrder, ['date', 'createdAt', 'status']),
        include: overtimeInclude,
      }),
      this.prisma.overtime.count({ where }),
    ]);
    return paginated(items.map(overtimeResponse), page, limit, total);
  }

  async getById(id: string, actor: AuthUser): Promise<unknown> {
    const record = await this.prisma.overtime.findUnique({ where: { id }, include: overtimeInclude });
    if (!record) throw new NotFoundException('Overtime record not found');
    if (actor.role === Role.EMPLOYEE) {
      const employeeId = await this.attendance.resolveEmployeeId(actor);
      if (record.employeeId !== employeeId) {
        throw new ForbiddenException('You cannot access another employee record');
      }
    }
    this.assertCompany(record, actor);
    return overtimeResponse(record);
  }

  async decide(id: string, dto: OvertimeDecisionDto, actor: AuthUser): Promise<unknown> {
    const record = await this.prisma.overtime.findUnique({
      where: { id },
      include: overtimeInclude,
    });
    if (!record) throw new NotFoundException('Overtime record not found');
    this.assertCompany(record, actor);
    if (record.status !== OvertimeStatus.PENDING) {
      throw new BadRequestException(`Overtime is already ${record.status}`);
    }
    const updated = await this.prisma.overtime.update({
      where: { id },
      data: { status: dto.decision, approvedById: actor.id, approvedAt: new Date() },
      include: overtimeInclude,
    });
    await this.audit.log({
      action: dto.decision === OvertimeStatus.APPROVED ? 'APPROVE_OVERTIME' : 'REJECT_OVERTIME',
      module: 'overtime', entity: 'Overtime', entityId: id, userId: actor.id,
    });
    const day = updated.attendance;
    const approved = dto.decision === OvertimeStatus.APPROVED;
    let checkOutText = '';
    if (day?.checkInTime && !day.checkOutTime) {
      const plan = checkOutPlan(day.checkInTime, [updated], day.shiftStartMinutes);
      checkOutText = approved
        ? ` Check out with location on when you finish, by ${clockAt(plan.checkOutBy)}.`
        : ` Check out with location on by ${clockAt(plan.checkOutBy)}.`;
    }
    const staffUserId = record.employee?.user.id ?? record.manager?.user.id;
    if (staffUserId) await this.notifications.notify({
      userId: staffUserId,
      title: `Overtime ${dto.decision.toLowerCase()}`,
      message: dto.decision === OvertimeStatus.APPROVED
        ? `Your overtime on ${todayDateString(record.date)} from ${formatClock(timeToMinutes(record.startTime))} (${formatDuration(record.durationMinutes)}) was approved: ${splitText(overtimeSplit(updated))}.${checkOutText}`
        : `Your overtime on ${todayDateString(record.date)} (${formatDuration(record.durationMinutes)}) was rejected. Time after ${formatClock(timeToMinutes(record.startTime))} will not be counted.${checkOutText}`,
      type: NotificationType.OVERTIME_DECISION,
      referenceType: 'overtime', referenceId: id,
    });
    return overtimeResponse(updated);
  }

  async recordPayment(
    id: string,
    dto: RecordOvertimePaymentDto,
    actor: AuthUser,
  ): Promise<unknown> {
    const record = await this.prisma.overtime.findUnique({
      where: { id },
      include: overtimeInclude,
    });
    if (!record) throw new NotFoundException('Overtime record not found');
    this.assertCompany(record, actor);
    if (record.status !== OvertimeStatus.APPROVED) {
      throw new BadRequestException('Only approved overtime can be paid');
    }
    if (record.paymentStatus === OvertimePaymentStatus.PAID) {
      throw new BadRequestException('Payment has already been recorded');
    }

    const paidAt = new Date();
    const updated = await this.prisma.overtime.update({
      where: { id },
      data: {
        paymentAmount: new Prisma.Decimal(dto.amount.toFixed(2)),
        paymentStatus: OvertimePaymentStatus.PAID,
        paidAt,
        paymentReference: dto.paymentReference,
      },
      include: overtimeInclude,
    });
    await this.audit.log({
      action: 'RECORD_OVERTIME_PAYMENT',
      module: 'overtime',
      entity: 'Overtime',
      entityId: id,
      userId: actor.id,
      newValues: {
        paymentAmount: dto.amount.toFixed(2),
        paymentStatus: OvertimePaymentStatus.PAID,
        paidAt: paidAt.toISOString(),
        paymentReference: dto.paymentReference,
      } as Prisma.InputJsonValue,
    });
    const staffUserId = record.employee?.user.id ?? record.manager?.user.id;
    if (staffUserId) await this.notifications.notify({
      userId: staffUserId,
      title: 'Overtime payment recorded',
      message: `A payment of ₹${dto.amount.toFixed(2)} for your approved overtime on ${todayDateString(record.date)} has been recorded.`,
      type: NotificationType.OVERTIME_DECISION,
      referenceType: 'overtime',
      referenceId: id,
    });
    return overtimeResponse(updated);
  }

  private assertCompany(
    record: { employee: { companyId: string } | null; manager: { companyId: string } | null },
    actor: AuthUser,
  ): void {
    if (actor.role !== Role.SUPER_ADMIN &&
      (record.employee?.companyId ?? record.manager?.companyId) !== actor.companyId) {
      throw new ForbiddenException('Overtime is outside your company');
    }
  }

}
