import { Public } from '../../common/decorators/public.decorator';
import { Throttle } from '@nestjs/throttler';
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../../common/types/auth.types';
import { AttendanceService } from './attendance.service';
import { CheckInDto, CheckOutDto, ListAttendanceDto, LiveLocationDto, MonthlyReportDto, RegularizeAttendanceDto } from './dto/attendance.dto';

@ApiTags('attendance')
@ApiBearerAuth()
@Controller('attendance')
export class AttendanceController {
  constructor(private readonly attendance: AttendanceService) {}

  @Post('check-in')
  @HttpCode(200)
  @Roles(Role.EMPLOYEE, Role.MANAGER)
  @ApiOperation({ summary: 'Staff check-in (server timestamp, GPS when enabled)' })
  @ResponseMessage('Checked in')
  checkIn(@CurrentUser() user: AuthUser, @Body() dto: CheckInDto) {
    return this.attendance.checkIn(dto, user);
  }

  @Post('check-out')
  @HttpCode(200)
  @Roles(Role.EMPLOYEE, Role.MANAGER)
  @ApiOperation({ summary: 'Staff check-out (server-side duration)' })
  @ResponseMessage('Checked out')
  checkOut(@CurrentUser() user: AuthUser, @Body() dto: CheckOutDto) {
    return this.attendance.checkOut(dto, user);
  }

  @Post('location')
  @HttpCode(200)
  @Roles(Role.EMPLOYEE, Role.MANAGER)
  @ApiOperation({ summary: 'Report the current location while checked in (used for automatic check-out)' })
  @ResponseMessage('Location recorded')
  reportLocation(@CurrentUser() user: AuthUser, @Body() dto: CheckInDto) {
    return this.attendance.reportLocation(dto, user);
  }

  @Public()
  @Post('live-location')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: "The phone's live location, answering the end-of-day request (signed, no login)" })
  @ResponseMessage('Location recorded')
  reportLiveLocation(@Body() dto: LiveLocationDto) {
    return this.attendance.reportLiveLocation(dto);
  }

  @Get('today')
  @Roles(Role.EMPLOYEE, Role.MANAGER)
  @ApiOperation({ summary: "Today's attendance record for the current staff member" })
  @ResponseMessage('Attendance retrieved')
  today(@CurrentUser() user: AuthUser) {
    return this.attendance.today(user);
  }

  @Get('check-in-window')
  @Roles(Role.EMPLOYEE, Role.MANAGER, Role.ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'Whether check-in is open now (09:00–09:30, 13:30–14:15, plus an approved early start)' })
  @ResponseMessage('Check-in window retrieved')
  checkInWindow(@CurrentUser() user: AuthUser) {
    return this.attendance.checkInWindow(user);
  }

  @Get('monthly-report')
  @Roles(Role.EMPLOYEE, Role.MANAGER, Role.ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'Monthly attendance with approved overtime applied to shortfalls' })
  @ResponseMessage('Monthly report retrieved')
  monthlyReport(@CurrentUser() user: AuthUser, @Query() query: MonthlyReportDto) {
    return this.attendance.monthlyReport(query, user);
  }

  @Get()
  @Roles(Role.EMPLOYEE, Role.MANAGER, Role.ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'List attendance records (employees see only their own)' })
  @ResponseMessage('Attendance retrieved')
  list(@CurrentUser() user: AuthUser, @Query() query: ListAttendanceDto) {
    return this.attendance.list(query, user);
  }

  @Patch('regularize')
  @Roles(Role.ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'Create or correct a staff attendance status' })
  @ResponseMessage('Attendance regularized')
  regularize(@CurrentUser() user: AuthUser, @Body() dto: RegularizeAttendanceDto) {
    return this.attendance.regularize(dto, user);
  }

  @Get(':id')
  @Roles(Role.EMPLOYEE, Role.MANAGER, Role.ADMIN, Role.SUPER_ADMIN)
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({ summary: 'Get an attendance record' })
  @ResponseMessage('Attendance retrieved')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.attendance.getById(id, user);
  }
}
