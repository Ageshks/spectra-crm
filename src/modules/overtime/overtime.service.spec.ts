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
      update: jest.fn().mockResolvedValue({}),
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
    approvedEarlyStart: jest.fn().mockResolvedValue(null),
    liveLocationTicket: jest.fn((attendanceId: string) => ({ type: 'LIVE_LOCATION_REQUEST', attendanceId, expires: '1', signature: 'sig' })),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const notifications = {
    notify: jest.fn().mockResolvedValue(undefined),
    notifyCompanyRoles: jest.fn().mockResolvedValue(undefined),
    requestLiveLocation: jest.fn().mockResolvedValue(1),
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

  it('rejects admin-recorded overtime that starts inside regular time', async () => {
    const { service, actor } = setup(record);
    await expect(at('2026-11-13T12:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:00', endTime: '18:00', employeeId }, { ...actor, role: Role.ADMIN }),
    )).rejects.toThrow('starts at 5:30 PM');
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

  const openDay = (overtimes: unknown[]) => ({
    id: 'attendance-1', checkInTime, status: 'PRESENT', overtimes,
    employee: { userId: 'employee-user-1', companyId, assignments: [] },
  });

  it.each([
    ['10:30 IST', '2026-11-12T05:00:00.000Z'],
    ['17:30 IST', '2026-11-12T12:00:30.000Z'],
    ['17:45 IST', '2026-11-12T12:15:59.000Z'],
  ])('leaves today open for confirmation until 17:45 (%s)', async (_label, instant) => {
    const { service, prisma, attendance } = setup();
    prisma.attendance.findMany.mockResolvedValue([openDay([])] as never);
    await at(instant, () => service.autoCheckoutAfterStandardShift());
    expect(attendance.closeAttendance).not.toHaveBeenCalled();
  });

  describe('live location before the automatic check-out', () => {
    const live = (extra: Record<string, unknown>) => ({
      ...openDay([]), lastLocationAt: null, liveLocationRequests: 0, liveLocationRequestedAt: null, ...extra,
    });

    it('asks the phone for its live location at 17:30', async () => {
      const { service, prisma, notifications } = setup();
      prisma.attendance.findMany.mockResolvedValue([live({})] as never);
      await at('2026-11-12T12:00:20.000Z', () => service.autoCheckoutAfterStandardShift());
      expect(notifications.requestLiveLocation).toHaveBeenCalledWith('employee-user-1', expect.objectContaining({ type: 'LIVE_LOCATION_REQUEST', attendanceId: 'attendance-1' }));
      expect(prisma.attendance.update).toHaveBeenCalledWith({
        where: { id: 'attendance-1' },
        data: { liveLocationRequests: 1, liveLocationRequestedAt: new Date('2026-11-12T12:00:20.000Z') },
      });
    });

    it.each([
      ['before 17:30', '2026-11-12T11:58:00.000Z', {}],
      ['two minutes after the first request', '2026-11-12T12:02:00.000Z', { liveLocationRequests: 1, liveLocationRequestedAt: new Date('2026-11-12T12:00:00.000Z') }],
      ['after three requests', '2026-11-12T12:14:00.000Z', { liveLocationRequests: 3, liveLocationRequestedAt: new Date('2026-11-12T12:10:00.000Z') }],
      ['once a live location came in', '2026-11-12T12:06:00.000Z', { lastLocationAt: new Date('2026-11-12T12:00:30.000Z'), liveLocationRequests: 1, liveLocationRequestedAt: new Date('2026-11-12T12:00:00.000Z') }],
    ])('does not ask again %s', async (_label, instant, extra) => {
      const { service, prisma, notifications } = setup();
      prisma.attendance.findMany.mockResolvedValue([live(extra)] as never);
      await at(instant, () => service.autoCheckoutAfterStandardShift());
      expect(notifications.requestLiveLocation).not.toHaveBeenCalled();
    });

    it('asks again five minutes later when nothing came in', async () => {
      const { service, prisma, notifications } = setup();
      prisma.attendance.findMany.mockResolvedValue([
        live({ liveLocationRequests: 1, liveLocationRequestedAt: new Date('2026-11-12T12:00:00.000Z') }),
      ] as never);
      await at('2026-11-12T12:05:10.000Z', () => service.autoCheckoutAfterStandardShift());
      expect(notifications.requestLiveLocation).toHaveBeenCalledTimes(1);
      expect(prisma.attendance.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ liveLocationRequests: 2 }),
      }));
    });

    it('tells staff when the day became a half day without a live location', async () => {
      const { service, prisma, attendance, notifications } = setup();
      attendance.closeAttendance.mockResolvedValue({ id: 'attendance-1', checkOutLocationSource: 'NOT_CAPTURED' } as never);
      prisma.attendance.findMany.mockResolvedValue([live({})] as never);
      await at('2026-11-12T12:16:30.000Z', () => service.autoCheckoutAfterStandardShift());
      expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('marked Half Day'),
      }));
    });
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

  it('always starts staff overtime when the day ends (17:30), whatever start the app sends', async () => {
    const { service, prisma, actor } = setup(record);
    await at('2026-11-12T12:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, endTime: '19:30' }, actor));
    expect(prisma.overtime.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ startTime: '17:30:00', durationMinutes: 120 }),
    }));
    prisma.overtime.create.mockClear();
    await at('2026-11-12T12:00:00.000Z', () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '18:00', endTime: '19:30' }, actor));
    expect(prisma.overtime.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ startTime: '17:30:00', durationMinutes: 120 }),
    }));
  });

  // Checked in at 10:00 IST → 7 h 30 min worked, 1 h short.
  const shortDay = {
    id: 'ot-1', date: day, startTime: '17:30:00', durationMinutes: 150, status: 'PENDING',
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

describe('OvertimeService on an early day (approved 7:00 start)', () => {
  const early = {
    id: 'attendance-1', employeeId, date: day, shiftStartMinutes: 7 * 60,
    checkInTime: new Date('2026-11-12T01:35:00.000Z'), // 07:05 IST
    checkOutTime: null, workingMinutes: null,
  };

  it.each([
    ['3:14 PM', '2026-11-12T09:44:00.000Z', false],
    ['3:15 PM', '2026-11-12T09:45:00.000Z', true],
    ['3:45 PM', '2026-11-12T10:15:59.000Z', true],
    ['3:46 PM', '2026-11-12T10:16:00.000Z', false],
    ['5:30 PM', '2026-11-12T12:00:00.000Z', false],
  ])('opens the apply window 3:15–3:45 PM (%s)', async (_label, instant, open) => {
    const { service, prisma, actor } = setup(early);
    const attempt = at(instant, () =>
      service.request({ date: '2026-11-12', breakMinutes: 0, startTime: '17:30', endTime: '17:00' }, actor));
    if (open) await attempt;
    else await expect(attempt).rejects.toThrow('between 3:15 PM and 3:45 PM');
    if (open) {
      expect(prisma.overtime.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ startTime: '15:30:00', endTime: '17:00:00', durationMinutes: 90 }),
      }));
    }
  });

  it('reports the early window and start in eligibility', async () => {
    const { service, actor } = setup(early);
    const result = await at('2026-11-12T09:50:00.000Z', () => service.eligibilityToday(actor)) as Record<string, unknown>;
    expect(result).toMatchObject({ canApply: true, earliestStartTime: '15:30', shiftStart: '07:00' });
    expect(result.eligibleAt).toEqual(new Date('2026-11-12T09:45:00.000Z'));
  });

  it('closes an early day after 3:45 PM, recorded at 3:30 PM', async () => {
    const { service, prisma, attendance } = setup();
    prisma.attendance.findMany.mockResolvedValue([{
      ...early, status: 'PRESENT', overtimes: [],
      employee: { userId: 'employee-user-1', companyId, assignments: [] },
    }] as never);
    await at('2026-11-12T10:15:30.000Z', () => service.autoCheckoutAfterStandardShift());
    expect(attendance.closeAttendance).not.toHaveBeenCalled();
    await at('2026-11-12T10:16:00.000Z', () => service.autoCheckoutAfterStandardShift());
    expect(attendance.closeAttendance).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'attendance-1' }), new Date('2026-11-12T10:00:00.000Z'), companyId,
    );
  });

  it('sends the ten-minute and confirm-check-out reminders at 3:20 and 3:30 PM', async () => {
    const { service, prisma, notifications } = setup();
    prisma.attendance.findMany.mockResolvedValue([{
      id: 'attendance-1', shiftStartMinutes: 7 * 60,
      employee: { userId: 'employee-user-1', assignments: [{ id: 'a-1' }] }, manager: null,
    }] as never);
    await at('2026-11-12T11:50:00.000Z', () => service.remindBeforeOvertimeEligibility()); // 17:20: not theirs
    expect(notifications.notify).not.toHaveBeenCalled();
    await at('2026-11-12T09:50:00.000Z', () => service.remindBeforeOvertimeEligibility()); // 15:20
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      type: 'OVERTIME_REMINDER', message: expect.stringContaining('ends in 10 minutes (3:30 PM)'),
    }));
    notifications.notify.mockClear();
    await at('2026-11-12T10:00:00.000Z', () => service.askToConfirmCheckout()); // 15:30
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Confirm your check-out', message: expect.stringContaining('before 3:45 PM'),
    }));
  });
});
