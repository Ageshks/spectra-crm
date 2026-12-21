import { EarlyStartStatus, Role } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EarlyStartsService } from './early-starts.service';

const actor = {
  id: 'user-1', email: 'staff@example.test', role: Role.EMPLOYEE, isActive: true,
  companyId: 'company-1', employeeId: 'employee-1',
};

const record = (overrides: Record<string, unknown> = {}) => ({
  id: 'req-1', companyId: 'company-1', employeeId: 'employee-1', managerId: null,
  date: new Date('2026-12-22T00:00:00.000Z'), endDate: new Date('2026-12-26T00:00:00.000Z'),
  startTime: null, reason: 'Site visit', status: EarlyStartStatus.PENDING,
  decidedById: null, decidedAt: null, decisionNote: null, createdAt: new Date(), updatedAt: new Date(),
  employee: { id: 'employee-1', employeeNo: 'SGPLEMP1', user: { id: 'user-1', firstName: 'Asha', lastName: 'K' } },
  manager: null, decidedBy: null,
  ...overrides,
});

const setup = (options: { overlapping?: unknown; working?: boolean; leaves?: unknown[] } = {}) => {
  const prisma = {
    attendance: { findFirst: jest.fn().mockResolvedValue(null as never) },
    leave: { findMany: jest.fn().mockResolvedValue((options.leaves ?? []) as never) },
    earlyStartRequest: {
      findFirst: jest.fn().mockResolvedValue((options.overlapping ?? null) as never),
      create: jest.fn((args: { data: Record<string, unknown> }) => Promise.resolve(record(args.data))),
      findUnique: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
      findUniqueOrThrow: jest.fn(),
    },
  };
  const notifications = { notifyCompanyRoles: jest.fn(), notify: jest.fn() };
  const service = new EarlyStartsService(
    prisma as never,
    { log: jest.fn() } as never,
    { resolveEmployeeId: jest.fn().mockResolvedValue('employee-1' as never) } as never,
    notifications as never,
    { isWorkingDate: jest.fn().mockResolvedValue((options.working ?? true) as never) } as never,
  );
  return { prisma, notifications, service };
};

describe('EarlyStartsService special check-in over dates', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-21T06:00:00.000Z')); // Mon 11:30 IST
  });
  afterEach(() => jest.useRealTimers());

  it('creates a request for a range of dates with no start time', async () => {
    const { prisma, notifications, service } = setup();
    const result = await service.create({ date: '2026-12-22', endDate: '2026-12-26', reason: 'Site visit' }, actor) as Record<string, unknown>;
    expect(prisma.earlyStartRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        date: new Date('2026-12-22T00:00:00.000Z'),
        endDate: new Date('2026-12-26T00:00:00.000Z'),
        startTime: null,
      }),
    }));
    expect(result).toMatchObject({ date: '2026-12-22', endDate: '2026-12-26', dayCount: 5, anyTime: true, checkInUntil: '3:00 PM' });
    expect(notifications.notifyCompanyRoles).toHaveBeenCalledWith('company-1', [Role.ADMIN], expect.objectContaining({
      message: expect.stringContaining('special check-in on Tue, 22 Dec – Sat, 26 Dec'),
    }), ['user-1']);
  });

  it('still accepts the single-day early start of older apps', async () => {
    const { prisma, service } = setup();
    const result = await service.create({ date: '2026-12-22', startTime: '07:00' }, actor) as Record<string, unknown>;
    expect(prisma.earlyStartRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ endDate: new Date('2026-12-22T00:00:00.000Z'), startTime: '07:00' }),
    }));
    expect(result).toMatchObject({ anyTime: false, checkInFrom: '7:00 AM', dayEnds: '3:30 PM' });
  });

  it.each([
    ['End before From', { date: '2026-12-24', endDate: '2026-12-22' }, 'End date must be on or after'],
    ['a past From date', { date: '2026-12-20', endDate: '2026-12-22' }, 'Choose today or a later From date'],
    ['more than 31 days', { date: '2026-12-22', endDate: '2027-01-30' }, 'up to 31 days'],
    ['an early start at 9:00', { date: '2026-12-22', startTime: '09:00' }, 'before 9:00 AM'],
  ])('refuses %s', async (_label, dto, message) => {
    const { service } = setup();
    await expect(service.create(dto, actor)).rejects.toThrow(message);
  });

  it('refuses dates that overlap an open request', async () => {
    const { service } = setup({
      overlapping: { status: EarlyStartStatus.APPROVED, date: new Date('2026-12-24T00:00:00.000Z'), endDate: new Date('2026-12-28T00:00:00.000Z') },
    });
    await expect(service.create({ date: '2026-12-22', endDate: '2026-12-26' }, actor)).rejects.toThrow('an approved special check-in');
  });

  it('refuses a range with no working day', async () => {
    const { service } = setup({ working: false });
    await expect(service.create({ date: '2026-12-22', endDate: '2026-12-23' }, actor)).rejects.toThrow('non-working day or approved leave');
  });

  it('refuses starting today after 3:00 PM', async () => {
    jest.setSystemTime(new Date('2026-12-21T09:40:00.000Z')); // 15:10 IST
    const { service } = setup();
    await expect(service.create({ date: '2026-12-21', endDate: '2026-12-23' }, actor)).rejects.toThrow('Start from tomorrow');
  });

  it('approves while the range can still be used and tells the staff member', async () => {
    const { prisma, notifications, service } = setup();
    prisma.earlyStartRequest.findUnique.mockResolvedValue(record() as never);
    prisma.earlyStartRequest.findUniqueOrThrow.mockResolvedValue(record({ status: EarlyStartStatus.APPROVED }) as never);
    await service.decide('req-1', { decision: 'APPROVED' }, { ...actor, role: Role.ADMIN });
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1',
      title: 'Special check-in approved',
      message: expect.stringContaining('check in at any time until 3:00 PM'),
    }));
  });

  it('cannot approve once the last day has passed', async () => {
    jest.setSystemTime(new Date('2026-12-26T09:31:00.000Z')); // Sat 15:01 IST, the last day
    const { prisma, service } = setup();
    prisma.earlyStartRequest.findUnique.mockResolvedValue(record() as never);
    await expect(service.decide('req-1', { decision: 'APPROVED' }, { ...actor, role: Role.ADMIN })).rejects.toThrow('already passed');
  });
});
