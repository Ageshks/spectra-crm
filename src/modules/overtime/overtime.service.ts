import {
  BadRequestException,
  ForbiddenException,
  Injectable,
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
  CHECKOUT_CONFIRM_DEADLINE_MINUTES,
  creditForAttendance,
  formatClock,
  formatDuration,
  REQUIRED_DAILY_MINUTES,
  WORKDAY_END_MINUTES,
  workdayEndOn,
} from '../attendance/attendance-policy';
import { AttendanceService } from '../attendance/attendance.service';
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
  attendance: { select: { checkInTime: true, checkOutTime: true, workingMinutes: true } },
} satisfies Prisma.OvertimeInclude;

type OvertimeRecord = Prisma.OvertimeGetPayload<{ include: typeof overtimeInclude }>;

/**
 * How this overtime is applied: it first makes up the hours missing from the
 * 8 h 30 min day, and only the rest is overtime. For a pending request this
 * is what approving it would give; rejected overtime counts for nothing.
 */
export const overtimeSplit = (
  record: Pick<OvertimeRecord, 'attendance' | 'durationMinutes' | 'status'>,
) => {
  const minutes = record.status === OvertimeStatus.REJECTED ? 0 : record.durationMinutes;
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

/** Overtime can only be requested for time after 17:30 and before midnight. */
const LATEST_OVERTIME_END_MINUTES = 23 * 60 + 59;
/**
 * Staff may submit overtime only inside this window on the day itself
 * (17:15–17:45 local, inclusive of the 17:45 minute). Requests are therefore
 * planned overtime, so their end time may lie in the future.
 */
export const OVERTIME_APPLY_START_MINUTES = 17 * 60 + 15;
export const OVERTIME_APPLY_END_MINUTES = 17 * 60 + 45;
const OVERTIME_APPLY_WINDOW_TEXT = '5:15 PM and 5:45 PM';
const insideApplyWindow = (now: Date): boolean => {
  const minute = minutesOfDayInTz(now);
  return minute >= OVERTIME_APPLY_START_MINUTES && minute <= OVERTIME_APPLY_END_MINUTES;
};
/** Reminder goes out ten minutes before regular time ends (17:20). */
const OVERTIME_REMINDER_LEAD_MINUTES = 10;
type OvertimeOwner = { employeeId: string; managerId?: never } | { managerId: string; employeeId?: never };

@Injectable()
export class OvertimeService {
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
   * has work in progress, or finished a job after 17:30 on that day (so a job
   * completed at 8 PM can still be claimed afterwards).
   */
  private async hasOvertimeWork(owner: OvertimeOwner, day: Date): Promise<boolean> {
    const after = workdayEndOn(day);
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
   * Resolves the requested overtime span. Overtime always starts at 17:30,
   * when regular time ends; `startTime` is optional and checked by the
   * caller. Older app versions send only `requestedMinutes`.
   */
  private overtimeSpan(dto: CreateOvertimeDto): { start: number; end: number } {
    if (dto.endTime) {
      return { start: dto.startTime ? timeToMinutes(dto.startTime) : WORKDAY_END_MINUTES, end: timeToMinutes(dto.endTime) };
    }
    if (dto.requestedMinutes) {
      return { start: WORKDAY_END_MINUTES, end: WORKDAY_END_MINUTES + dto.requestedMinutes };
    }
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
    if (isStaffRequest) {
      if (date !== today) {
        throw new BadRequestException(`Overtime can be requested for today only, between ${OVERTIME_APPLY_WINDOW_TEXT}`);
      }
      if (!insideApplyWindow(now)) {
        throw new BadRequestException(`Overtime can be requested only between ${OVERTIME_APPLY_WINDOW_TEXT}`);
      }
    }

    const record = await this.prisma.attendance.findFirst({ where: { ...owner, date: day } });
    if (!record?.checkInTime) {
      throw new BadRequestException('Overtime requires an attendance check-in for that day');
    }
    const localDay = atLocalMinutes(day, 12 * 60); // any instant inside that local day
    if (isStaffRequest && !(await this.hasOvertimeWork(owner, localDay))) {
      throw new BadRequestException(
        'Overtime can be requested only while you have work in progress, or for work completed after 5:30 PM',
      );
    }

    const { start, end } = this.overtimeSpan(dto);
    if (start !== WORKDAY_END_MINUTES) {
      throw new BadRequestException('Overtime starts at 5:30 PM, when regular working time ends');
    }
    if (end <= start) throw new BadRequestException('Overtime end time must be after 5:30 PM');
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
    const ongoingWork = await this.hasOvertimeWork(owner, now);
    const eligibleAt = atLocalMinutes(now, OVERTIME_APPLY_START_MINUTES);
    const applicationDeadline = atLocalMinutes(now, OVERTIME_APPLY_END_MINUTES + 1);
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
      earliestStartTime: minutesToTime(WORKDAY_END_MINUTES),
      hasOngoingWork: ongoingWork,
      canApply: !!attendance?.checkInTime && !existing && insideApplyWindow(now) && ongoingWork,
      requiredDailyMinutes: REQUIRED_DAILY_MINUTES,
      shortfallMinutes,
      existingRequest: existing ? overtimeResponse(existing) : null,
    };
  }

  /** 17:20 — remind staff with work in progress that regular time ends soon. */
  @Cron(`${30 - OVERTIME_REMINDER_LEAD_MINUTES} 17 * * *`, {
    name: 'overtime-ten-minute-reminder',
    timeZone: 'Asia/Kolkata',
  })
  async remindBeforeOvertimeEligibility(): Promise<void> {
    const today = new Date(`${todayDateString(new Date())}T00:00:00.000Z`);
    const attendances = await this.prisma.attendance.findMany({
      where: {
        OR: [{ employeeId: { not: null } }, { managerId: { not: null } }],
        date: today,
        checkInTime: { not: null },
        checkOutTime: null,
      },
      select: {
        id: true,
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
        message: 'Regular working time ends in 10 minutes (5:30 PM). Check out with location on between 5:30 and 5:45 PM, otherwise today is marked as a half day. If your work continues, also apply from Overtime in your staff profile before 5:45 PM. Overtime starts at 5:30 PM once approved, and first makes up any hours you are short of 8h 30m.',
        type: NotificationType.OVERTIME_REMINDER,
        referenceType: 'overtime_reminder',
        referenceId: attendance.id,
      });
    }
  }

  /**
   * 17:30 — ask everyone still checked in to confirm check-out with location
   * on by 17:45. The push opens the app's Attendance screen (ATTENDANCE_*).
   */
  @Cron('30 17 * * *', { name: 'attendance-confirm-checkout', timeZone: 'Asia/Kolkata' })
  async askToConfirmCheckout(): Promise<void> {
    const today = new Date(`${todayDateString(new Date())}T00:00:00.000Z`);
    const attendances = await this.prisma.attendance.findMany({
      where: {
        OR: [{ employeeId: { not: null } }, { managerId: { not: null } }],
        date: today,
        checkInTime: { not: null },
        checkOutTime: null,
      },
      select: { id: true, employee: { select: { userId: true } }, manager: { select: { userId: true } } },
      take: 1000,
    });
    for (const attendance of attendances) {
      const userId = attendance.employee?.userId ?? attendance.manager?.userId;
      if (!userId) continue;
      await this.notifications.notify({
        userId,
        title: 'Confirm your check-out',
        message: 'Regular working time has ended. Turn on location and check out in the app before 5:45 PM to be marked present. If you have not checked out by 5:45 PM, today is marked as a half day.',
        type: NotificationType.ATTENDANCE_REMINDER,
        referenceType: 'attendance',
        referenceId: attendance.id,
      });
    }
  }

  /**
   * After the 17:45 confirmation deadline, checks out everyone still checked
   * in at 17:30 without a location and marks the day HALF_DAY (they did not
   * confirm check-out with location). Runs every minute so it also closes
   * any day left open (e.g. server downtime); those are closed the same way.
   */
  @Cron('* * * * *', { name: 'attendance-workday-end-auto-checkout', timeZone: 'Asia/Kolkata' })
  async autoCheckoutAfterStandardShift(): Promise<void> {
    const now = new Date();
    const today = new Date(`${todayDateString(now)}T00:00:00.000Z`);
    const dayOver = minutesOfDayInTz(now) > CHECKOUT_CONFIRM_DEADLINE_MINUTES;
    const attendances = await this.prisma.attendance.findMany({
      where: {
        OR: [{ employeeId: { not: null } }, { managerId: { not: null } }],
        checkInTime: { not: null },
        checkOutTime: null,
        date: dayOver ? { lte: today } : { lt: today },
      },
      select: {
        id: true,
        checkInTime: true,
        status: true,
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
      const userId = attendance.employee?.userId ?? attendance.manager?.userId;
      const companyId = attendance.employee?.companyId ?? attendance.manager?.companyId;
      const closed = await this.attendance.closeAttendance(
        attendance,
        workdayEndOn(attendance.checkInTime),
        companyId,
        undefined,
        AttendanceStatus.HALF_DAY,
      );
      if (!closed || !userId) continue;
      const hasOngoingWork = attendance.employee
        ? attendance.employee.assignments.length > 0
        : (attendance.manager?.workOrders.length ?? 0) > 0;
      const halfDay = 'You did not check out with location on by 5:45 PM, so you were checked out automatically at 5:30 PM and today is marked as a half day.';
      await this.notifications.notify({
        userId,
        title: 'Auto checked out — half day',
        message: hasOngoingWork
          ? `${halfDay} Your work is still in progress. Time after 5:30 PM counts only if you applied for overtime by 5:45 PM and it is approved.`
          : halfDay,
        type: NotificationType.ATTENDANCE_AUTO_CHECKOUT,
        referenceType: hasOngoingWork ? 'overtime_reminder' : 'attendance',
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
    const staffUserId = record.employee?.user.id ?? record.manager?.user.id;
    if (staffUserId) await this.notifications.notify({
      userId: staffUserId,
      title: `Overtime ${dto.decision.toLowerCase()}`,
      message: dto.decision === OvertimeStatus.APPROVED
        ? `Your overtime on ${todayDateString(record.date)} from 5:30 PM (${formatDuration(record.durationMinutes)}) was approved: ${splitText(overtimeSplit(updated))}.`
        : `Your overtime on ${todayDateString(record.date)} (${formatDuration(record.durationMinutes)}) was rejected. Time after 5:30 PM will not be counted.`,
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
