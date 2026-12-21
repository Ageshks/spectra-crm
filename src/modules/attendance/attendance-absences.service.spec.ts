import { AttendanceStatus, Role } from '@prisma/client';
import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceAbsencesService } from './attendance-absences.service';

const setup = (users: unknown[], working = true) => {
  const prisma = {
    user: { findMany: jest.fn().mockResolvedValue(users as never) },
    attendance: { createMany: jest.fn((args: { data: unknown[] }) => ({ count: args.data.length })) },
    $transaction: jest.fn((calls: unknown[]) => Promise.all(calls)),
  };
  const calendar = { isWorkingDate: jest.fn().mockResolvedValue(working as never) };
  return { prisma, calendar, service: new AttendanceAbsencesService(prisma as never, calendar as never) };
};

describe('AttendanceAbsencesService', () => {
  it('marks staff and managers with no attendance absent on a working day', async () => {
    const { prisma, service } = setup([
      { role: Role.EMPLOYEE, companyId: 'c-1', employee: { id: 'e-1' }, manager: null },
      { role: Role.MANAGER, companyId: 'c-1', employee: { id: 'e-9' }, manager: { id: 'm-1' } },
    ]);
    const result = await service.markAbsent('2026-12-22');
    const day = new Date('2026-12-22T00:00:00.000Z');
    expect(result).toEqual({ date: '2026-12-22', employees: 1, managers: 1 });
    expect(prisma.attendance.createMany).toHaveBeenCalledWith({
      data: [{ employeeId: 'e-1', date: day, status: AttendanceStatus.ABSENT }], skipDuplicates: true,
    });
    expect(prisma.attendance.createMany).toHaveBeenCalledWith({
      data: [{ managerId: 'm-1', date: day, status: AttendanceStatus.ABSENT }], skipDuplicates: true,
    });
  });

  it('only counts staff with no row that day, not on leave, created before 3:01 PM', async () => {
    const { prisma, service } = setup([]);
    await service.markAbsent('2026-12-22');
    await service.markAbsent('2026-12-22', 'regular');
    const where = (prisma.user.findMany.mock.calls[1][0] as { where: Record<string, unknown> }).where;
    expect(where.createdAt).toEqual({ lt: new Date('2026-12-22T09:31:00.000Z') }); // 15:01 IST
    expect(JSON.stringify(where)).toContain('"attendances":{"none":{"date":"2026-12-22T00:00:00.000Z"}}');
    expect(JSON.stringify(where)).toContain('"leaves":{"none"');
  });

  it('marks temp staff only in the 5:31 PM run, and others only in the 3:01 PM run', async () => {
    const users = [
      { role: Role.EMPLOYEE, companyId: 'c-1', createdAt: new Date('2026-12-01'), employee: { id: 'e-1', employeeNo: 'SGPLEMP1', designation: 'Field Technician', designationRecord: { name: 'Field Technician' } }, manager: null },
      { role: Role.EMPLOYEE, companyId: 'c-1', createdAt: new Date('2026-12-01'), employee: { id: 'e-t', employeeNo: 'SGPLTEMP2026000004', designation: 'Temp Staff', designationRecord: { name: 'Temp Staff' } }, manager: null },
    ];
    const regular = setup(users);
    expect(await regular.service.markAbsent('2026-12-22', 'regular')).toMatchObject({ employees: 1 });
    expect(regular.prisma.attendance.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ employeeId: 'e-1' })] }));
    const temp = setup(users);
    expect(await temp.service.markAbsent('2026-12-22', 'temp')).toMatchObject({ employees: 1 });
    expect(temp.prisma.attendance.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ employeeId: 'e-t' })] }));
    const where = (temp.prisma.user.findMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
    expect(where.createdAt).toEqual({ lt: new Date('2026-12-22T12:01:00.000Z') }); // 17:31 IST
  });

  it('marks nobody on a non-working day', async () => {
    const { prisma, service } = setup([{ role: Role.EMPLOYEE, companyId: 'c-1', employee: { id: 'e-1' }, manager: null }], false);
    expect(await service.markAbsent('2026-12-25')).toEqual({ date: '2026-12-25', employees: 0, managers: 0 });
    expect(prisma.attendance.createMany).toHaveBeenCalledWith({ data: [], skipDuplicates: true });
  });
});
