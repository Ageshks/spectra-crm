import { Role, WorkAssignmentStatus, WorkOrderStatus, WorkTransferStatus } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateTransferDto, TransferDecisionDto } from './dto/work-assignments.dto';
import { WorkTransfersService } from './work-transfers.service';

describe('WorkTransfersService employee request contract', () => {
  it('accepts requestedEmployeeId as an alias for toEmployeeId', async () => {
    const dto = plainToInstance(CreateTransferDto, {
      workOrderId: '00000000-0000-4000-8000-000000000001',
      requestedEmployeeId: '00000000-0000-4000-8000-000000000002',
      reason: 'Technician unavailable - schedule conflict',
    });

    expect(await validate(dto)).toHaveLength(0);
    expect(dto.toEmployeeId).toBe('00000000-0000-4000-8000-000000000002');
  });

  it('allows an employee to request manager reassignment without selecting a target', async () => {
    const dto = plainToInstance(CreateTransferDto, {
      workOrderId: '00000000-0000-4000-8000-000000000001',
      reason: 'Technician unavailable because of an emergency',
    });

    expect(await validate(dto)).toHaveLength(0);
    expect(dto.toEmployeeId).toBeUndefined();
  });

  it('accepts a manager-selected employee when approving a reassignment', async () => {
    const dto = plainToInstance(TransferDecisionDto, {
      decision: WorkTransferStatus.APPROVED,
      toEmployeeId: '00000000-0000-4000-8000-000000000002',
    });

    expect(await validate(dto)).toHaveLength(0);
    expect(dto.toEmployeeId).toBe('00000000-0000-4000-8000-000000000002');
  });

  it('lists only available eligible technicians in the work order company', async () => {
    const prisma = {
      workOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'work-order-1',
          companyId: 'company-1',
          status: WorkOrderStatus.ASSIGNED,
        }),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'available-employee',
            employeeNo: 'TECH-1',
            designationRecord: { name: 'Field Technician' },
            user: { firstName: 'Ava', lastName: 'Available' },
          },
          {
            id: 'busy-employee',
            employeeNo: 'TECH-2',
            designationRecord: { name: 'Field Technician' },
            user: { firstName: 'Ben', lastName: 'Busy' },
          },
        ]),
      },
      workAssignment: {
        groupBy: jest.fn().mockResolvedValue([
          { employeeId: 'busy-employee', _count: { _all: 1 } },
        ]),
      },
    };
    const service = new WorkTransfersService(
      prisma as never,
      {} as never,
      {} as never,
    );

    const targets = await service.listReassignmentTargets('work-order-1', {
      id: 'admin-user',
      email: 'admin@example.test',
      role: Role.ADMIN,
      isActive: true,
      companyId: 'company-1',
    });

    expect(targets).toEqual([
      expect.objectContaining({
        id: 'available-employee',
        fullName: 'Ava Available',
        isAvailable: true,
      }),
    ]);
    expect(prisma.employee.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ companyId: 'company-1' }),
      }),
    );
  });

  it('allows a manager to reassign a work order before the current technician accepts it', async () => {
    const tx = {
      workTransfer: {
        create: jest.fn().mockResolvedValue({ id: 'transfer-1' }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'transfer-1' }),
      },
      workAssignment: {
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const prisma = {
      workOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'work-order-1',
          workOrderNumber: 'WO-1',
          status: WorkOrderStatus.ASSIGNED,
          managerId: 'manager-1',
          companyId: 'company-1',
        }),
      },
      workAssignment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'assignment-1',
          workOrderId: 'work-order-1',
          employeeId: 'source-employee',
          status: WorkAssignmentStatus.ASSIGNED,
        }),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      employee: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'target-employee',
            companyId: 'company-1',
            user: { id: 'target-user', isActive: true },
            designationRecord: { isActive: true, canUseFieldApp: true },
          })
          .mockResolvedValueOnce({
            id: 'source-employee',
            user: { id: 'source-user' },
          }),
      },
      $transaction: jest.fn((callback: (client: typeof tx) => Promise<unknown>) =>
        callback(tx),
      ),
    };
    const service = new WorkTransfersService(
      prisma as never,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      { notifyMany: jest.fn().mockResolvedValue(undefined), notifyCustomerOfTechnicians: jest.fn().mockResolvedValue(undefined) } as never,
    );

    await service.reassign(
      {
        workOrderId: 'work-order-1',
        fromEmployeeId: 'source-employee',
        toEmployeeId: 'target-employee',
        reason: 'Technician cannot take the job',
      },
      {
        id: 'manager-user',
        email: 'manager@example.test',
        role: Role.MANAGER,
        isActive: true,
        companyId: 'company-1',
      },
    );

    expect(prisma.workAssignment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          employeeId: 'source-employee',
          status: { in: expect.arrayContaining([WorkAssignmentStatus.ASSIGNED]) },
        }),
      }),
    );
    expect(tx.workAssignment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          employeeId: 'target-employee',
          status: WorkAssignmentStatus.ASSIGNED,
          acceptedAt: null,
        }),
      }),
    );
  });

  it('creates a manager-pending transfer without requiring a typed reason', async () => {
    const transfer = {
      id: 'transfer-1',
      workOrderId: 'work-order-1',
      fromEmployeeId: 'source-employee',
      toEmployeeId: 'target-employee',
      status: WorkTransferStatus.PENDING,
    };
    const prisma = {
      workOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'work-order-1',
          workOrderNumber: 'WO-1',
          status: WorkOrderStatus.ASSIGNED,
          manager: null,
        }),
      },
      workAssignment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'assignment-1',
          workOrderId: 'work-order-1',
          employeeId: 'source-employee',
          status: WorkAssignmentStatus.ACCEPTED,
        }),
        count: jest.fn().mockResolvedValue(0),
      },
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'target-employee',
          user: { id: 'target-user', isActive: true },
          designationRecord: {
            id: 'designation-1',
            name: 'Field Technician',
            isActive: true,
            canUseFieldApp: true,
          },
        }),
      },
      workTransfer: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(transfer),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const notifications = { notifyMany: jest.fn().mockResolvedValue(undefined), notifyCustomerOfTechnicians: jest.fn().mockResolvedValue(undefined) };
    const service = new WorkTransfersService(prisma as never, audit as never, notifications as never);
    const actor = {
      id: 'source-user',
      email: 'source@example.test',
      role: Role.EMPLOYEE,
      isActive: true,
      employeeId: 'source-employee',
    };

    const response = await service.request(
      {
        workOrderId: 'work-order-1',
        toEmployeeId: 'target-employee',
        reason: '',
      },
      actor,
    );

    expect(response).toBe(transfer);
    expect(prisma.employee.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'target-employee' } }),
    );
    expect(prisma.workAssignment.count).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ employeeId: 'target-employee' }) }),
    );
    expect(prisma.workTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workOrderId: 'work-order-1',
          fromEmployeeId: 'source-employee',
          toEmployeeId: 'target-employee',
          reason: 'Technician unavailable',
          status: WorkTransferStatus.PENDING,
        }),
      }),
    );
  });

  it('stores an unassigned request for the manager to reassign', async () => {
    const transfer = {
      id: 'transfer-2',
      workOrderId: 'work-order-1',
      fromEmployeeId: 'source-employee',
      toEmployeeId: null,
      status: WorkTransferStatus.PENDING,
    };
    const prisma = {
      workOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'work-order-1',
          workOrderNumber: 'WO-1',
          companyId: 'company-1',
          status: WorkOrderStatus.ASSIGNED,
          manager: null,
        }),
      },
      workAssignment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'assignment-1',
          workOrderId: 'work-order-1',
          employeeId: 'source-employee',
          status: WorkAssignmentStatus.ASSIGNED,
        }),
      },
      employee: { findUnique: jest.fn() },
      workTransfer: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(transfer),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new WorkTransfersService(
      prisma as never,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      { notifyMany: jest.fn().mockResolvedValue(undefined), notifyCustomerOfTechnicians: jest.fn().mockResolvedValue(undefined) } as never,
    );

    await service.request(
      {
        workOrderId: 'work-order-1',
        reason: 'Technician unavailable because of an emergency',
      },
      {
        id: 'source-user',
        email: 'source@example.test',
        role: Role.EMPLOYEE,
        isActive: true,
        companyId: 'company-1',
        employeeId: 'source-employee',
      },
    );

    expect(prisma.employee.findUnique).not.toHaveBeenCalled();
    expect(prisma.workTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          toEmployeeId: null,
          status: WorkTransferStatus.PENDING,
        }),
      }),
    );
  });

  it('approves an unassigned request using the manager-selected employee', async () => {
    const transfer = {
      id: 'transfer-3',
      workOrderId: 'work-order-1',
      fromEmployeeId: 'source-employee',
      toEmployeeId: null,
      status: WorkTransferStatus.PENDING,
      note: null,
      workOrder: { id: 'work-order-1', companyId: 'company-1', workOrderNumber: 'WO-1' },
      fromEmployee: { user: { id: 'source-user' } },
      toEmployee: null,
    };
    const approved = { ...transfer, toEmployeeId: 'target-employee', status: WorkTransferStatus.APPROVED };
    const prisma = {
      workTransfer: {
        findUnique: jest.fn().mockResolvedValue(transfer),
        update: jest.fn().mockResolvedValue(approved),
      },
      employee: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'target-employee',
          user: { id: 'target-user' },
        }),
      },
      workAssignment: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'assignment-1' })
          .mockResolvedValueOnce(null),
        update: jest.fn().mockResolvedValue(undefined),
      },
      $transaction: jest.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
    };
    const service = new WorkTransfersService(
      prisma as never,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      { notifyMany: jest.fn().mockResolvedValue(undefined), notifyCustomerOfTechnicians: jest.fn().mockResolvedValue(undefined) } as never,
    );

    await service.decide(
      'transfer-3',
      {
        decision: WorkTransferStatus.APPROVED,
        toEmployeeId: 'target-employee',
      },
      {
        id: 'manager-user',
        email: 'manager@example.test',
        role: Role.MANAGER,
        isActive: true,
        companyId: 'company-1',
      },
    );

    expect(prisma.employee.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'target-employee' }),
      }),
    );
    expect(prisma.workTransfer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ toEmployeeId: 'target-employee' }),
      }),
    );
    expect(prisma.workAssignment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ employeeId: 'target-employee' }),
      }),
    );
  });

  it('rejects a transfer request when the target technician is busy', async () => {
    const prisma = {
      workOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'work-order-1',
          workOrderNumber: 'WO-1',
          status: WorkOrderStatus.ASSIGNED,
          companyId: 'company-1',
          manager: null,
        }),
      },
      workAssignment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'assignment-1',
          workOrderId: 'work-order-1',
          employeeId: 'source-employee',
          status: WorkAssignmentStatus.ACCEPTED,
        }),
        count: jest.fn().mockResolvedValue(1),
      },
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'target-employee',
          companyId: 'company-1',
          user: { id: 'target-user', isActive: true },
          designationRecord: { isActive: true, canUseFieldApp: true },
        }),
      },
      workTransfer: { findFirst: jest.fn(), create: jest.fn() },
      user: { findMany: jest.fn() },
    };
    const service = new WorkTransfersService(
      prisma as never,
      { log: jest.fn() } as never,
      { notifyMany: jest.fn(), notifyCustomerOfTechnicians: jest.fn() } as never,
    );

    await expect(service.request(
      {
        workOrderId: 'work-order-1',
        toEmployeeId: 'target-employee',
        reason: 'I am unable to complete this assignment',
      },
      {
        id: 'source-user',
        email: 'source@example.test',
        role: Role.EMPLOYEE,
        isActive: true,
        companyId: 'company-1',
        employeeId: 'source-employee',
      },
    )).rejects.toThrow('Target employee is not available');
    expect(prisma.workTransfer.create).not.toHaveBeenCalled();
  });
});
import { describe, expect, it, jest } from '@jest/globals';
