import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { NotificationType, Prisma, Role, WorkAssignmentStatus, WorkOrderStatus, WorkTransferStatus } from '@prisma/client';
import { AuditService } from '../../common/audit/audit.module';
import { NotificationsService } from '../notifications/notifications.service';
import {
  normalizePagination,
  paginated,
  PaginatedResult,
  safeOrderBy,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import { AuthUser } from '../../common/types/auth.types';
import {
  CreateTransferDto,
  ListTransfersDto,
  ManagerReassignDto,
  TransferDecisionDto,
} from './dto/work-assignments.dto';

const transferInclude = {
  fromEmployee: {
    select: { id: true, employeeNo: true, user: { select: { id: true, firstName: true, lastName: true } } },
  },
  toEmployee: {
    select: { id: true, employeeNo: true, user: { select: { id: true, firstName: true, lastName: true } } },
  },
  requestedBy: { select: { id: true, firstName: true, lastName: true } },
  approvedBy: { select: { id: true, firstName: true, lastName: true } },
  workOrder: { select: { id: true, workOrderNumber: true, status: true, managerId: true, companyId: true } },
} satisfies Prisma.WorkTransferInclude;

@Injectable()
export class WorkTransfersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  private async assertEmployeeAvailable(employeeId: string): Promise<void> {
    const activeAssignmentCount = await this.prisma.workAssignment.count({
      where: {
        employeeId,
        status: {
          in: [
            WorkAssignmentStatus.ASSIGNED,
            WorkAssignmentStatus.ACCEPTED,
            WorkAssignmentStatus.IN_PROGRESS,
          ],
        },
        workOrder: {
          status: {
            in: [
              WorkOrderStatus.ASSIGNED,
              WorkOrderStatus.ACCEPTED,
              WorkOrderStatus.IN_PROGRESS,
              WorkOrderStatus.ON_HOLD,
              WorkOrderStatus.CORRECTION_REQUIRED,
            ],
          },
        },
      },
    });
    if (activeAssignmentCount > 0) {
      throw new BadRequestException('Target employee is not available');
    }
  }

  async listReassignmentTargets(workOrderId: string, actor: AuthUser): Promise<unknown[]> {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id: workOrderId },
      select: { id: true, companyId: true, status: true },
    });
    if (!workOrder) throw new NotFoundException('Work order not found');
    if (actor.role !== Role.SUPER_ADMIN && workOrder.companyId !== actor.companyId) {
      throw new ForbiddenException('Work order is outside your company');
    }
    if (
      workOrder.status === WorkOrderStatus.COMPLETED ||
      workOrder.status === WorkOrderStatus.APPROVED ||
      workOrder.status === WorkOrderStatus.CANCELLED
    ) {
      throw new BadRequestException(`Cannot transfer a ${workOrder.status} work order`);
    }

    const employees = await this.prisma.employee.findMany({
      where: {
        companyId: workOrder.companyId,
        user: { isActive: true },
        designationRecord: {
          is: { isActive: true, canUseFieldApp: true },
        },
      },
      select: {
        id: true,
        employeeNo: true,
        designation: true,
        designationRecord: { select: { name: true } },
        user: { select: { firstName: true, lastName: true } },
      },
      orderBy: [{ user: { firstName: 'asc' } }, { user: { lastName: 'asc' } }],
    });
    if (employees.length === 0) return [];

    const activeAssignments = await this.prisma.workAssignment.groupBy({
      by: ['employeeId'],
      where: {
        employeeId: { in: employees.map((employee) => employee.id) },
        status: {
          in: [
            WorkAssignmentStatus.ASSIGNED,
            WorkAssignmentStatus.ACCEPTED,
            WorkAssignmentStatus.IN_PROGRESS,
          ],
        },
        workOrder: {
          status: {
            in: [
              WorkOrderStatus.ASSIGNED,
              WorkOrderStatus.ACCEPTED,
              WorkOrderStatus.IN_PROGRESS,
              WorkOrderStatus.ON_HOLD,
              WorkOrderStatus.CORRECTION_REQUIRED,
            ],
          },
        },
      },
      _count: { _all: true },
    });
    const busyEmployeeIds = new Set(activeAssignments.map((row) => row.employeeId));

    return employees
      .filter((employee) => !busyEmployeeIds.has(employee.id))
      .map((employee) => ({
        id: employee.id,
        employeeId: employee.id,
        employeeNo: employee.employeeNo,
        firstName: employee.user.firstName,
        lastName: employee.user.lastName,
        fullName: `${employee.user.firstName} ${employee.user.lastName}`.trim(),
        designation: employee.designationRecord?.name ?? employee.designation,
        isActive: true,
        isAvailable: true,
        isEligible: true,
      }));
  }

  /**
   * An employee requests a transfer of an assigned job. Employees can never
   * reject work directly — they can only ask a manager to move it.
   */
  async request(dto: CreateTransferDto, actor: AuthUser): Promise<unknown> {
    if (actor.role !== Role.EMPLOYEE || !actor.employeeId) {
      throw new ForbiddenException('Only employees can request a work transfer');
    }

    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id: dto.workOrderId },
      include: { manager: true },
    });
    if (!workOrder) throw new NotFoundException('Work order not found');
    if (actor.companyId !== workOrder.companyId) throw new ForbiddenException('Work order is outside your company');

    const assignment = await this.prisma.workAssignment.findFirst({
      where: {
        workOrderId: workOrder.id,
        employeeId: actor.employeeId,
        status: { in: [WorkAssignmentStatus.ASSIGNED, WorkAssignmentStatus.ACCEPTED, WorkAssignmentStatus.IN_PROGRESS] },
      },
    });
    if (!assignment) {
      throw new NotFoundException('Active work assignment not found for this employee and work order');
    }

    if (dto.toEmployeeId === actor.employeeId) {
      throw new BadRequestException('You cannot transfer work to yourself');
    }
    if (dto.toEmployeeId) {
      const target = await this.prisma.employee.findUnique({
        where: { id: dto.toEmployeeId },
        include: {
          user: { select: { id: true, isActive: true } },
          designationRecord: { select: { id: true, name: true, isActive: true, canUseFieldApp: true } },
        },
      });
      if (
        !target ||
        target.companyId !== workOrder.companyId ||
        !target.user.isActive ||
        !target.designationRecord?.isActive ||
        !target.designationRecord.canUseFieldApp
      ) {
        throw new BadRequestException('Target employee is not an active eligible field technician or temp staff member');
      }
      await this.assertEmployeeAvailable(target.id);
    }

    const pending = await this.prisma.workTransfer.findFirst({
      where: { workOrderId: workOrder.id, fromEmployeeId: actor.employeeId, status: WorkTransferStatus.PENDING },
    });
    if (pending) {
      throw new BadRequestException('You already have a pending transfer request for this work order');
    }

    const transfer = await this.prisma.workTransfer.create({
      data: {
        workOrderId: workOrder.id,
        fromEmployeeId: actor.employeeId,
        toEmployeeId: dto.toEmployeeId ?? null,
        requestedById: actor.id,
        reason: dto.reason?.trim() || 'Technician unavailable',
        note: dto.note,
        status: WorkTransferStatus.PENDING,
      },
      include: transferInclude,
    });

    await this.audit.log({
      action: 'REQUEST_TRANSFER',
      module: 'work-assignments',
      entity: 'WorkTransfer',
      entityId: transfer.id,
      userId: actor.id,
      newValues: {
        workOrderId: workOrder.id,
        fromEmployeeId: actor.employeeId,
        toEmployeeId: dto.toEmployeeId ?? null,
        reason: dto.reason?.trim() || 'Technician unavailable',
      },
    });

    const managerIds = await this.prisma.user.findMany({
      where: {
        isActive: true,
        role: { in: [Role.MANAGER, Role.ADMIN, Role.SUPER_ADMIN] },
        ...(workOrder.manager?.userId ? { id: workOrder.manager.userId } : {}),
      },
      select: { id: true },
    });
    await this.notifications.notifyMany(
      managerIds.map((m) => ({
        userId: m.id,
        title: 'Transfer request',
        message: `Reassignment requested for ${workOrder.workOrderNumber}: ${dto.reason?.trim() || 'Technician unavailable'}`,
        type: NotificationType.WORK_TRANSFER_REQUESTED,
        referenceType: 'workTransfer',
        referenceId: transfer.id,
      })),
    );

    return transfer;
  }

  async reassign(dto: ManagerReassignDto, actor: AuthUser): Promise<unknown> {
    if (dto.fromEmployeeId === dto.toEmployeeId) {
      throw new BadRequestException('The target employee must be different from the current employee');
    }
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id: dto.workOrderId },
      select: { id: true, workOrderNumber: true, status: true, managerId: true, companyId: true },
    });
    if (!workOrder) throw new NotFoundException('Work order not found');
    if (actor.role !== Role.SUPER_ADMIN && actor.companyId !== workOrder.companyId) throw new ForbiddenException('Work order is outside your company');
    if (
      workOrder.status === WorkOrderStatus.COMPLETED ||
      workOrder.status === WorkOrderStatus.APPROVED ||
      workOrder.status === WorkOrderStatus.CANCELLED
    ) {
      throw new BadRequestException(`Cannot transfer a ${workOrder.status} work order`);
    }
    const assignment = await this.prisma.workAssignment.findFirst({
      where: {
        workOrderId: workOrder.id,
        employeeId: dto.fromEmployeeId,
        status: { in: [WorkAssignmentStatus.ASSIGNED, WorkAssignmentStatus.ACCEPTED, WorkAssignmentStatus.IN_PROGRESS] },
      },
    });
    if (!assignment) throw new BadRequestException('Current employee is not actively assigned to this work order');

    const target = await this.prisma.employee.findUnique({
      where: { id: dto.toEmployeeId },
      include: {
        user: { select: { id: true, isActive: true } },
        designationRecord: { select: { id: true, name: true, isActive: true, canUseFieldApp: true } },
      },
    });
    if (
      !target ||
      target.companyId !== workOrder.companyId ||
      !target.user.isActive ||
      !target.designationRecord?.isActive ||
      !target.designationRecord.canUseFieldApp
    ) {
      throw new BadRequestException('Target employee is not an active eligible field technician or temp staff member');
    }
    await this.assertEmployeeAvailable(target.id);
    const targetAssignment = await this.prisma.workAssignment.findUnique({
      where: { workOrderId_employeeId: { workOrderId: workOrder.id, employeeId: target.id } },
      select: { id: true },
    });
    if (targetAssignment) throw new BadRequestException('Target employee has already been assigned to this work order');

    const oldEmployee = await this.prisma.employee.findUnique({
      where: { id: dto.fromEmployeeId },
      include: { user: { select: { id: true } } },
    });
    if (!oldEmployee) throw new NotFoundException('Current employee not found');

    const transfer = await this.prisma.$transaction(async (tx) => {
      const created = await tx.workTransfer.create({
        data: {
          workOrderId: workOrder.id,
          fromEmployeeId: oldEmployee.id,
          toEmployeeId: target.id,
          requestedById: actor.id,
          approvedById: actor.id,
          reason: dto.reason,
          note: dto.note,
          status: WorkTransferStatus.APPROVED,
          approvedAt: new Date(),
        },
      });
      await tx.workAssignment.update({
        where: { id: assignment.id },
        data: {
          employeeId: target.id,
          status: WorkAssignmentStatus.ASSIGNED,
          acceptedAt: null,
          startedAt: null,
          completedAt: null,
          assignedAt: new Date(),
          assignedById: actor.id,
        },
      });
      return tx.workTransfer.findUniqueOrThrow({ where: { id: created.id }, include: transferInclude });
    });

    await this.audit.log({
      action: 'MANAGER_REASSIGN_WORK',
      module: 'work-assignments',
      entity: 'WorkTransfer',
      entityId: transfer.id,
      userId: actor.id,
      oldValues: { employeeId: oldEmployee.id },
      newValues: { employeeId: target.id, workOrderId: workOrder.id, reason: dto.reason },
    });
    await this.notifications.notifyMany([
      {
        userId: oldEmployee.user.id,
        title: 'Work reassigned',
        message: `You have been removed from ${workOrder.workOrderNumber}`,
        type: NotificationType.WORK_TRANSFER_DECISION,
        referenceType: 'workOrder',
        referenceId: workOrder.id,
      },
      {
        userId: target.user.id,
        title: 'Work assigned to you',
        message: `You have been assigned to ${workOrder.workOrderNumber}`,
        type: NotificationType.WORK_TRANSFER_DECISION,
        referenceType: 'workOrder',
        referenceId: workOrder.id,
      },
    ]);
    await this.notifications.notifyCustomerOfTechnicians(workOrder.id, [target.id], true);
    return transfer;
  }

  /** Managers/admins approve or reject transfers — employees cannot self-approve (rule #6). */
  async decide(id: string, dto: TransferDecisionDto, actor: AuthUser): Promise<unknown> {
    const transfer = await this.prisma.workTransfer.findUnique({
      where: { id },
      include: { ...transferInclude, workOrder: { include: { manager: true } } },
    });
    if (!transfer) throw new NotFoundException('Transfer not found');
    if (actor.role !== Role.SUPER_ADMIN && actor.companyId !== transfer.workOrder.companyId) {
      throw new ForbiddenException('Transfer is outside your company');
    }
    if (transfer.status !== WorkTransferStatus.PENDING) {
      throw new BadRequestException(`Transfer is already ${transfer.status}`);
    }

    if (dto.decision === WorkTransferStatus.REJECTED) {
      const rejected = await this.prisma.workTransfer.update({
        where: { id },
        data: { status: WorkTransferStatus.REJECTED, approvedById: actor.id, approvedAt: new Date() },
        include: transferInclude,
      });
      await this.audit.log({
        action: 'REJECT_TRANSFER',
        module: 'work-assignments',
        entity: 'WorkTransfer',
        entityId: id,
        userId: actor.id,
        oldValues: { status: WorkTransferStatus.PENDING },
        newValues: { status: WorkTransferStatus.REJECTED, note: dto.note },
      });
      await this.notifyDecision(transfer, actor, false, dto.note);
      return rejected;
    }

    if (
      transfer.workOrder.status === WorkOrderStatus.COMPLETED ||
      transfer.workOrder.status === WorkOrderStatus.APPROVED ||
      transfer.workOrder.status === WorkOrderStatus.CANCELLED
    ) {
      throw new BadRequestException(`Cannot transfer a ${transfer.workOrder.status} work order`);
    }

    const targetEmployeeId = dto.toEmployeeId ?? transfer.toEmployeeId;
    if (!targetEmployeeId) {
      throw new BadRequestException('Choose an eligible staff member before approving this request');
    }

    const eligibleTarget = await this.prisma.employee.findFirst({
      where: {
        id: targetEmployeeId,
        companyId: transfer.workOrder.companyId,
        user: { isActive: true },
        designationRecord: { is: { isActive: true, canUseFieldApp: true } },
      },
      select: { id: true, user: { select: { id: true } } },
    });
    if (!eligibleTarget) {
      throw new BadRequestException('Transfer target is no longer an active eligible field technician or temp staff member');
    }
    await this.assertEmployeeAvailable(targetEmployeeId);

    // Approve: move the assignment to the target employee atomically.
    const assignment = await this.prisma.workAssignment.findFirst({
      where: {
        workOrderId: transfer.workOrderId,
        employeeId: transfer.fromEmployeeId,
        status: {
          in: [
            WorkAssignmentStatus.ASSIGNED,
            WorkAssignmentStatus.ACCEPTED,
            WorkAssignmentStatus.IN_PROGRESS,
          ],
        },
      },
    });
    if (!assignment) {
      throw new BadRequestException('Original assignment no longer exists');
    }
    const targetAlready = await this.prisma.workAssignment.findFirst({
      where: { workOrderId: transfer.workOrderId, employeeId: targetEmployeeId },
    });
    if (targetAlready) {
      throw new BadRequestException('Target employee is already assigned to this work order');
    }

    const [approved] = await this.prisma.$transaction([
      this.prisma.workTransfer.update({
        where: { id },
        data: {
          status: WorkTransferStatus.APPROVED,
          toEmployeeId: targetEmployeeId,
          approvedById: actor.id,
          approvedAt: new Date(),
          note: dto.note ? `${transfer.note ?? ''}\nDecision: ${dto.note}`.trim() : transfer.note,
        },
        include: transferInclude,
      }),
      this.prisma.workAssignment.update({
        where: { id: assignment.id },
        data: {
          employeeId: targetEmployeeId,
          status: WorkAssignmentStatus.ASSIGNED,
          acceptedAt: null,
          startedAt: null,
          completedAt: null,
          assignedAt: new Date(),
          assignedById: actor.id,
        },
      }),
    ]);

    await this.audit.log({
      action: 'APPROVE_TRANSFER',
      module: 'work-assignments',
      entity: 'WorkTransfer',
      entityId: id,
      userId: actor.id,
      oldValues: { status: WorkTransferStatus.PENDING, employeeId: transfer.fromEmployeeId },
      newValues: { status: WorkTransferStatus.APPROVED, employeeId: targetEmployeeId },
    });
    await this.notifyDecision({
      ...transfer,
      toEmployee: { user: { id: eligibleTarget.user.id } },
    }, actor, true, dto.note);
    await this.notifications.notifyCustomerOfTechnicians(transfer.workOrderId, [targetEmployeeId], true);
    return approved;
  }

  private async notifyDecision(
    transfer: {
      workOrder: { id: string; workOrderNumber: string };
      fromEmployee: { user: { id: string } };
      toEmployee: { user: { id: string } } | null;
    },
    actor: AuthUser,
    approved: boolean,
    note?: string,
  ): Promise<void> {
    const decision = approved ? 'approved' : 'rejected';
    await this.notifications.notifyMany([
      {
        userId: transfer.fromEmployee.user.id,
        title: `Transfer ${decision}`,
        message: `Your transfer request for ${transfer.workOrder.workOrderNumber} was ${decision}${note ? ` — ${note}` : ''}`,
        type: NotificationType.WORK_TRANSFER_DECISION,
        referenceType: 'workOrder',
        referenceId: transfer.workOrder.id,
      },
      ...(approved && transfer.toEmployee
        ? [
            {
              userId: transfer.toEmployee.user.id,
              title: 'Work transferred to you',
              message: `You are now assigned to ${transfer.workOrder.workOrderNumber}`,
              type: NotificationType.WORK_TRANSFER_DECISION as NotificationType,
              referenceType: 'workOrder',
              referenceId: transfer.workOrder.id,
            },
          ]
        : []),
    ]);
    void actor;
  }

  async list(query: ListTransfersDto, actor: AuthUser): Promise<PaginatedResult<unknown>> {
    const { skip, take, page, limit, sortBy, sortOrder, search } = normalizePagination(query);
    const and: Prisma.WorkTransferWhereInput[] = [];
    if (query.status) and.push({ status: query.status });
    if (query.workOrderId) and.push({ workOrderId: query.workOrderId });
    if (actor.role === Role.EMPLOYEE && actor.employeeId) {
      and.push({
        OR: [{ fromEmployeeId: actor.employeeId }, { toEmployeeId: actor.employeeId }],
      });
    }
    if (actor.role !== Role.SUPER_ADMIN) and.push({ workOrder: { companyId: actor.companyId ?? '__none__' } });

    const where: Prisma.WorkTransferWhereInput = {
      ...(and.length ? { AND: and } : {}),
      ...(search
        ? { workOrder: { workOrderNumber: { contains: search, mode: 'insensitive' } } }
        : {}),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.workTransfer.findMany({
        where,
        skip,
        take,
        orderBy: safeOrderBy(sortBy, sortOrder, ['requestedAt', 'status']),
        include: transferInclude,
      }),
      this.prisma.workTransfer.count({ where }),
    ]);
    return paginated(items, page, limit, total);
  }

  async getById(id: string, actor: AuthUser): Promise<unknown> {
    const transfer = await this.prisma.workTransfer.findUnique({
      where: { id },
      include: transferInclude,
    });
    if (!transfer) throw new NotFoundException('Transfer not found');
    if (actor.role === Role.EMPLOYEE && transfer.fromEmployeeId !== actor.employeeId && transfer.toEmployeeId !== actor.employeeId) {
      throw new ForbiddenException('You are not authorized to access this transfer');
    }
    return transfer;
  }
}
