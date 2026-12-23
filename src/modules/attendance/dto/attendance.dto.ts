import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsLatitude,
  IsLongitude,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
} from 'class-validator';
import { AttendanceStatus } from '@prisma/client';
import { PaginationDto } from '../../../common/dto/pagination.dto';

export class CheckInDto {
  @IsOptional()
  @Type(() => Number)
  @IsLatitude()
  latitude?: number;

  @IsOptional()
  @Type(() => Number)
  @IsLongitude()
  longitude?: number;
}

export class CheckOutDto extends CheckInDto {
  /**
   * The phone's location is turned off. With no coordinates, the check-out is
   * accepted and the day is marked absent; without this flag a check-out with
   * no location is refused.
   */
  @IsOptional()
  @IsBoolean()
  locationOff?: boolean;
}

export class RegularizeAttendanceDto {
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @IsOptional()
  @IsUUID()
  managerId?: string;

  @IsDateString()
  date!: string;

  @IsIn(Object.values(AttendanceStatus))
  status!: AttendanceStatus;
}

export class ListAttendanceDto extends PaginationDto {
  @IsOptional()
  @IsString()
  employeeId?: string;

  @IsOptional()
  @IsString()
  managerId?: string;

  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @IsOptional()
  @IsDateString()
  dateTo?: string;

  @IsOptional()
  @IsIn(Object.values(AttendanceStatus))
  status?: AttendanceStatus;

  /** `true`: a manager's own records only, instead of the whole company's. */
  @IsOptional()
  @IsIn(['true'])
  mine?: string;
}

export class MonthlyReportDto {
  /** Calendar month, YYYY-MM. */
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'month must be YYYY-MM' })
  month!: string;

  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @IsOptional()
  @IsUUID()
  managerId?: string;
}

/** The phone's answer to an end-of-day live location request (no login needed). */
export class LiveLocationDto {
  @IsUUID()
  attendanceId!: string;

  @Type(() => Number)
  @IsLatitude()
  latitude!: number;

  @Type(() => Number)
  @IsLongitude()
  longitude!: number;

  @Matches(/^\d{10,16}$/)
  expires!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{20,100}$/)
  signature!: string;
}
