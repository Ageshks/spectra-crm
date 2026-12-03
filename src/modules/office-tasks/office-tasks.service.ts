import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { OfficeTaskStatus, Role } from '@prisma/client';
import { AuthUser } from '../../common/types/auth.types';
import { PrismaService } from '../../database/prisma.service';
import { CreateOfficeTaskDto } from './dto/office-tasks.dto';

const officeTaskInclude = {
  assignee: { select: { id: true, firstName: true, lastName: true, email: true, role: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
};

@Injectable()
export class OfficeTasksService {
  constructor(private readonly prisma: PrismaService) {}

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
    return this.prisma.officeTask.create({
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
    return this.prisma.officeTask.update({
      where: { id },
      data: {
        status,
        ...(status === OfficeTaskStatus.COMPLETED ? { completedAt: new Date() } : {}),
      },
      include: officeTaskInclude,
    });
  }
}
