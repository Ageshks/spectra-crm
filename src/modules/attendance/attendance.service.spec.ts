import { AttendanceStatus, Role } from '@prisma/client';
import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceService } from './attendance.service';

describe('AttendanceService check-in status', () => {
  it('does not mark a check-in late based on office start time', async () => {
    jest.useFakeTimers();
    // 09:10 IST — inside the morning check-in window.
    jest.setSystemTime(new Date('2026-11-18T03:40:00.000Z'));
    const record = {
      id: 'attendance-1',
      employeeId: 'employee-1',
      checkInTime: new Date('2026-11-18T03:40:00.000Z'),
      status: AttendanceStatus.PRESENT,
    };
    const prisma = {
      attendance: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(record),
      },
    };
    const service = new AttendanceService(
      prisma as never,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      { getBoolean: jest.fn().mockResolvedValue(false) } as never,
      { isWorkingDate: jest.fn().mockResolvedValue(true) } as never,
    { notify: jest.fn().mockResolvedValue('n-1') } as never,
    );

    try {
      await service.checkIn({ latitude: 12.97, longitude: 77.59 }, {
        id: 'employee-user-1',
        email: 'employee@example.test',
        role: Role.EMPLOYEE,
        isActive: true,
        companyId: 'company-1',
        employeeId: 'employee-1',
      });

      expect(prisma.attendance.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          status: AttendanceStatus.PRESENT,
          checkInLatitude: 12.97,
          checkInLongitude: 77.59,
        }),
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  const actor = {
    id: 'employee-user-1',
    email: 'employee@example.test',
    role: Role.EMPLOYEE,
    isActive: true,
    companyId: 'company-1',
    employeeId: 'employee-1',
  };

  const serviceWith = (prisma: unknown) => new AttendanceService(
    prisma as never,
    { log: jest.fn().mockResolvedValue(undefined) } as never,
    {
      getBoolean: jest.fn().mockResolvedValue(false),
      getNumber: jest.fn().mockResolvedValue(240),
    } as never,
    { isWorkingDate: jest.fn().mockResolvedValue(true) } as never,
    { notify: jest.fn().mockResolvedValue('n-1') } as never,
  );

  it.each([
    ['08:59 IST', '2026-11-18T03:29:00.000Z'],
    ['09:31 IST', '2026-11-18T04:01:00.000Z'],
    ['13:29 IST', '2026-11-18T07:59:00.000Z'],
    ['14:16 IST', '2026-11-18T08:46:00.000Z'],
  ])('rejects check-in outside the windows (%s)', async (_label, instant) => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(instant));
    const prisma = { attendance: { findUnique: jest.fn(), create: jest.fn() } };
    try {
      await expect(serviceWith(prisma).checkIn({}, actor)).rejects.toThrow('Check-in is closed');
      expect(prisma.attendance.create).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('accepts check-in in the afternoon window (14:15 IST)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-18T08:45:30.000Z'));
    const prisma = {
      attendance: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'a-1' }),
      },
    };
    try {
      await serviceWith(prisma).checkIn({ latitude: 12.97, longitude: 77.59 }, actor);
      expect(prisma.attendance.create).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['no location', {}],
    ['only latitude', { latitude: 12.97 }],
    ['out-of-range latitude', { latitude: 120, longitude: 77.59 }],
  ])('requires a valid location to check in (%s)', async (_label, dto) => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-18T03:40:00.000Z')); // 09:10 IST, window open
    const prisma = { attendance: { findUnique: jest.fn(), create: jest.fn() } };
    try {
      await expect(serviceWith(prisma).checkIn(dto as never, actor)).rejects.toThrow('location is required to check in');
      expect(prisma.attendance.create).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('closeAttendance forceStatus overrides the hours-based status', async () => {
    const prisma = {
      attendance: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'a-1' }),
      },
    };
    await serviceWith(prisma).closeAttendance(
      { id: 'a-1', checkInTime: new Date('2026-11-18T03:30:00.000Z'), status: AttendanceStatus.PRESENT },
      new Date('2026-11-18T12:00:00.000Z'), // full day 09:00–17:30
      'company-1',
      undefined,
      AttendanceStatus.HALF_DAY,
    );
    expect(prisma.attendance.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: AttendanceStatus.HALF_DAY,
        workingMinutes: 510,
        checkOutLatitude: null,
        checkOutLongitude: null,
      }),
    }));
  });

  it('requires a location to check out', async () => {
    const prisma = { attendance: { findUnique: jest.fn() } };
    await expect(serviceWith(prisma).checkOut({}, actor)).rejects.toThrow('location is required');
    expect(prisma.attendance.findUnique).not.toHaveBeenCalled();
  });

  it('counts only regular time up to 17:30 and stores the check-out location', async () => {
    const checkInTime = new Date('2026-11-18T03:35:00.000Z'); // 09:05 IST
    const prisma = {
      attendance: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'a-1' }),
      },
    };
    // 18:10 IST — later than the end of regular time.
    await serviceWith(prisma).closeAttendance(
      { id: 'a-1', checkInTime, status: AttendanceStatus.PRESENT },
      new Date('2026-11-18T12:40:00.000Z'),
      'company-1',
      { latitude: 12.5, longitude: 75.1 },
    );
    expect(prisma.attendance.updateMany).toHaveBeenCalledWith({
      where: { id: 'a-1', checkOutTime: null },
      data: {
        checkOutTime: new Date('2026-11-18T12:00:00.000Z'),
        checkOutLatitude: 12.5,
        checkOutLongitude: 75.1,
        checkOutLocationSource: 'DEVICE',
        checkOutLocationAt: new Date('2026-11-18T12:00:00.000Z'),
        workingMinutes: 505,
        status: AttendanceStatus.PRESENT,
      },
    });
  });

  it('uses the newest last known location for an automatic check-out', async () => {
    const checkInTime = new Date('2026-11-18T03:35:00.000Z'); // 09:05 IST
    const prisma = {
      attendance: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn()
          .mockResolvedValueOnce({
            checkInTime,
            checkInLatitude: 12.0,
            checkInLongitude: 75.0,
            lastLatitude: 12.3,
            lastLongitude: 75.3,
            lastLocationAt: new Date('2026-11-18T10:00:00.000Z'), // 15:30 IST
            employee: { userId: 'employee-user-1' },
            manager: null,
          })
          .mockResolvedValueOnce({ id: 'a-1' }),
      },
      serviceReportLocation: {
        // A later report location wins over the app's last report.
        findFirst: jest.fn().mockResolvedValue({
          latitude: '12.400000',
          longitude: '75.400000',
          capturedAt: new Date('2026-11-18T11:00:00.000Z'), // 16:30 IST
          recordedAt: new Date('2026-11-18T11:01:00.000Z'),
        }),
      },
    };
    await serviceWith(prisma).closeAttendance(
      { id: 'a-1', checkInTime, status: AttendanceStatus.PRESENT },
      new Date('2026-11-18T12:00:00.000Z'),
      'company-1',
    );
    expect(prisma.attendance.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        checkOutLatitude: 12.4,
        checkOutLongitude: 75.4,
        checkOutLocationSource: 'LAST_KNOWN',
        checkOutLocationAt: new Date('2026-11-18T11:00:00.000Z'),
      }),
    }));
  });

  it('stores the app location report on the open attendance', async () => {
    const prisma = { attendance: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    await expect(serviceWith(prisma).reportLocation({ latitude: 12.5, longitude: 75.1 }, actor))
      .resolves.toEqual({ recorded: true });
    expect(prisma.attendance.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ employeeId: 'employee-1', checkOutTime: null }),
      data: expect.objectContaining({ lastLatitude: 12.5, lastLongitude: 75.1 }),
    }));
  });
});
