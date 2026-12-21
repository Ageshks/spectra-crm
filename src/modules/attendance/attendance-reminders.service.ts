import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { LeaveStatus, NotificationType, Role } from '@prisma/client';
import { todayDateString } from '../../common/utils/date.util';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { isTempStaff } from './attendance-policy';
import { WorkingCalendarService } from '../working-calendar/working-calendar.service';

interface PendingStaff {
  userId: string;
  name: string;
  companyId: string;
  /** Temp staff check in at any time from 9:00 to 17:30. */
  tempStaff: boolean;
}

/**
 * Attendance notifications that run on a schedule (IST):
 * * 09:00 and 13:30 — staff who have not checked in are told the window is open.
 * * 09:31 — company admins get the list of staff who missed the morning window.
 * Non-working days (working calendar) and staff on approved leave are skipped.
 */
@Injectable()
export class AttendanceRemindersService {
  private readonly logger = new Logger(AttendanceRemindersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly workingCalendar: WorkingCalendarService,
  ) {}

  /** Active employees/managers with no check-in today, on working days only. */
  async staffNotCheckedIn(now: Date = new Date()): Promise<PendingStaff[]> {
    const today = todayDateString(now);
    const day = new Date(`${today}T00:00:00.000Z`);
    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        companyId: { not: null },
        OR: [
          {
            role: Role.EMPLOYEE,
            employee: {
              is: {
                attendances: { none: { date: day, checkInTime: { not: null } } },
                leaves: { none: { status: LeaveStatus.APPROVED, startDate: { lte: day }, endDate: { gte: day } } },
              },
            },
          },
          {
            role: Role.MANAGER,
            manager: { is: { attendances: { none: { date: day, checkInTime: { not: null } } } } },
          },
        ],
      },
      select: {
        id: true, firstName: true, lastName: true, companyId: true, role: true,
        employee: { select: { employeeNo: true, designation: true, designationRecord: { select: { name: true } } } },
      },
    });
    const workingByCompany = new Map<string, boolean>();
    const result: PendingStaff[] = [];
    for (const user of users) {
      const companyId = user.companyId!;
      if (!workingByCompany.has(companyId)) {
        workingByCompany.set(companyId, await this.workingCalendar.isWorkingDate(today, companyId));
      }
      if (!workingByCompany.get(companyId)) continue;
      const tempStaff = user.role === Role.EMPLOYEE && isTempStaff(
        user.employee && { ...user.employee, designationName: user.employee.designationRecord?.name },
      );
      result.push({ userId: user.id, name: `${user.firstName} ${user.lastName}`.trim(), companyId, tempStaff });
    }
    return result;
  }

  @Cron('0 9 * * *', { name: 'attendance-morning-window-open', timeZone: 'Asia/Kolkata' })
  async morningWindowOpen(): Promise<void> {
    await this.remind('Check-in is open', 'Morning check-in is open until 9:30 AM. Open the app to check in.', {
      tempStaff: 'Check-in is open until 5:30 PM. Open the app to check in.',
    });
  }

  @Cron('30 13 * * *', { name: 'attendance-afternoon-window-open', timeZone: 'Asia/Kolkata' })
  async afternoonWindowOpen(): Promise<void> {
    // Temp staff already know they can check in until 5:30 PM.
    await this.remind(
      'Afternoon check-in is open',
      'You have not checked in today. Afternoon check-in is open until 2:15 PM.',
      { tempStaff: null },
    );
  }

  /** Right after the morning window closes, tell admins who has not checked in. */
  @Cron('31 9 * * *', { name: 'attendance-missed-morning-summary', timeZone: 'Asia/Kolkata' })
  async missedMorningSummary(): Promise<void> {
    try {
      // Temp staff can still check in until 5:30 PM, so they have not missed anything.
      const pending = (await this.staffNotCheckedIn()).filter((staff) => !staff.tempStaff);
      const byCompany = new Map<string, string[]>();
      for (const staff of pending) {
        byCompany.set(staff.companyId, [...(byCompany.get(staff.companyId) ?? []), staff.name]);
      }
      const today = todayDateString();
      for (const [companyId, names] of byCompany) {
        const listed = names.slice(0, 8).join(', ');
        const more = names.length > 8 ? ` and ${names.length - 8} more` : '';
        await this.notifications.notifyCompanyRoles(companyId, [Role.ADMIN], {
          title: `${names.length} staff not checked in`,
          message: `Morning check-in closed at 9:30 AM. Not checked in: ${listed}${more}. They can still check in 1:30–2:15 PM.`,
          type: NotificationType.ATTENDANCE_EXCEPTION,
          referenceType: 'attendance',
          referenceId: today,
        });
      }
    } catch (error) {
      this.logger.error(`Missed check-in summary failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** options.tempStaff: their message, or null to skip temp staff. */
  private async remind(title: string, message: string, options: { tempStaff?: string | null } = {}): Promise<void> {
    try {
      const pending = await this.staffNotCheckedIn();
      for (const staff of pending) {
        const text = staff.tempStaff && options.tempStaff !== undefined ? options.tempStaff : message;
        if (text === null) continue;
        await this.notifications.notify({
          userId: staff.userId,
          title,
          message: text,
          type: NotificationType.ATTENDANCE_REMINDER,
          referenceType: 'attendance',
        });
      }
    } catch (error) {
      this.logger.error(`Check-in reminder failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
