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
  LATEST_SPECIAL_CHECK_IN_MINUTES,
  shiftFor,
} from '../attendance/attendance-policy';
import { AttendanceService } from '../attendance/attendance.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WorkingCalendarService } from '../working-calendar/working-calendar.service';
import { CreateEarlyStartDto, EarlyStartDecisionDto, ListEarlyStartsDto } from './dto/early-starts.dto';

/** How far ahead staff can ask for a special check-in. */
export const EARLY_START_MAX_DAYS_AHEAD = 60;
/** Longest range of dates one request can cover. */
export const EARLY_START_MAX_DAYS = 31;

const person = { select: { id: true, firstName: true, lastName: true } };
const earlyStartInclude = {
  employee: { select: { id: true, employeeNo: true, user: person } },
  manager: { select: { id: true, user: person } },
  decidedBy: person,
} satisfies Prisma.EarlyStartRequestInclude;

type EarlyStartRecord = Prisma.EarlyStartRequestGetPayload<{ include: typeof earlyStartInclude }>;
type Staff = { employeeId: string } | { managerId: string };

const DAY_MS = 86_400_000;
const dateOnly = (value: string): Date => new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
const ymd = (date: Date): string => date.toISOString().slice(0, 10);
const dayLabel = (date: Date): string =>
  date.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
/** "Mon, 22 Dec" or "Mon, 22 Dec – Fri, 26 Dec". */
const rangeLabel = (from: Date, to: Date): string =>
  ymd(from) === ymd(to) ? dayLabel(from) : `${dayLabel(from)} – ${dayLabel(to)}`;
const daysBetween = (from: Date, to: Date): Date[] => {
  const days: Date[] = [];
  for (let time = from.getTime(); time <= to.getTime(); time += DAY_MS) days.push(new Date(time));
  return days;
};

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

/** A special check-in day: any time until 3:00 PM, the day runs from the check-in. */
const anyTimeTimes = {
  checkInFrom: null,
  checkInUntil: formatClock(LATEST_SPECIAL_CHECK_IN_MINUTES),
  dayEnds: null,
  overtimeApplyFrom: null,
  overtimeApplyUntil: null,
};

const response = (record: EarlyStartRecord) => {
  const user = record.employee?.user ?? record.manager?.user;
  return {
    ...record,
    date: ymd(record.date),
    endDate: ymd(record.endDate),
    dayCount: Math.round((record.endDate.getTime() - record.date.getTime()) / DAY_MS) + 1,
    /** No start time: check in at any time on each day. */
    anyTime: !record.startTime,
    staffName: user ? `${user.firstName} ${user.lastName}`.trim() : null,
    staffUserId: user?.id ?? null,
    employeeNo: record.employee?.employeeNo ?? null,
    ...(record.startTime ? earlyStartTimes(record.startTime) : anyTimeTimes),
  };
};

/**
 * Special check-in requests. A staff member who has to travel asks for a
 * range of dates (From–End); an admin approves or rejects it.
 *
 * * Without a start time (the app's request): on each approved working day
 *   they may check in at any time until 3:00 PM, and their 8 h 30 min day,
 *   check-out window and overtime window run from that check-in.
 * * With a start time before 9:00 (single-day early start, older apps):
 *   check-in opens at that time for 30 minutes and the day moves with it.
 *
 * See attendance-policy (shiftFor, shiftStartForCheckIn).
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
    throw new ForbiddenException('Only staff and managers can ask for a special check-in');
  }

  async create(dto: CreateEarlyStartDto, actor: AuthUser): Promise<unknown> {
    const staff = await this.staffOf(actor);
    if (!actor.companyId) throw new ForbiddenException('Company context is required');
    const from = dateOnly(dto.date);
    const to = dateOnly(dto.endDate ?? dto.date);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new BadRequestException('Invalid date');
    const now = new Date();
    const today = todayDateString(now);
    const startTime = dto.startTime ?? null;
    const start = startTime ? timeToMinutes(startTime) : null;
    if (start !== null && !isEarlyStartTime(start)) {
      throw new BadRequestException('Choose a start time before 9:00 AM, the usual check-in');
    }
    if (ymd(from) < today) throw new BadRequestException('Choose today or a later From date');
    if (to < from) throw new BadRequestException('The End date must be on or after the From date');
    if (daysBetween(from, to).length > EARLY_START_MAX_DAYS) {
      throw new BadRequestException(`One request can cover up to ${EARLY_START_MAX_DAYS} days`);
    }
    if (ymd(to) > todayDateString(addDays(now, EARLY_START_MAX_DAYS_AHEAD))) {
      throw new BadRequestException(`You can ask up to ${EARLY_START_MAX_DAYS_AHEAD} days ahead`);
    }
    if (ymd(from) === today) {
      const latest = start ?? LATEST_SPECIAL_CHECK_IN_MINUTES;
      if (minutesOfDayInTz(now) >= latest) {
        throw new BadRequestException(`It is already past ${formatClock(latest)} today. Start from tomorrow.`);
      }
      const checkedIn = await this.prisma.attendance.findFirst({
        where: { ...staff, date: from, checkInTime: { not: null } },
        select: { id: true },
      });
      if (checkedIn) throw new BadRequestException('You have already checked in today. Start from tomorrow.');
    }
    // At least one day must be a working day that is not approved leave.
    const leaves = 'employeeId' in staff
      ? await this.prisma.leave.findMany({
          where: { employeeId: staff.employeeId, status: LeaveStatus.APPROVED, startDate: { lte: to }, endDate: { gte: from } },
          select: { startDate: true, endDate: true },
        })
      : [];
    let usable = 0;
    for (const day of daysBetween(from, to)) {
      if (leaves.some((leave) => leave.startDate <= day && leave.endDate >= day)) continue;
      if (await this.workingCalendar.isWorkingDate(ymd(day), actor.companyId)) usable += 1;
    }
    if (usable === 0) {
      throw new BadRequestException(
        ymd(from) === ymd(to)
          ? 'That date is a non-working day or approved leave'
          : 'Every one of those days is a non-working day or approved leave',
      );
    }
    const overlapping = await this.prisma.earlyStartRequest.findFirst({
      where: {
        ...staff,
        status: { in: [EarlyStartStatus.PENDING, EarlyStartStatus.APPROVED] },
        date: { lte: to },
        endDate: { gte: from },
      },
      select: { status: true, date: true, endDate: true },
    });
    if (overlapping) {
      throw new ConflictException(
        `You already have ${overlapping.status === EarlyStartStatus.APPROVED ? 'an approved' : 'a pending'} special check-in for ${rangeLabel(overlapping.date, overlapping.endDate)}. Cancel it first, or choose other dates.`,
      );
    }

    const created = await this.prisma.earlyStartRequest.create({
      data: { ...staff, companyId: actor.companyId, date: from, endDate: to, startTime, reason: dto.reason?.trim() || null },
      include: earlyStartInclude,
    });
    await this.audit.log({
      action: 'REQUEST_EARLY_START', module: 'early-starts', entity: 'EarlyStartRequest',
      entityId: created.id, userId: actor.id,
      newValues: { date: ymd(from), endDate: ymd(to), startTime } as Prisma.InputJsonValue,
    });
    const result = response(created);
    const when = rangeLabel(from, to);
    const what = result.anyTime
      ? `a special check-in on ${when} (check in any time, the day runs 8h 30m from check-in)`
      : `to start at ${result.checkInFrom} on ${when}. Their day would end at ${result.dayEnds}`;
    await this.notifications.notifyCompanyRoles(actor.companyId, [Role.ADMIN], {
      title: 'Special check-in request',
      message: `${result.staffName ?? 'A staff member'} asks for ${what}${created.reason ? `. Reason: ${created.reason}` : ''}.`,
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
    if (query.dateFrom) and.push({ endDate: { gte: dateOnly(query.dateFrom) } });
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

  /** The moment after which the request can no longer be used, so not approved. */
  private usableUntil(record: { endDate: Date; startTime: string | null }): Date {
    const lastMinute = record.startTime
      ? timeToMinutes(record.startTime) + EARLY_CHECK_IN_WINDOW_MINUTES
      : LATEST_SPECIAL_CHECK_IN_MINUTES;
    return atLocalMinutes(new Date(record.endDate.getTime() + 12 * 3_600_000), lastMinute + 1);
  }

  /** Admins decide until the last check-in the request allows has passed. */
  async decide(id: string, dto: EarlyStartDecisionDto, actor: AuthUser): Promise<unknown> {
    const record = await this.prisma.earlyStartRequest.findUnique({ where: { id }, include: earlyStartInclude });
    if (!record) throw new NotFoundException('Special check-in request not found');
    if (actor.role !== Role.SUPER_ADMIN && record.companyId !== actor.companyId) {
      throw new ForbiddenException('Request is outside your company');
    }
    if (record.status !== EarlyStartStatus.PENDING) {
      throw new BadRequestException(`This request is already ${record.status.toLowerCase()}`);
    }
    if (dto.decision === EarlyStartStatus.APPROVED && new Date() >= this.usableUntil(record)) {
      throw new BadRequestException('The dates of this request have already passed, so it can no longer be approved');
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
      const when = rangeLabel(record.date, record.endDate);
      const note = updated.decisionNote ? ` Note: ${updated.decisionNote}` : '';
      const approved = dto.decision === EarlyStartStatus.APPROVED;
      let message: string;
      if (!approved) {
        message = `Your special check-in for ${when} was rejected. Your day starts at 9:00 AM as usual.${note}`;
      } else if (updated.anyTime) {
        message = `On ${when} you can check in at any time until ${updated.checkInUntil}. Your 8h 30m day runs from your check-in; apply for overtime when it is done if you need it.${note}`;
      } else {
        message = `On ${when} check in between ${updated.checkInFrom} and ${updated.checkInUntil}. Your 8h 30m day ends at ${updated.dayEnds}; apply for overtime between ${updated.overtimeApplyFrom} and ${updated.overtimeApplyUntil} if you need it.${note}`;
      }
      await this.notifications.notify({
        userId: updated.staffUserId,
        title: approved ? 'Special check-in approved' : 'Special check-in rejected',
        message,
        type: NotificationType.EARLY_START_DECISION,
        referenceType: 'earlyStart',
        referenceId: id,
      });
    }
    return updated;
  }

  /**
   * Staff withdraw their own request while it can still be used. Days already
   * worked keep their times.
   */
  async cancel(id: string, actor: AuthUser): Promise<unknown> {
    const staff = await this.staffOf(actor);
    const record = await this.prisma.earlyStartRequest.findUnique({ where: { id } });
    const owned = record && ('employeeId' in staff ? record.employeeId === staff.employeeId : record.managerId === staff.managerId);
    if (!record || !owned) throw new NotFoundException('Special check-in request not found');
    if (record.status !== EarlyStartStatus.PENDING && record.status !== EarlyStartStatus.APPROVED) {
      throw new BadRequestException(`This request is already ${record.status.toLowerCase()}`);
    }
    const today = todayDateString();
    if (ymd(record.endDate) < today) throw new BadRequestException('The dates of this request are already over');
    if (ymd(record.endDate) === today) {
      const checkedIn = await this.prisma.attendance.findFirst({
        where: { ...staff, date: record.endDate, checkInTime: { not: null } },
        select: { id: true },
      });
      if (checkedIn) throw new BadRequestException('You have already checked in on the last day, so it can no longer be cancelled');
    }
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
      const day = dateOnly(todayDateString(now));
      const due = await this.prisma.earlyStartRequest.findMany({
        where: { date: { lte: day }, endDate: { gte: day }, startTime, status: EarlyStartStatus.APPROVED },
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
