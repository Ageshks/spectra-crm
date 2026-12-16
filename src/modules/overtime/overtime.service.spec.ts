import { BadRequestException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { describe, expect, it, jest } from '@jest/globals';
import { OvertimeService } from './overtime.service';

const employeeId = 'employee-1';
const companyId = 'company-1';
const day = new Date('2026-11-12T00:00:00.000Z');
const checkInTime = new Date('2026-11-12T03:35:00.000Z'); // 09:05 IST

function setup(attendanceRecord: Record<string, unknown> | null = null) {
  const prisma = {
    employee: { findUnique: jest.fn().mockResolvedValue({ companyId }) },
    manager: { findUnique: jest.fn().mockResolvedValue({ companyId }) },
    workOrder: { findFirst: jest.fn().mockResolvedValue({ id: 'managed-work-order-1' }) },
    attendance: {
      findFirst: jest.fn().mockResolvedValue(attendanceRecord),
      findMany: jest.fn().mockResolvedValue([]),
    },
    workAssignment: {
      findFirst: jest.fn().mockResolvedValue({ id: 'assignment-1' }),
    },
    overtime: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn().mockResolvedValue(1),
      create: jest.fn().mockResolvedValue({ id: 'overtime-1', employee: { user: { firstName: 'Asha', lastName: 'K' } } }),
    },
    notification: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
  };
  const attendance = {
    resolveEmployeeId: jest.fn().mockResolvedValue(employeeId),
    resolveManagerId: jest.fn().mockResolvedValue('manager-1'),
    closeAttendance: jest.fn().mockResolvedValue({ id: 'attendance-1' }),
    reopenForOvertime: jest.fn().mockResolvedValue(undefined),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const notifications = {
    notify: jest.fn().mockResolvedValue(undefined),
    notifyCompanyRoles: jest.fn().mockResolvedValue(undefined),
  };
  const service = new OvertimeService(
    prisma as never,
    audit as never,
    attendance as never,
    notifications as never,
  );
  const actor = {
    id: 'employee-user-1',
    role: Role.EMPLOYEE,
    employeeId,
    companyId,
    email: 'employee@example.test',
    isActive: true,
  };
  return { service, prisma, attendance, notifications, actor };
}

const record = {
  id: 'attendance-1',
  employeeId,
  date: day,
  checkInTime,
  checkOutTime: new Date('2026-11-12T12:00:00.000Z'),
  workingMinutes: 505,
};

async function at<T>(instant: string, fn: () => Promise<T>): Promise<T> {
  jest.useFakeTimers();
  jest.setSystemTime(new Date(instant));
  try {
    return await fn();
  } finally {
    jest.useRealTimers();
  }
}

describe('OvertimeService', () => {
  it('records overtime from the submitted start and end time', async () => {
    const { service, prisma, actor } = setup(record);
    await at('2026-11-12T12:00:00.000Z', () => // 17:30 IST, inside the apply window
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:30', endTime: '19:15' }, actor));
    expect(prisma.overtime.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        startTime: '17:30:00',
        endTime: '19:15:00',
        durationMinutes: 105,
        breakMinutes: 0,
      }),
    }));
  });

  it('accepts legacy requestedMinutes as starting at 17:30 (manager)', async () => {
    const { service, prisma } = setup({ ...record, id: 'manager-attendance-1', employeeId: undefined, managerId: 'manager-1' });
    const actor = {
      id: 'manager-user-1', role: Role.MANAGER, managerId: 'manager-1', companyId,
      email: 'manager@example.test', isActive: true,
    };
    await at('2026-11-12T12:10:00.000Z', () => // 17:40 IST
      service.request({ date: '2026-11-12', breakMinutes: 0, requestedMinutes: 45 }, actor));
    expect(prisma.overtime.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        managerId: 'manager-1',
        startTime: '17:30:00',
        endTime: '18:15:00',
        durationMinutes: 45,
      }),
    }));
  });

  it.each([
    ['17:14 IST', '2026-11-12T11:44:00.000Z'],
    ['17:46 IST', '2026-11-12T12:16:00.000Z'],
    ['19:30 IST', '2026-11-12T14:00:00.000Z'],
  ])('rejects staff requests outside 17:15–17:45 (%s)', async (_label, instant) => {
    const { service, prisma, actor } = setup(record);
    await expect(at(instant, () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:30', endTime: '18:00' }, actor),
    )).rejects.toThrow('between 5:15 PM and 5:45 PM');
    expect(prisma.overtime.create).not.toHaveBeenCalled();
  });

  it.each([
    ['17:15 IST', '2026-11-12T11:45:00.000Z'],
    ['17:45 IST', '2026-11-12T12:15:59.000Z'],
  ])('accepts planned overtime at the window edge (%s) with a future end time', async (_label, instant) => {
    const { service, prisma, actor } = setup(record);
    await at(instant, () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:30', endTime: '20:00' }, actor));
    expect(prisma.overtime.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ startTime: '17:30:00', endTime: '20:00:00', durationMinutes: 150 }),
    }));
  });

  it('rejects staff requests for yesterday', async () => {
    const { service, prisma, actor } = setup(record);
    await expect(at('2026-11-13T12:00:00.000Z', () => // next day, 17:30 IST
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:30', endTime: '18:00' }, actor),
    )).rejects.toThrow('today only');
    expect(prisma.overtime.create).not.toHaveBeenCalled();
  });

  it('reports canApply only inside the apply window', async () => {
    const { service, actor } = setup(record);
    const inside = await at('2026-11-12T12:00:00.000Z', () => service.eligibilityToday(actor)) as { canApply: boolean };
    const after = await at('2026-11-12T12:16:00.000Z', () => service.eligibilityToday(actor)) as { canApply: boolean };
    expect(inside.canApply).toBe(true);
    expect(after.canApply).toBe(false);
  });

  it('rejects overtime that starts inside regular time', async () => {
    const { service, actor } = setup(record);
    await expect(at('2026-11-12T12:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:00', endTime: '18:00' }, actor),
    )).rejects.toThrow('5:30 PM');
  });

  it('rejects requests without in-progress or late-completed work', async () => {
    const { service, prisma, actor } = setup(record);
    prisma.workAssignment.findFirst.mockResolvedValue(null);
    await expect(at('2026-11-12T12:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:30', endTime: '18:30' }, actor),
    )).rejects.toThrow('work in progress');
  });

  it('after 17:45 auto checks out unconfirmed attendance at 17:30 without a half day', async () => {
    const { service, prisma, attendance, notifications } = setup();
    prisma.attendance.findMany.mockResolvedValue([{
      id: 'attendance-1',
      checkInTime,
      status: 'PRESENT',
      employee: { userId: 'employee-user-1', companyId, assignments: [] },
    }]);
    await at('2026-11-12T12:16:30.000Z', () => service.autoCheckoutAfterStandardShift()); // 17:46 IST
    expect(prisma.attendance.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ checkOutTime: null, date: { lte: day } }),
    }));
    expect(attendance.closeAttendance).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'attendance-1' }),
      new Date('2026-11-12T12:00:00.000Z'),
      companyId,
    );
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ATTENDANCE_AUTO_CHECKOUT',
      message: expect.not.stringContaining('half day'),
    }));
  });

  it.each([
    ['10:30 IST', '2026-11-12T05:00:00.000Z'],
    ['17:30 IST', '2026-11-12T12:00:30.000Z'],
    ['17:45 IST', '2026-11-12T12:15:59.000Z'],
  ])('leaves today open for confirmation until 17:45 (%s)', async (_label, instant) => {
    const { service, prisma } = setup();
    await at(instant, () => service.autoCheckoutAfterStandardShift());
    expect(prisma.attendance.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ date: { lt: day } }),
    }));
  });

  it('at 17:30 asks everyone still checked in to confirm check-out', async () => {
    const { service, prisma, notifications } = setup();
    prisma.attendance.findMany.mockResolvedValue([
      { id: 'attendance-1', employee: { userId: 'employee-user-1' }, manager: null },
      { id: 'attendance-2', employee: null, manager: { userId: 'manager-user-1' } },
    ]);
    await at('2026-11-12T12:00:00.000Z', () => service.askToConfirmCheckout());
    expect(prisma.attendance.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ date: day, checkOutTime: null }),
    }));
    expect(notifications.notify).toHaveBeenCalledTimes(2);
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'manager-user-1',
      type: 'ATTENDANCE_REMINDER',
      referenceType: 'attendance',
      message: expect.stringContaining('5:45 PM'),
    }));
  });

  it('sends the 17:20 reminder to staff with work in progress', async () => {
    const { service, prisma, notifications } = setup();
    prisma.attendance.findMany.mockResolvedValue([{
      id: 'attendance-1',
      employee: { userId: 'employee-user-1', assignments: [{ id: 'assignment-1' }] },
    }]);
    await at('2026-11-12T11:50:00.000Z', () => service.remindBeforeOvertimeEligibility());
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'employee-user-1',
      type: 'OVERTIME_REMINDER',
      referenceId: 'attendance-1',
    }));
  });

  it('defaults the start to 17:30 and rejects any other start time', async () => {
    const { service, prisma, actor } = setup(record);
    await at('2026-11-12T12:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, endTime: '19:30' }, actor));
    expect(prisma.overtime.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ startTime: '17:30:00', durationMinutes: 120 }),
    }));
    await expect(at('2026-11-12T12:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '18:00', endTime: '19:30' }, actor),
    )).rejects.toThrow('starts at 5:30 PM');
  });

  // Checked in at 10:00 IST → 7 h 30 min worked, 1 h short.
  const shortDay = {
    id: 'ot-1', date: day, durationMinutes: 150, status: 'PENDING',
    employee: { companyId, user: { id: 'employee-user-1' } },
    attendance: {
      checkInTime: new Date('2026-11-12T04:30:00.000Z'),
      checkOutTime: new Date('2026-11-12T12:00:00.000Z'),
      workingMinutes: 450,
    },
  };

  it('tells staff how approved overtime is split', async () => {
    const { service, prisma, notifications, actor } = setup();
    prisma.overtime.findUnique.mockResolvedValue(shortDay as never);
    prisma.overtime.update.mockResolvedValue({ ...shortDay, status: 'APPROVED' } as never);
    const result = await service.decide('ot-1', { decision: 'APPROVED' }, { ...actor, role: Role.ADMIN });
    expect(result).toMatchObject({ shortfallMinutes: 60, overtimeUsedForShortfall: 60, netOvertimeMinutes: 90 });
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('1h makes up the 8h 30m day and 1h 30m is overtime'),
    }));
  });

  it('counts nothing for rejected overtime', async () => {
    const { service, prisma, actor } = setup();
    prisma.overtime.findUnique.mockResolvedValue({ ...shortDay, status: 'REJECTED' } as never);
    expect(await service.getById('ot-1', { ...actor, role: Role.ADMIN }))
      .toMatchObject({ overtimeUsedForShortfall: 0, netOvertimeMinutes: 0 });
  });

  it('lists only a manager\'s own overtime when mine is set', async () => {
    const { service, prisma, actor } = setup();
    prisma.overtime.findMany.mockResolvedValue([shortDay] as never);
    await service.list({ mine: 'true' } as never, { ...actor, role: Role.MANAGER });
    expect(prisma.overtime.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ AND: expect.arrayContaining([{ managerId: 'manager-1' }]) }),
    }));
  });

  const openDay = (overtimes: unknown[]) => ({
    id: 'attendance-1', checkInTime, status: 'PRESENT', overtimes,
    employee: { userId: 'employee-user-1', companyId, assignments: [] },
  });
  const until1930 = (status: string, approvedAt: Date | null = null) => ({ status, endTime: '19:30:00', approvedAt });

  it.each([
    ['approved, 17:46', [until1930('APPROVED')], '2026-11-12T12:16:30.000Z', null],
    ['approved, 19:45', [until1930('APPROVED')], '2026-11-12T14:15:30.000Z', null],
    ['approved, 19:46', [until1930('APPROVED')], '2026-11-12T14:16:00.000Z', '2026-11-12T14:00:00.000Z'],
    ['pending, 17:46', [until1930('PENDING')], '2026-11-12T12:16:30.000Z', null],
    ['pending, 19:46', [until1930('PENDING')], '2026-11-12T14:16:00.000Z', '2026-11-12T14:00:00.000Z'],
    ['rejected at 18:00, 18:15', [until1930('REJECTED', new Date('2026-11-12T12:30:00.000Z'))], '2026-11-12T12:45:30.000Z', null],
    ['rejected at 18:00, 18:16', [until1930('REJECTED', new Date('2026-11-12T12:30:00.000Z'))], '2026-11-12T12:46:00.000Z', '2026-11-12T12:00:00.000Z'],
  ])('automatic check-out with overtime: %s', async (_label, overtimes, instant, expected) => {
    const { service, prisma, attendance } = setup();
    prisma.attendance.findMany.mockResolvedValue([openDay(overtimes)] as never);
    await at(instant, () => service.autoCheckoutAfterStandardShift());
    if (!expected) return expect(attendance.closeAttendance).not.toHaveBeenCalled();
    expect(attendance.closeAttendance).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'attendance-1' }), new Date(expected), companyId,
    );
  });

  it('reopens the day when overtime is requested after checking out, and says when to check out', async () => {
    const { service, attendance, notifications, actor } = setup(record);
    await at('2026-11-12T12:10:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, endTime: '19:30' }, actor));
    expect(attendance.reopenForOvertime).toHaveBeenCalledWith(record);
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: actor.id, message: expect.stringContaining('by 7:45 PM'),
    }));
  });

  it('does not reopen a day that ended before 17:30', async () => {
    const { service, attendance, actor } = setup({ ...record, checkOutTime: new Date('2026-11-12T08:00:00.000Z') });
    await at('2026-11-12T12:10:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, endTime: '19:30' }, actor));
    expect(attendance.reopenForOvertime).not.toHaveBeenCalled();
  });

  it('counts only the overtime worked when staff leave early', async () => {
    const { service, prisma, actor } = setup();
    prisma.overtime.findUnique.mockResolvedValue({ ...shortDay, status: 'APPROVED', workedMinutes: 90 } as never);
    expect(await service.getById('ot-1', { ...actor, role: Role.ADMIN }))
      .toMatchObject({ overtimeUsedForShortfall: 60, netOvertimeMinutes: 30 });
  });

  it('reminds staff to check out when overtime ends', async () => {
    const { service, prisma, notifications } = setup();
    prisma.overtime.findMany.mockResolvedValue([{
      ...until1930('APPROVED'), employee: { user: { id: 'employee-user-1' } }, attendance: { id: 'attendance-1', checkInTime },
    }] as never);
    await at('2026-11-12T14:00:00.000Z', () => service.remindOvertimeCheckout());
    expect(prisma.overtime.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ endTime: '19:30:00', date: day }),
    }));
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('by 7:45 PM') }));
  });
});
