import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  NotificationType,
  Prisma,
  Role,
  WorkAssignmentStatus,
  WorkOrderStatus,
} from '@prisma/client';
import { WorkAssignmentsService } from './work-assignments.service';

describe('WorkAssignmentsService mobile contracts', () => {
  const actor = {
    id: 'user-1',
    email: 'tech@example.test',
    role: Role.EMPLOYEE,
    isActive: true,
    companyId: 'company-1',
    employeeId: 'employee-1',
  };

  const makeAssignment = (overrides: Record<string, unknown> = {}) => ({
    id: 'assignment-1',
    employeeId: actor.employeeId,
    workOrderId: 'work-order-1',
    status: WorkAssignmentStatus.ASSIGNED,
    employee: { user: { id: actor.id, firstName: 'Field', lastName: 'Tech' } },
    workOrder: {
      id: 'work-order-1',
      companyId: actor.companyId,
      status: WorkOrderStatus.ASSIGNED,
      bookingId: 'booking-1',
      workOrderNumber: 'WO-1',
    },
    ...overrides,
  });

  const setup = () => {
    const prisma = {
      $transaction: jest.fn(),
      workAssignment: {
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const notifications = {
      notify: jest.fn().mockResolvedValue('n-1'),
      notifyMany: jest.fn().mockResolvedValue(undefined), notifyCustomerOfTechnicians: jest.fn().mockResolvedValue(undefined),
      notifyCompanyRoles: jest.fn().mockResolvedValue(undefined),
    };
    const bookings = { syncStatus: jest.fn().mockResolvedValue(undefined) };
    const statusService = { apply: jest.fn().mockResolvedValue(undefined) };
    prisma.$transaction.mockImplementation((queries: Promise<unknown>[]) => Promise.all(queries));
    return {
      prisma,
      audit,
      notifications,
      statusService,
      service: new WorkAssignmentsService(
        prisma as never,
        audit as never,
        notifications as never,
        bookings as never,
        statusService as never,
      ),
    };
  };

  it('notifies each employee when an admin assigns a work order', async () => {
    const employee = {
      id: 'employee-2',
      companyId: actor.companyId,
      user: { id: 'staff-user-2', isActive: true },
    };
    const workOrder = {
      id: 'work-order-1',
      companyId: actor.companyId,
      status: WorkOrderStatus.ASSIGNED,
      workOrderNumber: 'WO-42',
    };
    const createdAssignment = {
      id: 'assignment-2',
      estimatedServiceAmount: new Prisma.Decimal(100),
      estimatedTravelAllowance: new Prisma.Decimal(10),
      estimatedOtherExpenses: new Prisma.Decimal(5),
    };
    const transactionClient = {
      workOrder: { update: jest.fn() },
      workAssignment: {
        create: jest.fn().mockResolvedValue(createdAssignment),
      },
    };
    const prisma = {
      workOrder: {
        findUnique: jest.fn().mockResolvedValue(workOrder),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([employee]),
      },
      workAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(
        (callback: (tx: typeof transactionClient) => Promise<unknown>) =>
          callback(transactionClient),
      ),
    };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const notifications = { notifyMany: jest.fn().mockResolvedValue(undefined), notifyCustomerOfTechnicians: jest.fn().mockResolvedValue(undefined) };
    const service = new WorkAssignmentsService(
      prisma as never,
      audit as never,
      notifications as never,
      {} as never,
      {} as never,
    );

    await service.assign(
      { workOrderId: workOrder.id, employeeIds: [employee.id] },
      { ...actor, role: Role.MANAGER },
    );

    expect(notifications.notifyMany).toHaveBeenCalledWith([
      {
        userId: employee.user.id,
        title: 'New work assigned',
        message: 'You have been assigned to work order WO-42',
        type: NotificationType.WORK_ASSIGNED,
        referenceType: 'workOrder',
        referenceId: workOrder.id,
      },
    ]);
  });

  it('lists the assignment database id separately from workOrderId', async () => {
    const { prisma, service } = setup();
    prisma.workAssignment.findMany.mockResolvedValue([
      {
        id: 'assignment-1',
        workOrderId: 'work-order-1',
        workOrder: { id: 'work-order-1' },
        estimatedServiceAmount: new Prisma.Decimal(0),
        estimatedTravelAllowance: new Prisma.Decimal(0),
        estimatedOtherExpenses: new Prisma.Decimal(0),
      },
    ]);
    prisma.workAssignment.count.mockResolvedValue(1);

    const response = await service.list({ page: 1, limit: 20 }, actor);

    expect(response.data[0]).toMatchObject({
      id: 'assignment-1',
      workOrderId: 'work-order-1',
      workOrder: { id: 'work-order-1' },
    });
    expect(prisma.workAssignment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ AND: [{ employeeId: actor.employeeId }, { status: { not: 'CANCELLED' } }, { workOrder: { companyId: actor.companyId } }] }) }),
    );
  });

  it('tells the work order manager when work is accepted', async () => {
    const { prisma, service, notifications } = setup();
    const assignment = makeAssignment({
      workOrder: {
        ...makeAssignment().workOrder,
        manager: { id: 'manager-1', user: { id: 'manager-user-1', firstName: 'M', lastName: 'G' } },
      },
    });
    prisma.workAssignment.findUnique.mockResolvedValueOnce(assignment);
    prisma.workAssignment.updateMany.mockResolvedValue({ count: 1 });
    prisma.workAssignment.findUniqueOrThrow.mockResolvedValue(assignment);

    await service.accept('assignment-1', actor);

    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'manager-user-1',
      type: 'WORK_STATUS_UPDATED',
      referenceType: 'workOrder',
      referenceId: 'work-order-1',
    }));
    expect(notifications.notifyCompanyRoles).not.toHaveBeenCalled();
  });

  it('accepts a valid assignment by its database id', async () => {
    const { prisma, service, statusService, notifications } = setup();
    const assignment = makeAssignment();
    const updated = makeAssignment({ status: WorkAssignmentStatus.ACCEPTED });
    prisma.workAssignment.findUnique.mockResolvedValueOnce(assignment);
    prisma.workAssignment.updateMany.mockResolvedValue({ count: 1 });
    prisma.workAssignment.findUniqueOrThrow.mockResolvedValue(updated);

    const response = await service.accept('assignment-1', actor);

    expect(response).toBe(updated);
    // No manager on the work order: the company admins hear about it.
    expect(notifications.notifyCompanyRoles).toHaveBeenCalledWith(
      actor.companyId,
      ['ADMIN'],
      expect.objectContaining({ title: 'Work accepted', type: 'WORK_STATUS_UPDATED' }),
    );
    expect(prisma.workAssignment.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'assignment-1' },
      include: expect.objectContaining({
        workOrder: expect.objectContaining({
          include: expect.objectContaining({
            customer: {
              select: expect.objectContaining({ contactName: true, phone: true }),
            },
            serviceLocation: {
              select: expect.objectContaining({ contactPerson: true, contactNumber: true }),
            },
          }),
        }),
      }),
    });
    expect(prisma.workAssignment.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'assignment-1',
        employeeId: actor.employeeId,
        status: WorkAssignmentStatus.ASSIGNED,
      },
      data: expect.objectContaining({ status: WorkAssignmentStatus.ACCEPTED }),
    });
    expect(statusService.apply).toHaveBeenCalledWith(
      'work-order-1',
      WorkOrderStatus.ACCEPTED,
      expect.any(Object),
    );
  });

  it('returns 404 for an unknown assignment id', async () => {
    const { prisma, service } = setup();
    prisma.workAssignment.findUnique.mockResolvedValue(null);

    await expect(service.accept('missing-assignment', actor)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.workAssignment.updateMany).not.toHaveBeenCalled();
  });

  it('rejects an assignment id owned by another employee', async () => {
    const { prisma, service } = setup();
    prisma.workAssignment.findUnique.mockResolvedValue(
      makeAssignment({ employeeId: 'another-employee' }),
    );

    await expect(service.accept('assignment-1', actor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.workAssignment.updateMany).not.toHaveBeenCalled();
  });

  it('rejects an assignment that is no longer awaiting acceptance', async () => {
    const { prisma, service } = setup();
    prisma.workAssignment.findUnique.mockResolvedValue(
      makeAssignment({ status: WorkAssignmentStatus.ACCEPTED }),
    );

    await expect(service.accept('assignment-1', actor)).rejects.toThrow(
      'Only ASSIGNED work can be accepted (current: ACCEPTED)',
    );
    expect(prisma.workAssignment.updateMany).not.toHaveBeenCalled();
  });
});
import { describe, expect, it, jest } from '@jest/globals';
