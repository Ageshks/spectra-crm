import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EarlyStartStatus, LeaveStatus, NotificationType, Prisma, Role } from '@prisma/client';
import { AuditService } from '../../common/audit/audit.module';
import { AuthUser } from '../../common/types/auth.types';
import { addDays, minutesOfDayInTz, minutesToTime, timeToMinutes, todayDateString } from '../../common/utils/date.util';
import { normalizePagination, paginated, PaginatedResult } from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import {
  atLocalMinutes,
  EARLY_CHECK_IN_WINDOW_MINUTES,
  formatClock,
  isEarlyStartTime,
  shiftFor,
} from '../attendance/attendance-policy';
import { AttendanceService } from '../attendance/attendance.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WorkingCalendarService } from '../working-calendar/working-calendar.service';
import { CreateEarlyStartDto, EarlyStartDecisionDto, ListEarlyStartsDto } from './dto/early-starts.dto';

/** How far ahead staff can ask for an early start. */
export const EARLY_START_MAX_DAYS_AHEAD = 60;

const person = { select: { id: true, firstName: true, lastName: true } };
const earlyStartInclude = {
  employee: { select: { id: true, employeeNo: true, user: person } },
  manager: { select: { id: true, user: person } },
  decidedBy: person,
} satisfies Prisma.EarlyStartRequestInclude;

type EarlyStartRecord = Prisma.EarlyStartRequestGetPayload<{ include: typeof earlyStartInclude }>;
type Staff = { employeeId: string } | { managerId: string };

const dayLabel = (date: Date): string =>
  date.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** The whole day an early start gives, for messages and screens. */
export const earlyStartTimes = (startTime: string) => {
  const shift = shiftFor(timeToMinutes(startTime));
  return {
    checkInFrom: formatClock(shift.start),
    checkInUntil: formatClock(shift.start + EARLY_CHECK_IN_WINDOW_MINUTES),
    dayEnds: formatClock(shift.end),
    overtimeApplyFrom: formatClock(shift.end - 15),
    overtimeApplyUntil: formatClock(shift.checkOutBy),
  };
};

const response = (record: EarlyStartRecord) => {
  const user = record.employee?.user ?? record.manager?.user;
  return {
    ...record,
    date: record.date.toISOString().slice(0, 10),
    staffName: user ? `${user.firstName} ${user.lastName}`.trim() : null,
    staffUserId: user?.id ?? null,
    employeeNo: record.employee?.employeeNo ?? null,
    ...earlyStartTimes(record.startTime),
  };
};

/**
 * Early check-in requests: a staff member who has to travel to a distant
 * site asks to start a day early, at any time before 9:00. An admin approves or rejects
 * it. On an approved day check-in opens at that time for 30 minutes and the
 * 8 h 30 min day, the check-out window and the overtime window all move with
 * it (attendance-policy shiftFor).
 */
@Injectable()
export class EarlyStartsService {
  private readonly logger = new Logger(EarlyStartsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly attendance: AttendanceService,
    private readonly notifications: NotificationsService,
    private readonly workingCalendar: WorkingCalendarService,
  ) {}

  private async staffOf(actor: AuthUser): Promise<Staff> {
    if (actor.role === Role.EMPLOYEE) return { employeeId: await this.attendance.resolveEmployeeId(actor) };
    if (actor.role === Role.MANAGER) return { managerId: await this.attendance.resolveManagerId(actor) };
    throw new ForbiddenException('Only staff and managers can ask for an early check-in');
  }

  async create(dto: CreateEarlyStartDto, actor: AuthUser): Promise<unknown> {
    const staff = await this.staffOf(actor);
    if (!actor.companyId) throw new ForbiddenException('Company context is required');
    const date = dto.date.slice(0, 10);
    const day = new Date(`${date}T00:00:00.000Z`);
    if (Number.isNaN(day.getTime())) throw new BadRequestException('Invalid date');
    const now = new Date();
    const today = todayDateString(now);
    const start = timeToMinutes(dto.startTime);
    if (!isEarlyStartTime(start)) {
      throw new BadRequestException('Choose a start time before 9:00 AM, the usual check-in');
    }
    if (date < today) throw new BadRequestException('Choose today or a later date');
    if (date === today && minutesOfDayInTz(now) >= start) {
      throw new BadRequestException(`It is already past ${formatClock(start)} today. Choose a later date or time.`);
    }
    if (date > todayDateString(addDays(now, EARLY_START_MAX_DAYS_AHEAD))) {
      throw new BadRequestException(`You can ask up to ${EARLY_START_MAX_DAYS_AHEAD} days ahead`);
    }
    if (!(await this.workingCalendar.isWorkingDate(date, actor.companyId))) {
      throw new BadRequestException('That date is a non-working day in the working calendar');
    }
    if ('employeeId' in staff) {
      const onLeave = await this.prisma.leave.findFirst({
        where: { employeeId: staff.employeeId, status: LeaveStatus.APPROVED, startDate: { lte: day }, endDate: { gte: day } },
        select: { id: true },
      });
      if (onLeave) throw new BadRequestException('You are on approved leave that day');
    }
    const checkedIn = await this.prisma.attendance.findFirst({
      where: { ...staff, date: day, checkInTime: { not: null } },
      select: { id: true },
    });
    if (checkedIn) throw new BadRequestException('You have already checked in that day');
    const open = await this.prisma.earlyStartRequest.findFirst({
      where: { ...staff, date: day, status: { in: [EarlyStartStatus.PENDING, EarlyStartStatus.APPROVED] } },
      select: { status: true, startTime: true },
    });
    if (open) {
      throw new ConflictException(
        `You already have ${open.status === EarlyStartStatus.APPROVED ? 'an approved' : 'a pending'} early check-in at ${formatClock(timeToMinutes(open.startTime))} that day. Cancel it first to change the time.`,
      );
    }

    const created = await this.prisma.earlyStartRequest.create({
      data: { ...staff, companyId: actor.companyId, date: day, startTime: dto.startTime, reason: dto.reason?.trim() || null },
      include: earlyStartInclude,
    });
    await this.audit.log({
      action: 'REQUEST_EARLY_START', module: 'early-starts', entity: 'EarlyStartRequest',
      entityId: created.id, userId: actor.id,
      newValues: { date, startTime: dto.startTime } as Prisma.InputJsonValue,
    });
    const result = response(created);
    await this.notifications.notifyCompanyRoles(actor.companyId, [Role.ADMIN], {
      title: 'Early check-in request',
      message: `${result.staffName ?? 'A staff member'} asks to start at ${result.checkInFrom} on ${dayLabel(day)}${created.reason ? `: ${created.reason}` : ''}. Their day would end at ${result.dayEnds}.`,
      type: NotificationType.EARLY_START_REQUESTED,
      referenceType: 'earlyStart',
      referenceId: created.id,
    }, [actor.id]);
    return result;
  }

  async list(query: ListEarlyStartsDto, actor: AuthUser): Promise<PaginatedResult<unknown>> {
    const { skip, take, page, limit } = normalizePagination(query);
    const and: Prisma.EarlyStartRequestWhereInput[] = [];
    if (actor.role === Role.EMPLOYEE || (actor.role === Role.MANAGER && query.mine === 'true')) {
      and.push(await this.staffOf(actor));
    } else if (actor.role !== Role.SUPER_ADMIN) {
      and.push({ companyId: actor.companyId ?? '__none__' });
    }
    if (query.status) and.push({ status: query.status });
    if (query.dateFrom) and.push({ date: { gte: new Date(`${query.dateFrom.slice(0, 10)}T00:00:00.000Z`) } });
    const where: Prisma.EarlyStartRequestWhereInput = { AND: and };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.earlyStartRequest.findMany({
        where, skip, take, include: earlyStartInclude,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      }),
      this.prisma.earlyStartRequest.count({ where }),
    ]);
    return paginated(items.map(response), page, limit, total);
  }

  /** Admins decide until the early check-in window of that day closes. */
  async decide(id: string, dto: EarlyStartDecisionDto, actor: AuthUser): Promise<unknown> {
    const record = await this.prisma.earlyStartRequest.findUnique({ where: { id }, include: earlyStartInclude });
    if (!record) throw new NotFoundException('Early check-in request not found');
    if (actor.role !== Role.SUPER_ADMIN && record.companyId !== actor.companyId) {
      throw new ForbiddenException('Request is outside your company');
    }
    if (record.status !== EarlyStartStatus.PENDING) {
      throw new BadRequestException(`This request is already ${record.status.toLowerCase()}`);
    }
    const start = timeToMinutes(record.startTime);
    const windowClosed = atLocalMinutes(new Date(record.date.getTime() + 12 * 3_600_000), start + EARLY_CHECK_IN_WINDOW_MINUTES + 1);
    if (dto.decision === EarlyStartStatus.APPROVED && new Date() >= windowClosed) {
      throw new BadRequestException('This early check-in time has already passed, so it can no longer be approved');
    }
    const decided = await this.prisma.earlyStartRequest.updateMany({
      where: { id, status: EarlyStartStatus.PENDING },
      data: { status: dto.decision, decidedById: actor.id, decidedAt: new Date(), decisionNote: dto.note?.trim() || null },
    });
    if (decided.count === 0) throw new ConflictException('This request was just decided or cancelled. Refresh and try again.');
    const updated = response(await this.prisma.earlyStartRequest.findUniqueOrThrow({ where: { id }, include: earlyStartInclude }));
    await this.audit.log({
      action: dto.decision === EarlyStartStatus.APPROVED ? 'APPROVE_EARLY_START' : 'REJECT_EARLY_START',
      module: 'early-starts', entity: 'EarlyStartRequest', entityId: id, userId: actor.id,
    });
    if (updated.staffUserId) {
      const when = dayLabel(record.date);
      const note = updated.decisionNote ? ` Note: ${updated.decisionNote}` : '';
      await this.notifications.notify({
        userId: updated.staffUserId,
        title: dto.decision === EarlyStartStatus.APPROVED ? 'Early check-in approved' : 'Early check-in rejected',
        message: dto.decision === EarlyStartStatus.APPROVED
          ? `On ${when} check in between ${updated.checkInFrom} and ${updated.checkInUntil}. Your 8h 30m day ends at ${updated.dayEnds}; apply for overtime between ${updated.overtimeApplyFrom} and ${updated.overtimeApplyUntil} if you need it.${note}`
          : `Your request to start at ${updated.checkInFrom} on ${when} was rejected. Your day starts at 9:00 AM as usual.${note}`,
        type: NotificationType.EARLY_START_DECISION,
        referenceType: 'earlyStart',
        referenceId: id,
      });
    }
    return updated;
  }

  /** Staff withdraw their own request, until they have checked in that day. */
  async cancel(id: string, actor: AuthUser): Promise<unknown> {
    const staff = await this.staffOf(actor);
    const record = await this.prisma.earlyStartRequest.findUnique({ where: { id } });
    const owned = record && ('employeeId' in staff ? record.employeeId === staff.employeeId : record.managerId === staff.managerId);
    if (!record || !owned) throw new NotFoundException('Early check-in request not found');
    if (record.status !== EarlyStartStatus.PENDING && record.status !== EarlyStartStatus.APPROVED) {
      throw new BadRequestException(`This request is already ${record.status.toLowerCase()}`);
    }
    const checkedIn = await this.prisma.attendance.findFirst({
      where: { ...staff, date: record.date, checkInTime: { not: null } },
      select: { id: true },
    });
    if (checkedIn) throw new BadRequestException('You have already checked in that day, so it can no longer be cancelled');
    await this.prisma.earlyStartRequest.updateMany({
      where: { id, status: record.status },
      data: { status: EarlyStartStatus.CANCELLED },
    });
    await this.audit.log({
      action: 'CANCEL_EARLY_START', module: 'early-starts', entity: 'EarlyStartRequest', entityId: id, userId: actor.id,
    });
    return response(await this.prisma.earlyStartRequest.findUniqueOrThrow({ where: { id }, include: earlyStartInclude }));
  }

  /** At an approved early start, remind anyone not yet checked in that check-in is open. */
  @Cron('* 0-8 * * *', { name: 'early-start-check-in-open', timeZone: 'Asia/Kolkata' })
  async remindAtEarlyStart(now: Date = new Date()): Promise<void> {
    try {
      const startTime = minutesToTime(minutesOfDayInTz(now));
      const day = new Date(`${todayDateString(now)}T00:00:00.000Z`);
      const due = await this.prisma.earlyStartRequest.findMany({
        where: { date: day, startTime, status: EarlyStartStatus.APPROVED },
        include: earlyStartInclude,
      });
      for (const record of due) {
        const staff: Staff = record.employeeId ? { employeeId: record.employeeId } : { managerId: record.managerId! };
        const checkedIn = await this.prisma.attendance.findFirst({
          where: { ...staff, date: day, checkInTime: { not: null } },
          select: { id: true },
        });
        const result = response(record);
        if (checkedIn || !result.staffUserId) continue;
        await this.notifications.notify({
          userId: result.staffUserId,
          title: 'Early check-in is open',
          message: `Check in by ${result.checkInUntil}. Your day ends at ${result.dayEnds}.`,
          type: NotificationType.ATTENDANCE_REMINDER,
          referenceType: 'attendance',
        });
      }
    } catch (error) {
      this.logger.error(`Early check-in reminder failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
