import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AttendanceStatus, LeaveStatus, NotificationType, Prisma, Role } from '@prisma/client';
import { AuditService } from '../../common/audit/audit.module';
import { AuthUser } from '../../common/types/auth.types';
import {
  normalizePagination,
  paginated,
  PaginatedResult,
  safeOrderBy,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import { AttendanceService } from '../attendance/attendance.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateLeaveDto, LeaveDecisionDto, ListLeaveDto } from './dto/leave.dto';

const leaveInclude = {
  employee: {
    select: {
      id: true,
      employeeNo: true,
      user: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  approvedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.LeaveInclude;

@Injectable()
export class LeaveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly attendance: AttendanceService,
    private readonly notifications: NotificationsService,
  ) {}

  private async resolveEmployeeId(actor: AuthUser, override?: string): Promise<string> {
    if (actor.role === Role.EMPLOYEE) {
      return this.attendance.resolveEmployeeId(actor);
    }
    if (override) return override;
    throw new BadRequestException('employeeId is required');
  }

  async apply(dto: CreateLeaveDto, actor: AuthUser): Promise<unknown> {
    const employeeId = await this.resolveEmployeeId(actor, dto.employeeId);
    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, ...(actor.role === Role.SUPER_ADMIN ? {} : { companyId: actor.companyId ?? '__none__' }) },
      select: { id: true, companyId: true },
    });
    if (!employee) throw new ForbiddenException('Employee is outside your company');
    const start = new Date(dto.startDate);
    const end = new Date(dto.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      throw new BadRequestException('Invalid leave dates');
    }
    if (end < start) {
      throw new BadRequestException('endDate cannot be before startDate');
    }
    const overlap = await this.prisma.leave.findFirst({
      where: {
        employeeId,
        status: { not: LeaveStatus.REJECTED },
        startDate: { lte: end },
        endDate: { gte: start },
      },
    });
    if (overlap) {
      throw new BadRequestException('A leave request already covers this period');
    }
    const created = await this.prisma.leave.create({
      data: {
        employeeId,
        leaveType: dto.leaveType,
        startDate: start,
        endDate: end,
        reason: dto.reason,
        status: LeaveStatus.PENDING,
      },
      include: leaveInclude,
    });
    await this.audit.log({
      action: 'APPLY_LEAVE', module: 'leave',
      entity: 'Leave', entityId: created.id, userId: actor.id,
    });
    const managers = await this.prisma.user.findMany({
      where: { role: { in: [Role.MANAGER, Role.ADMIN, Role.SUPER_ADMIN] }, isActive: true, companyId: employee.companyId },
      select: { id: true },
    });
    await this.notifications.notifyMany(
      managers.map((m) => ({
        userId: m.id,
        title: 'New leave request',
        message: `A leave request (${dto.leaveType}) needs approval`,
        type: NotificationType.LEAVE_DECISION,
        referenceType: 'leave',
        referenceId: created.id,
      })),
    );
    return created;
  }

  async list(query: ListLeaveDto, actor: AuthUser): Promise<PaginatedResult<unknown>> {
    const { skip, take, page, limit, sortBy, sortOrder, search } = normalizePagination(query);
    const and: Prisma.LeaveWhereInput[] = [];
    if (actor.role !== Role.SUPER_ADMIN) and.push({ employee: { companyId: actor.companyId ?? '__none__' } });
    if (actor.role === Role.EMPLOYEE) {
      and.push({ employeeId: await this.attendance.resolveEmployeeId(actor) });
    } else if (query.employeeId) {
      and.push({ employeeId: query.employeeId });
    }
    if (query.status) and.push({ status: query.status });
    if (query.leaveType) and.push({ leaveType: query.leaveType });
    const where: Prisma.LeaveWhereInput = {
      ...(and.length ? { AND: and } : {}),
      ...(search ? { reason: { contains: search, mode: 'insensitive' } } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.leave.findMany({
        where, skip, take,
        orderBy: safeOrderBy(sortBy, sortOrder, ['startDate', 'createdAt', 'status']),
        include: leaveInclude,
      }),
      this.prisma.leave.count({ where }),
    ]);
    return paginated(items, page, limit, total);
  }

  async getById(id: string, actor: AuthUser): Promise<unknown> {
    const record = await this.prisma.leave.findUnique({ where: { id }, include: leaveInclude });
    if (!record) throw new NotFoundException('Leave request not found');
    if (actor.role === Role.EMPLOYEE) {
      const employeeId = await this.attendance.resolveEmployeeId(actor);
      if (record.employeeId !== employeeId) {
        throw new ForbiddenException('You cannot access another employee record');
      }
    }
    if (actor.role !== Role.SUPER_ADMIN && (await this.prisma.employee.findUnique({ where: { id: record.employeeId }, select: { companyId: true } }))?.companyId !== actor.companyId) {
      throw new ForbiddenException('Leave request is outside your company');
    }
    return record;
  }

  async decide(id: string, dto: LeaveDecisionDto, actor: AuthUser): Promise<unknown> {
    const record = await this.prisma.leave.findUnique({
      where: { id },
      include: { employee: { include: { user: { select: { id: true } } } } },
    });
    if (!record) throw new NotFoundException('Leave request not found');
    const employeeCompany = await this.prisma.employee.findUnique({ where: { id: record.employeeId }, select: { companyId: true } });
    if (actor.role !== Role.SUPER_ADMIN && employeeCompany?.companyId !== actor.companyId) throw new ForbiddenException('Leave request is outside your company');
    if (record.status !== LeaveStatus.PENDING) {
      throw new BadRequestException(`Leave is already ${record.status}`);
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.leave.update({
        where: { id },
        data: { status: dto.decision, approvedById: actor.id, approvedAt: new Date(), reviewNote: dto.note },
        include: leaveInclude,
      });
      if (dto.decision === LeaveStatus.APPROVED) {
        // Leave dates are calendar days (stored at UTC midnight), the same key
        // check-in uses. A day the staff member already checked in on keeps
        // its attendance.
        for (let time = record.startDate.getTime(); time <= record.endDate.getTime(); time += 86_400_000) {
          const date = new Date(time);
          const existing = await tx.attendance.findUnique({
            where: { employeeId_date: { employeeId: record.employeeId, date } },
            select: { id: true, checkInTime: true },
          });
          if (existing?.checkInTime) continue;
          if (existing) {
            await tx.attendance.update({ where: { id: existing.id }, data: { status: AttendanceStatus.LEAVE } });
          } else {
            await tx.attendance.create({
              data: { employeeId: record.employeeId, date, status: AttendanceStatus.LEAVE },
            });
          }
        }
      }
      return saved;
    });
    await this.audit.log({
      action: dto.decision === LeaveStatus.APPROVED ? 'APPROVE_LEAVE' : 'REJECT_LEAVE',
      module: 'leave', entity: 'Leave', entityId: id, userId: actor.id,
    });
    await this.notifications.notify({
      userId: record.employee.user.id,
      title: `Leave ${dto.decision.toLowerCase()}`,
      message: `Your leave request was ${dto.decision.toLowerCase()}`,
      type: NotificationType.LEAVE_DECISION,
      referenceType: 'leave', referenceId: id,
    });
    return updated;
  }

}
