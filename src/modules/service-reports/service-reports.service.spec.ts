import { describe, expect, it, jest } from '@jest/globals';
import { ForbiddenException } from '@nestjs/common';
import { Role, WorkOrderStatus } from '@prisma/client';
import { normalizePdfText, ServiceReportsService } from './service-reports.service';

describe('ServiceReportsService assignment ownership', () => {
  it('replaces unsupported PDF glyphs without rendering replacement question marks', () => {
    expect(normalizePdfText('Pump – café… ✓ location')).toBe(
      'Pump - cafe... location',
    );
  });

  const actor = {
    id: 'staff-user-id',
    email: 'staff@example.test',
    role: Role.EMPLOYEE,
    isActive: true,
    // Deliberately stale to ensure the database user/employee relation is authoritative.
    employeeId: 'stale-employee-id',
  };

  const setup = (assigned = true) => {
    const prisma = {
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 'actual-employee-id' }) },
      workAssignment: { findFirst: jest.fn().mockResolvedValue(assigned ? { id: 'assignment-id' } : null) },
      workOrder: { findUnique: jest.fn().mockResolvedValue({ id: 'work-order-id', status: WorkOrderStatus.COMPLETED }) },
      serviceReport: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'report-id', employeeId: 'actual-employee-id' }),
      },
      workPhoto: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const sequences = { next: jest.fn().mockResolvedValue('RPT-1') };
    const notifications = {};
    const bookings = {};
    const statusService = {};
    const service = new ServiceReportsService(
      prisma as never,
      audit as never,
      sequences as never,
      notifications as never,
      bookings as never,
      statusService as never,
    );
    return { prisma, service };
  };

  it('derives the employee profile from the authenticated user before checking an assignment', async () => {
    const { prisma, service } = setup();
    const report = await service.create({ workOrderId: 'work-order-id' } as never, actor) as { photos: unknown[] };

    expect(prisma.employee.findUnique).toHaveBeenCalledWith({
      where: { userId: actor.id },
      select: { id: true },
    });
    expect(prisma.workAssignment.findFirst).toHaveBeenCalledWith({
      where: { workOrderId: 'work-order-id', employeeId: 'actual-employee-id' },
    });
    expect(prisma.serviceReport.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ employeeId: 'actual-employee-id' }),
    }));
    expect(prisma.workPhoto.updateMany).toHaveBeenCalledWith({
      where: { workOrderId: 'work-order-id', serviceReportId: null },
      data: { serviceReportId: 'report-id' },
    });
    expect(report.photos).toEqual([]);
  });

  it('keeps assignment enforcement when the employee has no matching work assignment', async () => {
    const { prisma, service } = setup(false);
    await expect(service.create({ workOrderId: 'work-order-id' } as never, actor))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.serviceReport.create).not.toHaveBeenCalled();
  });
});

describe('ServiceReportsService with teammates on the job', () => {
  const actor = { id: 'arya', email: 'a@example.test', role: Role.EMPLOYEE, isActive: true };
  const member = (employeeId: string, status: string) => ({
    id: `assignment-${employeeId}`,
    employeeId,
    status,
    employee: { user: { id: `user-${employeeId}`, firstName: employeeId, lastName: 'T' } },
  });

  const setup = (
    assignments: ReturnType<typeof member>[],
    { cancelled, existing = null }: { cancelled?: number; existing?: unknown } = {},
  ) => {
    const prisma = {
      employee: { findUnique: jest.fn(async () => ({ id: 'Arya' })) },
      customer: { findUnique: jest.fn(async () => ({ userId: 'customer-user' })) },
      workAssignment: {
        findFirst: jest.fn(async () => ({ id: 'assignment-Arya' })),
        findMany: jest.fn(async () => assignments),
        updateMany: jest.fn(async (args: { where: { id: { in: string[] } } }) => ({
          count: cancelled ?? args.where.id.in.length,
        })),
      },
      workOrder: {
        findUnique: jest.fn(async () => ({
          id: 'wo', workOrderNumber: 'WO-1', customerId: 'c', status: WorkOrderStatus.IN_PROGRESS,
        })),
      },
      serviceReport: {
        findUnique: jest.fn(async () => existing),
        create: jest.fn(async () => ({ id: 'report-id' })),
      },
      workPhoto: { updateMany: jest.fn(async () => ({ count: 0 })), findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async (run: (tx: unknown) => unknown) => run(prisma)),
    } as any;
    const notifications = { notify: jest.fn(async () => 'n'), notifyMany: jest.fn(async () => undefined) };
    const statusService = { applyWithExisting: jest.fn(async () => undefined) };
    const service = new ServiceReportsService(
      prisma,
      { log: jest.fn(async () => undefined) } as never,
      { next: jest.fn(async () => 'RPT-1') } as never,
      notifications as never,
      {} as never,
      statusService as never,
      {} as never,
    );
    return { prisma, notifications, statusService, create: () => service.create({ workOrderId: 'wo' } as never, actor) };
  };

  it.each(['ASSIGNED', 'ACCEPTED'])('takes a teammate who is only %s off the job and creates the report', async (status) => {
    const t = setup([member('Arya', 'COMPLETED'), member('Melvin', status)]);
    await t.create();
    expect(t.prisma.workAssignment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: { in: ['assignment-Melvin'] } }),
      data: { status: 'CANCELLED' },
    }));
    expect(t.statusService.applyWithExisting).toHaveBeenCalledWith(
      'wo', 'IN_PROGRESS', 'COMPLETED', expect.anything(), expect.anything(),
    );
    expect(t.notifications.notifyMany).toHaveBeenCalledWith([expect.objectContaining({ userId: 'user-Melvin' })]);
    expect(t.prisma.serviceReport.create).toHaveBeenCalled();
  });

  const expectUntouched = (t: ReturnType<typeof setup>) => {
    expect(t.statusService.applyWithExisting).not.toHaveBeenCalled();
    expect(t.prisma.serviceReport.create).not.toHaveBeenCalled();
  };

  it('names a teammate who is still working and changes nothing', async () => {
    const t = setup([member('Arya', 'COMPLETED'), member('Melvin', 'IN_PROGRESS'), member('Sabin', 'ASSIGNED')]);
    await expect(t.create()).rejects.toThrow('Melvin T started this job');
    expect(t.prisma.workAssignment.updateMany).not.toHaveBeenCalled();
    expectUntouched(t);
  });

  it('refuses when the reporter has not finished their own part', async () => {
    const t = setup([member('Arya', 'ACCEPTED'), member('Melvin', 'COMPLETED')]);
    await expect(t.create()).rejects.toThrow('Complete your work');
    expectUntouched(t);
  });

  it('stops when a teammate starts at the same moment', async () => {
    const t = setup([member('Arya', 'COMPLETED'), member('Melvin', 'ACCEPTED')], { cancelled: 0 });
    await expect(t.create()).rejects.toThrow('try again');
    expectUntouched(t);
  });

  it('does not touch the team when a report already exists', async () => {
    const t = setup([member('Arya', 'COMPLETED'), member('Melvin', 'ASSIGNED')], { existing: { reportNumber: 'RPT-0' } });
    await expect(t.create()).rejects.toThrow('already exists');
    expect(t.prisma.workAssignment.updateMany).not.toHaveBeenCalled();
    expectUntouched(t);
  });
});
