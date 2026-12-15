import { Type } from 'class-transformer';
import {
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

export class CheckOutDto extends CheckInDto {}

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
