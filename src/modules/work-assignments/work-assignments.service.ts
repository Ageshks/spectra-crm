import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BookingStatus,
  NotificationType,
  Prisma,
  Role,
  WorkAssignmentStatus,
  WorkOrderStatus,
} from '@prisma/client';
import { AuditService } from '../../common/audit/audit.module';
import { NotificationsService } from '../notifications/notifications.service';
import { BookingsService } from '../bookings/bookings.service';
import { WorkOrderStatusService } from '../work-orders/work-order-status.service';
import {
  normalizePagination,
  paginated,
  PaginatedResult,
  safeOrderBy,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import { AuthUser } from '../../common/types/auth.types';
import { AssignmentActionDto, CreateAssignmentDto, ListAssignmentsDto } from './dto/work-assignments.dto';

const assignmentInclude = {
  employee: {
    select: {
      id: true,
      employeeNo: true,
      user: {
        select: { id: true, firstName: true, lastName: true, phone: true, profilePhoto: true },
      },
    },
  },
  workOrder: {
    include: {
      customer: {
        select: {
          id: true,
          contactName: true,
          phone: true,
          user: { select: { firstName: true, lastName: true, phone: true } },
        },
      },
      service: { select: { id: true, name: true } },
      serviceLocation: {
        select: {
          id: true,
          locationName: true,
          address: true,
          city: true,
          contactPerson: true,
          contactNumber: true,
        },
      },
      serviceReport: {
        select: {
          id: true,
          reportNumber: true,
          status: true,
          updatedAt: true,
          workSummary: true,
          workPerformed: true,
          issuesFound: true,
          materialsUsed: true,
          recommendations: true,
          completionRemarks: true,
          photos: {
            select: { id: true, imageUrl: true, thumbnailUrl: true, caption: true },
          },
        },
      },
      manager: { select: { id: true, user: { select: { id: true, firstName: true, lastName: true } } } },
    },
  },
} satisfies Prisma.WorkAssignmentInclude;

@Injectable()
export class WorkAssignmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly bookings: BookingsService,
    private readonly statusService: WorkOrderStatusService,
  ) {}

  async assign(dto: CreateAssignmentDto, actor: AuthUser): Promise<unknown> {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id: dto.workOrderId },
    });
    if (!workOrder) throw new NotFoundException('Work order not found');
    if (actor.role !== Role.SUPER_ADMIN && workOrder.companyId !== actor.companyId) throw new ForbiddenException('Work order is outside your company');
    if (
      workOrder.status === WorkOrderStatus.COMPLETED ||
      workOrder.status === WorkOrderStatus.APPROVED ||
      workOrder.status === WorkOrderStatus.CANCELLED
    ) {
      throw new BadRequestException(`Cannot assign technicians to a ${workOrder.status} work order`);
    }

    const employees = await this.prisma.employee.findMany({
      where: { id: { in: dto.employeeIds }, companyId: workOrder.companyId },
      include: { user: { select: { id: true, isActive: true } } },
    });
    if (employees.length !== new Set(dto.employeeIds).size) {
      throw new BadRequestException('One or more employees do not exist');
    }
    const inactive = employees.filter((e) => !e.user.isActive);
    if (inactive.length > 0) {
      throw new BadRequestException('Cannot assign deactivated employees');
    }

    const existing = await this.prisma.workAssignment.findMany({
      where: { workOrderId: workOrder.id },
      select: { employeeId: true },
    });
    const alreadyAssigned = new Set(existing.map((a) => a.employeeId));
    const toCreate = employees.filter((e) => !alreadyAssigned.has(e.id));
    if (toCreate.length === 0) {
      throw new BadRequestException('All selected employees are already assigned to this work order');
    }

    const estimatedTravelAllowance = new Prisma.Decimal(dto.travelDistanceKm ?? 0)
      .mul(dto.travelAllowanceRate ?? 0)
      .toDecimalPlaces(2);
    if (estimatedTravelAllowance.greaterThan(99999999.99)) {
      throw new BadRequestException('Estimated travel allowance exceeds the supported amount');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      if (dto.instructions !== undefined) {
        await tx.workOrder.update({
          where: { id: workOrder.id },
          data: { instructions: dto.instructions.trim() },
        });
      }
      return Promise.all(
        toCreate.map((employee) =>
          tx.workAssignment.create({
            data: {
              workOrderId: workOrder.id,
              employeeId: employee.id,
              assignedById: actor.id,
              estimatedServiceAmount: new Prisma.Decimal(dto.estimatedServiceAmount ?? 0),
              travelDistanceKm: new Prisma.Decimal(dto.travelDistanceKm ?? 0),
              travelAllowanceRate: new Prisma.Decimal(dto.travelAllowanceRate ?? 0),
              estimatedTravelAllowance,
              estimatedOtherExpenses: new Prisma.Decimal(dto.estimatedOtherExpenses ?? 0),
              status: WorkAssignmentStatus.ASSIGNED,
            },
            include: assignmentInclude,
          }),
        ),
      );
    });

    await this.audit.log({
      action: 'ASSIGN_WORK',
      module: 'work-assignments',
      entity: 'WorkAssignment',
      entityId: workOrder.id,
      userId: actor.id,
      newValues: {
        employeeIds: toCreate.map((e) => e.id),
        estimatedServiceAmount: dto.estimatedServiceAmount ?? 0,
        travelDistanceKm: dto.travelDistanceKm ?? 0,
        travelAllowanceRate: dto.travelAllowanceRate ?? 0,
        estimatedTravelAllowance: estimatedTravelAllowance.toString(),
        estimatedOtherExpenses: dto.estimatedOtherExpenses ?? 0,
      },
    });

    await this.notifications.notifyMany(
      toCreate.map((employee) => ({
        userId: employee.user.id,
        title: 'New work assigned',
        message: `You have been assigned to work order ${workOrder.workOrderNumber}`,
        type: NotificationType.WORK_ASSIGNED,
        referenceType: 'workOrder',
        referenceId: workOrder.id,
      })),
    );
    await this.notifications.notifyCustomerOfTechnicians(
      workOrder.id,
      toCreate.map((employee) => employee.id),
    );

    return created.map((assignment) => ({
      ...assignment,
      estimatedTotalAmount: assignment.estimatedServiceAmount
        .add(assignment.estimatedTravelAllowance)
        .add(assignment.estimatedOtherExpenses)
        .toDecimalPlaces(2),
    }));
  }

  async list(query: ListAssignmentsDto, actor: AuthUser): Promise<PaginatedResult<unknown>> {
    const { skip, take, page, limit, sortBy, sortOrder, search } = normalizePagination(query);
    const and: Prisma.WorkAssignmentWhereInput[] = [];
    if (query.status) and.push({ status: query.status });
    if (query.workOrderId) and.push({ workOrderId: query.workOrderId });
    if (actor.role === Role.EMPLOYEE) {
      if (!actor.employeeId) throw new ForbiddenException('Employee profile not found');
      and.push({ employeeId: actor.employeeId });
      // Work they were taken off is no longer theirs; the staff app would show it as new.
      if (!query.status) and.push({ status: { not: WorkAssignmentStatus.CANCELLED } });
    }
    if (actor.role !== Role.SUPER_ADMIN) and.push({ workOrder: { companyId: actor.companyId ?? '__none__' } });

    const where: Prisma.WorkAssignmentWhereInput = {
      ...(and.length ? { AND: and } : {}),
      ...(search
        ? {
            OR: [
              { workOrder: { workOrderNumber: { contains: search, mode: 'insensitive' } } },
              { employee: { employeeNo: { contains: search, mode: 'insensitive' } } },
              { employee: { user: { firstName: { contains: search, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.workAssignment.findMany({
        where,
        skip,
        take,
        orderBy: safeOrderBy(sortBy, sortOrder, ['assignedAt', 'status']),
        include: assignmentInclude,
      }),
      this.prisma.workAssignment.count({ where }),
    ]);
    return paginated(
      items.map((assignment) => ({
        ...assignment,
        estimatedTotalAmount: assignment.estimatedServiceAmount
          .add(assignment.estimatedTravelAllowance)
          .add(assignment.estimatedOtherExpenses)
          .toDecimalPlaces(2),
      })),
      page,
      limit,
      total,
    );
  }

  /** Loads an assignment ensuring the acting employee owns it (rule: employee cannot touch others' work). */
  private async loadOwned(
    id: string,
    actor: AuthUser,
  ): Promise<Prisma.WorkAssignmentGetPayload<{ include: typeof assignmentInclude }>> {
    const assignment = await this.prisma.workAssignment.findUnique({
      where: { id },
      include: assignmentInclude,
    });
    if (!assignment) throw new NotFoundException('Assignment not found');
    if (actor.role === Role.EMPLOYEE && assignment.employeeId !== actor.employeeId) {
      throw new ForbiddenException('This assignment does not belong to you');
    }
    if (actor.role !== Role.SUPER_ADMIN && assignment.workOrder.companyId !== actor.companyId) throw new ForbiddenException('Assignment is outside your company');
    return assignment;
  }

  /**
   * Progress updates go to the work order's manager; when no manager is set,
   * to the company admins so someone always hears about it.
   */
  private async notifyWorkSupervisors(
    assignment: Prisma.WorkAssignmentGetPayload<{ include: typeof assignmentInclude }>,
    title: string,
    message: string,
    type: NotificationType = NotificationType.WORK_STATUS_UPDATED,
  ): Promise<void> {
    const input = {
      title,
      message,
      type,
      referenceType: 'workOrder',
      referenceId: assignment.workOrderId,
    };
    const managerUserId = assignment.workOrder.manager?.user.id;
    if (managerUserId) {
      await this.notifications.notify({ ...input, userId: managerUserId });
      return;
    }
    await this.notifications.notifyCompanyRoles(assignment.workOrder.companyId, [Role.ADMIN], input);
  }

  async accept(id: string, actor: AuthUser, dto: AssignmentActionDto = {}): Promise<unknown> {
    const assignment = await this.loadOwned(id, actor);
    if (assignment.status !== WorkAssignmentStatus.ASSIGNED) {
      throw new BadRequestException(`Only ASSIGNED work can be accepted (current: ${assignment.status})`);
    }

    const result = await this.prisma.workAssignment.updateMany({
      where: {
        id,
        employeeId: actor.employeeId,
        status: WorkAssignmentStatus.ASSIGNED,
      },
      data: { status: WorkAssignmentStatus.ACCEPTED, acceptedAt: new Date() },
    });
    if (result.count !== 1) {
      const current = await this.prisma.workAssignment.findUnique({
        where: { id },
        select: { employeeId: true, status: true },
      });
      if (!current) throw new NotFoundException('Assignment not found');
      if (current.employeeId !== actor.employeeId) {
        throw new ForbiddenException('This assignment does not belong to you');
      }
      throw new BadRequestException(
        `Only ASSIGNED work can be accepted (current: ${current.status})`,
      );
    }
    const updated = await this.prisma.workAssignment.findUniqueOrThrow({
      where: { id },
      include: assignmentInclude,
    });

    if (assignment.workOrder.status === WorkOrderStatus.ASSIGNED) {
      await this.statusService.apply(assignment.workOrderId, WorkOrderStatus.ACCEPTED, {
        actorId: actor.id,
        note: dto.note ?? `Accepted by ${assignment.employee.user.firstName}`,
      });
    }

    const employeeName = `${assignment.employee.user.firstName} ${assignment.employee.user.lastName}`.trim();
    await this.notifyWorkSupervisors(
      assignment,
      'Work accepted',
      `${employeeName} accepted work order ${assignment.workOrder.workOrderNumber}.`,
    );

    await this.audit.log({
      action: 'ACCEPT_WORK',
      module: 'work-assignments',
      entity: 'WorkAssignment',
      entityId: id,
      userId: actor.id,
      oldValues: { status: WorkAssignmentStatus.ASSIGNED },
      newValues: { status: WorkAssignmentStatus.ACCEPTED },
    });
    return updated;
  }

  async start(id: string, actor: AuthUser, dto: AssignmentActionDto): Promise<unknown> {
    const assignment = await this.loadOwned(id, actor);
    if (assignment.status !== WorkAssignmentStatus.ACCEPTED) {
      throw new BadRequestException(
        `Only ACCEPTED work can be started (current: ${assignment.status})`,
      );
    }

    const updated = await this.prisma.workAssignment.update({
      where: { id },
      data: { status: WorkAssignmentStatus.IN_PROGRESS, startedAt: new Date() },
      include: assignmentInclude,
    });

    if (assignment.workOrder.status === WorkOrderStatus.ACCEPTED) {
      await this.statusService.apply(assignment.workOrderId, WorkOrderStatus.IN_PROGRESS, {
        actorId: actor.id,
        note: dto.note ?? `Started by ${assignment.employee.user.firstName}`,
      });
      await this.bookings.syncStatus(assignment.workOrder.bookingId, BookingStatus.IN_PROGRESS);
      const customerUserId = await this.resolveCustomerUserId(assignment.workOrderId);
      if (customerUserId) {
        await this.notifications.notify({
          userId: customerUserId,
          title: 'Service started',
          message: `Technician has started work on ${assignment.workOrder.workOrderNumber}`,
          type: NotificationType.SERVICE_STARTED,
          referenceType: 'workOrder',
          referenceId: assignment.workOrderId,
        });
      }
    }

    await this.notifyWorkSupervisors(
      assignment,
      'Work started',
      `${`${assignment.employee.user.firstName} ${assignment.employee.user.lastName}`.trim()} started work on ${assignment.workOrder.workOrderNumber}.`,
    );

    await this.audit.log({
      action: 'START_WORK',
      module: 'work-assignments',
      entity: 'WorkAssignment',
      entityId: id,
      userId: actor.id,
      oldValues: { status: WorkAssignmentStatus.ACCEPTED },
      newValues: { status: WorkAssignmentStatus.IN_PROGRESS },
    });
    return updated;
  }

  private async resolveCustomerUserId(workOrderId: string): Promise<string> {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id: workOrderId },
      include: { customer: { select: { userId: true } } },
    });
    return workOrder?.customer.userId ?? '';
  }

  async complete(id: string, actor: AuthUser, dto: AssignmentActionDto): Promise<unknown> {
    const assignment = await this.loadOwned(id, actor);
    if (assignment.status !== WorkAssignmentStatus.IN_PROGRESS) {
      throw new BadRequestException(
        `Only IN_PROGRESS work can be completed (current: ${assignment.status})`,
      );
    }

    const updated = await this.prisma.workAssignment.update({
      where: { id },
      data: { status: WorkAssignmentStatus.COMPLETED, completedAt: new Date() },
      include: assignmentInclude,
    });

    // When every technician has finished, complete the work order itself.
    const siblings = await this.prisma.workAssignment.findMany({
      where: { workOrderId: assignment.workOrderId },
      select: { status: true },
    });
    const allDone = siblings.every(
      (s) =>
        s.status === WorkAssignmentStatus.COMPLETED ||
        s.status === WorkAssignmentStatus.CANCELLED ||
        s.status === WorkAssignmentStatus.TRANSFERRED,
    );

    if (allDone && assignment.workOrder.status === WorkOrderStatus.IN_PROGRESS) {
      await this.statusService.apply(assignment.workOrderId, WorkOrderStatus.COMPLETED, {
        actorId: actor.id,
        note: dto.note ?? `Completed by ${assignment.employee.user.firstName}`,
      });
      const customerUserId = await this.resolveCustomerUserId(assignment.workOrderId);
      if (customerUserId) {
        await this.notifications.notify({
          userId: customerUserId,
          title: 'Field work finished',
          message: `Field work for ${assignment.workOrder.workOrderNumber} is finished. The service report must be reviewed before the booking is complete.`,
          type: NotificationType.SERVICE_COMPLETED,
          referenceType: 'workOrder',
          referenceId: assignment.workOrderId,
        });
      }
      await this.notifyWorkSupervisors(
        assignment,
        'Field work finished',
        `Field work for ${assignment.workOrder.workOrderNumber} is finished; the service report must be reviewed before the booking is complete.`,
      );
    }

    await this.audit.log({
      action: 'COMPLETE_WORK',
      module: 'work-assignments',
      entity: 'WorkAssignment',
      entityId: id,
      userId: actor.id,
      oldValues: { status: WorkAssignmentStatus.IN_PROGRESS },
      newValues: { status: WorkAssignmentStatus.COMPLETED },
    });
    return updated;
  }

  /** Manager/admin can cancel an assignment (employees have no rejection power — rule #4). */
  async cancel(id: string, actor: AuthUser, dto: AssignmentActionDto): Promise<unknown> {
    const assignment = await this.prisma.workAssignment.findUnique({
      where: { id },
      include: assignmentInclude,
    });
    if (!assignment) throw new NotFoundException('Assignment not found');
    if (actor.role !== Role.SUPER_ADMIN && assignment.workOrder.companyId !== actor.companyId) throw new ForbiddenException('Assignment is outside your company');
    if (
      assignment.status === WorkAssignmentStatus.COMPLETED ||
      assignment.status === WorkAssignmentStatus.CANCELLED
    ) {
      throw new BadRequestException(`Assignment is already ${assignment.status}`);
    }

    const updated = await this.prisma.workAssignment.update({
      where: { id },
      data: { status: WorkAssignmentStatus.CANCELLED },
      include: assignmentInclude,
    });
    await this.audit.log({
      action: 'CANCEL_ASSIGNMENT',
      module: 'work-assignments',
      entity: 'WorkAssignment',
      entityId: id,
      userId: actor.id,
      oldValues: { status: assignment.status },
      newValues: { status: WorkAssignmentStatus.CANCELLED, note: dto.note },
    });
    await this.notifications.notify({
      userId: assignment.employee.user.id,
      title: 'Assignment cancelled',
      message: `Your assignment for ${assignment.workOrder.workOrderNumber} was cancelled`,
      type: NotificationType.WORK_TRANSFER_DECISION,
      referenceType: 'workOrder',
      referenceId: assignment.workOrderId,
    });
    return updated;
  }
}
