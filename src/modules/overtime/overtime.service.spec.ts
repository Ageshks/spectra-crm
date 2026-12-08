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
      create: jest.fn().mockResolvedValue({ id: 'overtime-1', employee: { user: { firstName: 'Asha', lastName: 'K' } } }),
    },
    notification: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const attendance = {
    resolveEmployeeId: jest.fn().mockResolvedValue(employeeId),
    resolveManagerId: jest.fn().mockResolvedValue('manager-1'),
    closeAttendance: jest.fn().mockResolvedValue({ id: 'attendance-1' }),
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
    await at('2026-11-12T14:00:00.000Z', () => // 19:30 IST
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
    await at('2026-11-12T13:00:00.000Z', () =>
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

  it('rejects requests before 17:30', async () => {
    const { service, prisma, actor } = setup(record);
    await expect(at('2026-11-12T11:59:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:30', endTime: '18:00' }, actor),
    )).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.overtime.create).not.toHaveBeenCalled();
  });

  it('rejects overtime that starts inside regular time', async () => {
    const { service, actor } = setup(record);
    await expect(at('2026-11-12T14:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:00', endTime: '18:00' }, actor),
    )).rejects.toThrow('5:30 PM');
  });

  it('rejects requests without in-progress or late-completed work', async () => {
    const { service, prisma, actor } = setup(record);
    prisma.workAssignment.findFirst.mockResolvedValue(null);
    await expect(at('2026-11-12T14:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:30', endTime: '18:30' }, actor),
    )).rejects.toThrow('work in progress');
  });

  it('auto checks out open attendance at 17:30 of its day', async () => {
    const { service, prisma, attendance, notifications } = setup();
    prisma.attendance.findMany.mockResolvedValue([{
      id: 'attendance-1',
      checkInTime,
      status: 'PRESENT',
      employee: { userId: 'employee-user-1', companyId, assignments: [] },
    }]);
    await at('2026-11-12T12:00:30.000Z', () => service.autoCheckoutAfterStandardShift());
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
    }));
  });

  it('only closes earlier days before 17:30', async () => {
    const { service, prisma } = setup();
    await at('2026-11-12T10:00:00.000Z', () => service.autoCheckoutAfterStandardShift());
    expect(prisma.attendance.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ date: { lt: day } }),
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
});
