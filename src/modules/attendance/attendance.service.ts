import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AttendanceStatus, Prisma, Role } from '@prisma/client';
import { AuditService } from '../../common/audit/audit.module';
import { SETTING_KEYS } from '../../common/constants';
import { SettingsService } from '../../common/settings/settings.module';
import { AuthUser } from '../../common/types/auth.types';
import { todayDateString } from '../../common/utils/date.util';
import { isValidCoordinate } from '../../common/utils/geo.util';
import {
  normalizePagination,
  paginated,
  safeOrderBy,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import { WorkingCalendarService } from '../working-calendar/working-calendar.service';
import { CheckInDto, CheckOutDto, ListAttendanceDto, RegularizeAttendanceDto } from './dto/attendance.dto';

export const attendanceInclude = {
  employee: {
    select: {
      id: true,
      companyId: true,
      employeeNo: true,
      user: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  manager: {
    select: {
      id: true,
      companyId: true,
      title: true,
      user: { select: { id: true, firstName: true, lastName: true } },
    },
  },
} satisfies Prisma.AttendanceInclude;

type AttendanceRecord = Prisma.AttendanceGetPayload<{ include: typeof attendanceInclude }>;
type AttendanceResponse = AttendanceRecord & {
  employeeName: string | null;
  employeeNo: string | null;
};

const attendanceResponse = (record: AttendanceRecord | null): AttendanceResponse | null => {
  if (!record) return null;
  const user = record.employee?.user ?? record.manager?.user;
  const employeeName = user ? `${user.firstName} ${user.lastName}`.trim() : null;
  return {
    ...record,
    employeeName,
    employeeNo: record.employee?.employeeNo ?? null,
  };
};

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly workingCalendar: WorkingCalendarService,
  ) {}

  async resolveEmployeeId(actor: AuthUser): Promise<string> {
    if (actor.employeeId) return actor.employeeId;
    const employee = await this.prisma.employee.findUnique({
      where: { userId: actor.id },
      select: { id: true },
    });
    if (!employee) throw new ForbiddenException('Employee profile not found');
    return employee.id;
  }

  async resolveManagerId(actor: AuthUser): Promise<string> {
    if (actor.managerId) return actor.managerId;
    const manager = await this.prisma.manager.findUnique({
      where: { userId: actor.id },
      select: { id: true },
    });
    if (!manager) throw new ForbiddenException('Manager profile not found');
    return manager.id;
  }

  private async resolveStaff(actor: AuthUser): Promise<{ employeeId: string } | { managerId: string }> {
    if (actor.role === Role.EMPLOYEE) {
      return { employeeId: await this.resolveEmployeeId(actor) };
    }
    if (actor.role === Role.MANAGER) {
      return { managerId: await this.resolveManagerId(actor) };
    }
    throw new ForbiddenException('Staff profile not found');
  }

  async checkIn(dto: CheckInDto, actor: AuthUser): Promise<unknown> {
    const staff = await this.resolveStaff(actor);
    const now = new Date();
    if (!(await this.workingCalendar.isWorkingDate(todayDateString(now), actor.companyId))) {
      throw new BadRequestException('Today is marked as a non-working day in the working calendar');
    }
    const gpsEnabled = await this.settings.getBoolean(SETTING_KEYS.GPS_ATTENDANCE_ENABLED, false, actor.companyId);
    if (gpsEnabled && !isValidCoordinate(dto.latitude, dto.longitude)) {
      throw new BadRequestException('Valid latitude and longitude are required');
    }
    // Server timestamp — never trust client time.
    const today = new Date(todayDateString(now));
    const existing = await this.prisma.attendance.findUnique({
      where: 'employeeId' in staff
        ? { employeeId_date: { employeeId: staff.employeeId, date: today } }
        : { managerId_date: { managerId: staff.managerId, date: today } },
    });
    if (existing?.checkInTime) {
      throw new BadRequestException('You have already checked in today');
    }
    const base = {
      checkInTime: now,
      checkInLatitude: dto.latitude,
      checkInLongitude: dto.longitude,
      status: AttendanceStatus.PRESENT,
    };
    const record = existing
      ? await this.prisma.attendance.update({
        where: { id: existing.id }, data: base, include: attendanceInclude,
        })
      : await this.prisma.attendance.create({
          data: { ...staff, date: today, ...base }, include: attendanceInclude,
        });
    await this.audit.log({
      action: 'ATTENDANCE_CHECK_IN', module: 'attendance',
      entity: 'Attendance', entityId: record.id, userId: actor.id,
    });
    return attendanceResponse(record);
  }

  async checkOut(dto: CheckOutDto, actor: AuthUser): Promise<unknown> {
    const staff = await this.resolveStaff(actor);
    const gpsEnabled = await this.settings.getBoolean(SETTING_KEYS.GPS_ATTENDANCE_ENABLED, false, actor.companyId);
    if (gpsEnabled && !isValidCoordinate(dto.latitude, dto.longitude)) {
      throw new BadRequestException('Valid latitude and longitude are required');
    }
    const now = new Date();
    const today = new Date(todayDateString(now));
    const record = await this.prisma.attendance.findUnique({
      where: 'employeeId' in staff
        ? { employeeId_date: { employeeId: staff.employeeId, date: today } }
        : { managerId_date: { managerId: staff.managerId, date: today } },
    });
    if (!record?.checkInTime) {
      throw new BadRequestException('No active check-in found for today');
    }
    if (record.checkOutTime) {
      throw new BadRequestException('You have already checked out today');
    }
    if (now.getTime() < record.checkInTime.getTime()) {
      throw new BadRequestException('Check-out cannot be before check-in');
    }
    const workingMinutes = Math.floor((now.getTime() - record.checkInTime.getTime()) / 60000);
    const minHalfDay = await this.settings.getNumber(SETTING_KEYS.MIN_HALF_DAY_MINUTES, 240, actor.companyId);
    const status = workingMinutes < minHalfDay ? AttendanceStatus.HALF_DAY : record.status;
    const updated = await this.prisma.attendance.update({
      where: { id: record.id },
      data: {
        checkOutTime: now, checkOutLatitude: dto.latitude, checkOutLongitude: dto.longitude,
        workingMinutes, status,
      },
      include: attendanceInclude,
    });
    await this.audit.log({
      action: 'ATTENDANCE_CHECK_OUT', module: 'attendance',
      entity: 'Attendance', entityId: record.id, userId: actor.id,
      newValues: { workingMinutes } as unknown as Prisma.InputJsonValue,
    });
    return attendanceResponse(updated);
  }

  async today(actor: AuthUser): Promise<unknown> {
    const staff = await this.resolveStaff(actor);
    const today = new Date(todayDateString(new Date()));
    const record = await this.prisma.attendance.findUnique({
      where: 'employeeId' in staff
        ? { employeeId_date: { employeeId: staff.employeeId, date: today } }
        : { managerId_date: { managerId: staff.managerId, date: today } },
      include: attendanceInclude,
    });
    return attendanceResponse(record);
  }

  async regularize(dto: RegularizeAttendanceDto, actor: AuthUser): Promise<unknown> {
    if (!!dto.employeeId === !!dto.managerId) {
      throw new BadRequestException('Provide exactly one employeeId or managerId');
    }
    const owner = dto.employeeId
      ? { employeeId: dto.employeeId }
      : { managerId: dto.managerId! };
    const staffCompany = dto.employeeId
      ? await this.prisma.employee.findUnique({ where: { id: dto.employeeId }, select: { companyId: true } })
      : await this.prisma.manager.findUnique({ where: { id: dto.managerId! }, select: { companyId: true } });
    if (!staffCompany) throw new NotFoundException('Staff profile not found');
    if (actor.role !== Role.SUPER_ADMIN && staffCompany.companyId !== actor.companyId) {
      throw new ForbiddenException('Staff member is outside your company');
    }

    const date = new Date(`${dto.date.slice(0, 10)}T00:00:00.000Z`);
    const existing = await this.prisma.attendance.findUnique({
      where: dto.employeeId
        ? { employeeId_date: { employeeId: dto.employeeId, date } }
        : { managerId_date: { managerId: dto.managerId!, date } },
    });
    const record = existing
      ? await this.prisma.attendance.update({
          where: { id: existing.id }, data: { status: dto.status }, include: attendanceInclude,
        })
      : await this.prisma.attendance.create({
          data: { ...owner, date, status: dto.status }, include: attendanceInclude,
        });
    await this.audit.log({
      action: 'REGULARIZE_ATTENDANCE', module: 'attendance',
      entity: 'Attendance', entityId: record.id, userId: actor.id,
      oldValues: existing ? { status: existing.status } as Prisma.InputJsonValue : undefined,
      newValues: { status: dto.status, date: dto.date } as Prisma.InputJsonValue,
    });
    return attendanceResponse(record);
  }

  async list(query: ListAttendanceDto, actor: AuthUser) {
    const { skip, take, page, limit, sortBy, sortOrder } = normalizePagination(query);
    const and: Prisma.AttendanceWhereInput[] = [];
    if (actor.role === Role.EMPLOYEE) {
      and.push(await this.resolveStaff(actor));
    } else if (actor.role === Role.MANAGER) {
      const manager = await this.resolveStaff(actor);
      if (!('managerId' in manager)) throw new ForbiddenException('Manager profile not found');
      and.push({
        OR: [
          { manager: { companyId: actor.companyId ?? '__none__' } },
          { employee: { companyId: actor.companyId ?? '__none__' } },
        ],
      });
    } else {
      if (query.employeeId) and.push({ employeeId: query.employeeId });
      if (query.managerId) and.push({ managerId: query.managerId });
      if (actor.role !== Role.SUPER_ADMIN) {
        and.push({ OR: [{ employee: { companyId: actor.companyId ?? '__none__' } }, { manager: { companyId: actor.companyId ?? '__none__' } }] });
      }
    }
    if (query.status) and.push({ status: query.status });
    if (query.dateFrom || query.dateTo) {
      and.push({
        date: {
          ...(query.dateFrom ? { gte: new Date(query.dateFrom) } : {}),
          ...(query.dateTo ? { lte: new Date(query.dateTo) } : {}),
        },
      });
    }
    const where: Prisma.AttendanceWhereInput = and.length ? { AND: and } : {};
    const [items, total] = await this.prisma.$transaction([
      this.prisma.attendance.findMany({
        where, skip, take,
        orderBy: safeOrderBy(sortBy, sortOrder, ['date', 'createdAt', 'status']),
        include: attendanceInclude,
      }),
      this.prisma.attendance.count({ where }),
    ]);
    return paginated(items.map((record) => attendanceResponse(record)!), page, limit, total);
  }

  async getById(id: string, actor: AuthUser): Promise<unknown> {
    const record = await this.prisma.attendance.findUnique({ where: { id }, include: attendanceInclude });
    if (!record) throw new NotFoundException('Attendance record not found');
    if (actor.role === Role.EMPLOYEE) {
      const employeeId = await this.resolveEmployeeId(actor);
      if (record.employeeId !== employeeId) throw new ForbiddenException('You cannot access another staff attendance record');
    } else if (actor.role === Role.MANAGER) {
      if (record.employee?.companyId !== actor.companyId && record.manager?.companyId !== actor.companyId) {
        throw new ForbiddenException('Attendance is outside your company');
      }
    } else if (actor.role !== Role.SUPER_ADMIN && record.employee?.companyId !== actor.companyId && record.manager?.companyId !== actor.companyId) {
      throw new ForbiddenException('Attendance record is outside your company');
    }
    return attendanceResponse(record);
  }
}
