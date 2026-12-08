import { Module } from '@nestjs/common';
import { WorkingCalendarModule } from '../working-calendar/working-calendar.module';
import { AttendanceController } from './attendance.controller';
import { AttendanceRemindersService } from './attendance-reminders.service';
import { AttendanceService } from './attendance.service';

@Module({
  imports: [WorkingCalendarModule],
  controllers: [AttendanceController],
  providers: [AttendanceService, AttendanceRemindersService],
  exports: [AttendanceService],
})
export class AttendanceModule {}
