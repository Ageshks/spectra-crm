import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AttendanceStatus, LeaveStatus, Role } from '@prisma/client';
import { todayDateString } from '../../common/utils/date.util';
import { PrismaService } from '../../database/prisma.service';
import { WorkingCalendarService } from '../working-calendar/working-calendar.service';
import {
  atLocalMinutes,
  CHECK_IN_CLOSES_FOR_THE_DAY_MINUTES,
  isTempStaff,
  TEMP_STAFF_CHECK_IN_WINDOW,
} from './attendance-policy';

/** all: everyone (backfills); regular: all but temp staff; temp: temp staff only. */
export type AbsenceGroup = 'all' | 'regular' | 'temp';

export interface AbsenceResult {
  date: string;
  employees: number;
  managers: number;
}

/**
 * Marks staff ABSENT on a working day when they never checked in and are not
 * on approved leave, so the admin attendance page and dashboard count them.
 *
 * Runs at 3:01 PM IST, once the last check-in of the day has closed (the
 * afternoon window closes at 2:15 PM and a special check-in at 3:00 PM),
 * and at 5:31 PM for temp staff, who can check in until 5:30 PM. Staff
 * created after that time are not counted for the day. An existing
 * attendance row of any status (leave, a regularized day…) is never touched.
 * An admin can still change an Absent day with "Regularize attendance".
 */
@Injectable()
export class AttendanceAbsencesService {
  private readonly logger = new Logger(AttendanceAbsencesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly workingCalendar: WorkingCalendarService,
  ) {}

  @Cron('1 15 * * *', { name: 'attendance-mark-absent', timeZone: 'Asia/Kolkata' })
  async markToday(): Promise<void> {
    await this.run('regular');
  }

  @Cron('31 17 * * *', { name: 'attendance-mark-absent-temp-staff', timeZone: 'Asia/Kolkata' })
  async markTempStaffToday(): Promise<void> {
    await this.run('temp');
  }

  private async run(group: AbsenceGroup): Promise<void> {
    try {
      const result = await this.markAbsent(todayDateString(), group);
      if (result.employees || result.managers) {
        this.logger.log(`Marked absent on ${result.date}: ${result.employees} staff, ${result.managers} managers`);
      }
    } catch (error) {
      this.logger.error(`Marking absences failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Marks the absences of one day (YYYY-MM-DD). Safe to run more than once. */
  async markAbsent(date: string, group: AbsenceGroup = 'all'): Promise<AbsenceResult> {
    const day = new Date(`${date}T00:00:00.000Z`);
    // Noon UTC is the same calendar day in IST, so the cut-off lands on `date`.
    // A staff member counts for the day if created before their check-in closed.
    const closes = group === 'regular' ? CHECK_IN_CLOSES_FOR_THE_DAY_MINUTES : TEMP_STAFF_CHECK_IN_WINDOW.end;
    const createdBefore = atLocalMinutes(new Date(day.getTime() + 12 * 3_600_000), closes + 1);
    const regularCutOff = atLocalMinutes(new Date(day.getTime() + 12 * 3_600_000), CHECK_IN_CLOSES_FOR_THE_DAY_MINUTES + 1);
    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        companyId: { not: null },
        createdAt: { lt: createdBefore },
        OR: [
          {
            role: Role.EMPLOYEE,
            employee: {
              is: {
                attendances: { none: { date: day } },
                leaves: { none: { status: LeaveStatus.APPROVED, startDate: { lte: day }, endDate: { gte: day } } },
              },
            },
          },
          { role: Role.MANAGER, manager: { is: { attendances: { none: { date: day } } } } },
        ],
      },
      select: {
        role: true,
        companyId: true,
        createdAt: true,
        employee: { select: { id: true, employeeNo: true, designation: true, designationRecord: { select: { name: true } } } },
        manager: { select: { id: true } },
      },
    });
    const working = new Map<string, boolean>();
    const employeeIds: string[] = [];
    const managerIds: string[] = [];
    for (const user of users) {
      const companyId = user.companyId!;
      if (!working.has(companyId)) working.set(companyId, await this.workingCalendar.isWorkingDate(date, companyId));
      if (!working.get(companyId)) continue;
      const temp = user.role === Role.EMPLOYEE && isTempStaff(
        user.employee && { ...user.employee, designationName: user.employee.designationRecord?.name },
      );
      if (group === 'regular' && temp) continue;
      if (group === 'temp' && !temp) continue;
      // Everyone else must have been created before the regular cut-off.
      if (!temp && user.createdAt >= regularCutOff) continue;
      if (user.role === Role.EMPLOYEE && user.employee) employeeIds.push(user.employee.id);
      if (user.role === Role.MANAGER && user.manager) managerIds.push(user.manager.id);
    }
    const [employees, managers] = await this.prisma.$transaction([
      this.prisma.attendance.createMany({
        data: employeeIds.map((employeeId) => ({ employeeId, date: day, status: AttendanceStatus.ABSENT })),
        skipDuplicates: true,
      }),
      this.prisma.attendance.createMany({
        data: managerIds.map((managerId) => ({ managerId, date: day, status: AttendanceStatus.ABSENT })),
        skipDuplicates: true,
      }),
    ]);
    return { date, employees: employees.count, managers: managers.count };
  }
}
