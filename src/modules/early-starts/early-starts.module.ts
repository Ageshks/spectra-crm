import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module';
import { WorkingCalendarModule } from '../working-calendar/working-calendar.module';
import { EarlyStartsController } from './early-starts.controller';
import { EarlyStartsService } from './early-starts.service';

@Module({
  imports: [AttendanceModule, WorkingCalendarModule],
  controllers: [EarlyStartsController],
  providers: [EarlyStartsService],
})
export class EarlyStartsModule {}
