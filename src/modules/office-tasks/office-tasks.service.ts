import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { NotificationType, OfficeTaskStatus, Role } from '@prisma/client';
import { AuthUser } from '../../common/types/auth.types';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateOfficeTaskDto } from './dto/office-tasks.dto';

/** A completion this soon after the start is a double tap, not finished work. */
const DOUBLE_TAP_MS = 3000;

const officeTaskInclude = {
  assignee: { select: { id: true, firstName: true, lastName: true, email: true, role: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
};

@Injectable()
export class OfficeTasksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(actor: AuthUser) {
    if (actor.role !== Role.SUPER_ADMIN && !actor.companyId) {
      throw new ForbiddenException('Company context is required');
    }
    const where = actor.role === Role.SUPER_ADMIN
      ? {}
      : actor.role === Role.EMPLOYEE
        ? { companyId: actor.companyId!, assigneeId: actor.id }
        : { companyId: actor.companyId! };
    return this.prisma.officeTask.findMany({
      where,
      include: officeTaskInclude,
      orderBy: [{ status: 'asc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async assignees(actor: AuthUser) {
    const companyId = actor.role === Role.SUPER_ADMIN ? undefined : actor.companyId;
    if (!companyId && actor.role !== Role.SUPER_ADMIN) throw new ForbiddenException('Company context is required');
    return this.prisma.user.findMany({
      where: {
        ...(companyId ? { companyId } : {}),
        role: { in: [Role.EMPLOYEE, Role.MANAGER] },
        isActive: true,
      },
      select: { id: true, firstName: true, lastName: true, email: true, role: true, companyId: true },
      orderBy: [{ role: 'asc' }, { firstName: 'asc' }, { lastName: 'asc' }],
    });
  }

  async create(dto: CreateOfficeTaskDto, actor: AuthUser) {
    const assignee = await this.prisma.user.findFirst({
      where: {
        id: dto.assigneeId,
        ...(actor.role === Role.SUPER_ADMIN ? (dto.companyId ? { companyId: dto.companyId } : {}) : { companyId: actor.companyId ?? '__none__' }),
        role: { in: [Role.EMPLOYEE, Role.MANAGER] },
        isActive: true,
      },
      select: { id: true, companyId: true },
    });
    if (!assignee) throw new BadRequestException('Choose an active staff member or manager in your company');
    const companyId = actor.role === Role.SUPER_ADMIN ? assignee.companyId : actor.companyId;
    if (!companyId) throw new BadRequestException('Company is required to assign an office task');
    const task = await this.prisma.officeTask.create({
      data: {
        companyId,
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        assigneeId: assignee.id,
        createdById: actor.id,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      },
      include: officeTaskInclude,
    });
    const due = task.dueDate
      ? ` Due ${task.dueDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'Asia/Kolkata' })}.`
      : '';
    if (task.assigneeId !== actor.id) {
      await this.notifications.notify({
        userId: task.assigneeId,
        title: 'New office work assigned',
        message: `${task.createdBy.firstName} assigned you "${task.title}".${due}`,
        type: NotificationType.OFFICE_TASK_ASSIGNED,
        referenceType: 'officeTask',
        referenceId: task.id,
      });
    }
    return task;
  }

  async updateStatus(id: string, status: OfficeTaskStatus, actor: AuthUser) {
    const task = await this.prisma.officeTask.findUnique({ where: { id } });
    if (!task) throw new NotFoundException('Office task not found');
    if (actor.role !== Role.SUPER_ADMIN && task.companyId !== actor.companyId) {
      throw new ForbiddenException('Office task is outside your company');
    }
    if (actor.role === Role.EMPLOYEE && task.assigneeId !== actor.id) {
      throw new ForbiddenException('You can only update office tasks assigned to you');
    }
    const next: Record<OfficeTaskStatus, OfficeTaskStatus | null> = {
      [OfficeTaskStatus.STARTED]: OfficeTaskStatus.IN_PROGRESS,
      [OfficeTaskStatus.IN_PROGRESS]: OfficeTaskStatus.COMPLETED,
      [OfficeTaskStatus.COMPLETED]: null,
    };
    if (next[task.status] !== status) {
      throw new BadRequestException(`Office tasks must move from ${task.status} to ${next[task.status] ?? 'no further status'}`);
    }
    if (status === OfficeTaskStatus.COMPLETED && Date.now() - task.startedAt.getTime() < DOUBLE_TAP_MS) {
      throw new ConflictException('This task was only just started. Mark it complete once the work is finished.');
    }
    // Matching on the status just read keeps a double tap, or two people
    // updating at once, from applying and notifying twice.
    const { count } = await this.prisma.officeTask.updateMany({
      where: { id, status: task.status },
      data: {
        status,
        ...(status === OfficeTaskStatus.COMPLETED ? { completedAt: new Date() } : { startedAt: new Date() }),
      },
    });
    if (count === 0) {
      throw new ConflictException('This office task was just updated by someone else. Refresh and try again.');
    }
    const updated = await this.prisma.officeTask.findUniqueOrThrow({ where: { id }, include: officeTaskInclude });
    // Tell everyone on the task except the person who made the change: the
    // assigner always hears of progress, the assignee when others update it.
    const recipients = [...new Set([updated.createdById, updated.assigneeId])].filter((userId) => userId !== actor.id);
    for (const recipient of recipients) {
      const who = `${updated.assignee.firstName} ${updated.assignee.lastName}`.trim();
      const label = status === OfficeTaskStatus.COMPLETED ? 'completed' : 'in progress';
      await this.notifications.notify({
        userId: recipient,
        title: status === OfficeTaskStatus.COMPLETED ? 'Office work completed' : 'Office work in progress',
        message: actor.id === updated.assigneeId
          ? `${who} marked "${updated.title}" as ${label}.`
          : `"${updated.title}" was marked as ${label}.`,
        type: NotificationType.OFFICE_TASK_UPDATED,
        referenceType: 'officeTask',
        referenceId: updated.id,
      });
    }
    return updated;
  }
}
