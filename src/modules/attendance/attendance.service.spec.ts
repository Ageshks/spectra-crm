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
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) },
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
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) }, attendance: { findUnique: jest.fn(), create: jest.fn() } };
    try {
      await expect(serviceWith(prisma).checkIn({}, actor)).rejects.toThrow('Check-in is closed');
      expect(prisma.attendance.create).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('on an approved special check-in day accepts 11:20 and starts the day then', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-18T05:50:00.000Z')); // 11:20 IST
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue({ startTime: null }) }, employee: { findUnique: jest.fn().mockResolvedValue(null) },
      attendance: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'a-1' }),
      },
    };
    try {
      await serviceWith(prisma).checkIn({ latitude: 12.97, longitude: 77.59 }, actor);
      expect(prisma.earlyStartRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          date: { lte: new Date('2026-11-18T00:00:00.000Z') },
          endDate: { gte: new Date('2026-11-18T00:00:00.000Z') },
        }),
      }));
      expect(prisma.attendance.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ shiftStartMinutes: 11 * 60 + 20 }),
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['temp staff at 4:30 PM are accepted', { employeeNo: 'SGPLTEMP2026000004', designation: 'Temp Staff', designationRecord: { name: 'Temp Staff' } }, true],
    ['regular staff at 4:30 PM are refused', { employeeNo: 'SGPLEMP2026000001', designation: 'Field Technician', designationRecord: { name: 'Field Technician' } }, false],
  ])('%s', async (_label, employee, accepted) => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-18T11:00:00.000Z')); // 16:30 IST
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) },
      employee: { findUnique: jest.fn().mockResolvedValue(employee) },
      attendance: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'a-1' }),
      },
    };
    try {
      const attempt = serviceWith(prisma).checkIn({ latitude: 12.97, longitude: 77.59 }, actor);
      if (accepted) {
        await attempt;
        expect(prisma.attendance.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ shiftStartMinutes: null }),
        }));
      } else {
        await expect(attempt).rejects.toThrow('Check-in is closed');
        expect(prisma.attendance.create).not.toHaveBeenCalled();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a special-day check-in after 3:00 PM', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-18T09:35:00.000Z')); // 15:05 IST
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue({ startTime: null }) }, employee: { findUnique: jest.fn().mockResolvedValue(null) },
      attendance: { findUnique: jest.fn(), create: jest.fn() },
    };
    try {
      await expect(serviceWith(prisma).checkIn({ latitude: 12.97, longitude: 77.59 }, actor))
        .rejects.toThrow('you can check in until 3:00 PM');
      expect(prisma.attendance.create).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('accepts check-in in the afternoon window (14:15 IST)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-18T08:45:30.000Z'));
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) },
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
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) }, attendance: { findUnique: jest.fn(), create: jest.fn() } };
    try {
      await expect(serviceWith(prisma).checkIn(dto as never, actor)).rejects.toThrow('location is required to check in');
      expect(prisma.attendance.create).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('requires a location to check out', async () => {
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) }, attendance: { findUnique: jest.fn() } };
    await expect(serviceWith(prisma).checkOut({}, actor)).rejects.toThrow('location is required');
    expect(prisma.attendance.findUnique).not.toHaveBeenCalled();
  });

  it('counts only regular time up to 17:30 and stores the check-out location', async () => {
    const checkInTime = new Date('2026-11-18T03:35:00.000Z'); // 09:05 IST
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) },
      overtime: { findFirst: jest.fn().mockResolvedValue(null) },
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
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) },
      overtime: { findFirst: jest.fn().mockResolvedValue(null) },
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
    const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) }, attendance: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    await expect(serviceWith(prisma).reportLocation({ latitude: 12.5, longitude: 75.1 }, actor))
      .resolves.toEqual({ recorded: true });
    expect(prisma.attendance.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ employeeId: 'employee-1', checkOutTime: null }),
      data: expect.objectContaining({ lastLatitude: 12.5, lastLongitude: 75.1 }),
    }));
  });

  describe('with overtime', () => {
    const checkInTime = new Date('2026-11-18T03:30:00.000Z'); // 09:00 IST
    const setup = (status: string, overtimeStatus = 'APPROVED') => {
      const open = {
        id: 'a-1', checkInTime, checkOutTime: null, status,
        overtimes: [{ durationMinutes: 120, workedMinutes: null, status: overtimeStatus, endTime: '19:30:00', approvedAt: null }],
      };
      const prisma = {
      earlyStartRequest: { findFirst: jest.fn().mockResolvedValue(null) }, employee: { findUnique: jest.fn().mockResolvedValue(null) },
        overtime: {
          findFirst: jest.fn(async () => (overtimeStatus === 'REJECTED' ? null : { id: 'ot-1', durationMinutes: 120 })),
          update: jest.fn(async () => ({})),
        },
        attendance: { updateMany: jest.fn(async () => ({ count: 1 })), findUnique: jest.fn(async () => open) },
      };
      return prisma;
    };
    const checkOutAt = async (prisma: unknown, instant: string) => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(instant));
      try {
        return await serviceWith(prisma).checkOut({ latitude: 12.5, longitude: 75.1 }, actor);
      } finally {
        jest.useRealTimers();
      }
    };

    it.each([
      ['18:30 IST, leaving early', '2026-11-18T13:00:00.000Z', 60],
      ['19:30 IST, on time', '2026-11-18T14:00:00.000Z', 120],
      ['19:40 IST, after the approved end', '2026-11-18T14:10:00.000Z', 120],
    ])('records the real check-out with location and the overtime worked (%s)', async (_l, instant, worked) => {
      const prisma = setup('PRESENT');
      await checkOutAt(prisma, instant);
      expect(prisma.attendance.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          checkOutTime: new Date(instant), checkOutLatitude: 12.5, checkOutLongitude: 75.1,
          checkOutLocationSource: 'DEVICE', workingMinutes: 510, status: 'PRESENT',
        }),
      }));
      expect(prisma.overtime.update).toHaveBeenCalledWith({ where: { id: 'ot-1' }, data: { workedMinutes: worked } });
    });

    it('does not let the 5:30 PM reminder end overtime by mistake', async () => {
      const prisma = setup('PRESENT', 'PENDING');
      await expect(checkOutAt(prisma, '2026-11-18T12:05:00.000Z')).rejects.toThrow('overtime until 7:30 PM');
      expect(prisma.attendance.updateMany).not.toHaveBeenCalled();
    });

    it('records 17:30 when the overtime was rejected', async () => {
      const prisma = setup('PRESENT', 'REJECTED');
      await checkOutAt(prisma, '2026-11-18T12:40:00.000Z');
      expect(prisma.attendance.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ checkOutTime: new Date('2026-11-18T12:00:00.000Z') }),
      }));
      expect(prisma.overtime.update).not.toHaveBeenCalled();
    });

    it('counts the full overtime for an automatic check-out', async () => {
      const prisma = setup('PRESENT');
      await serviceWith(prisma).closeAttendance(
        { id: 'a-1', checkInTime, status: AttendanceStatus.PRESENT }, new Date('2026-11-18T14:00:00.000Z'), 'company-1',
      );
      expect(prisma.attendance.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ checkOutTime: new Date('2026-11-18T14:00:00.000Z'), status: 'PRESENT' }),
      }));
      expect(prisma.overtime.update).not.toHaveBeenCalled();
    });
  });
});
