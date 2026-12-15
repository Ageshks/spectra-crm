import { Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { OvertimeStatus } from '@prisma/client';
import { PaginationDto } from '../../../common/dto/pagination.dto';

export class CreateOvertimeDto {
  @IsOptional()
  @IsString()
  employeeId?: string;

  @IsDateString()
  date!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([0, 60], { message: 'breakMinutes must be 0 or 60' })
  breakMinutes = 60;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  /** Overtime always starts at 17:30; optional, and no other value is accepted. */
  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'startTime must be HH:mm' })
  startTime?: string;

  /** Overtime end, HH:mm in local time; after 17:30 and before midnight. */
  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'endTime must be HH:mm' })
  endTime?: string;

  /** Legacy app versions: minutes of overtime starting at 17:30. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(720)
  requestedMinutes?: number;
}

export class OvertimeDecisionDto {
  @IsIn(Object.values([OvertimeStatus.APPROVED, OvertimeStatus.REJECTED]) as OvertimeStatus[])
  decision!: OvertimeStatus;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class RecordOvertimePaymentDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  paymentReference?: string;
}

export class ListOvertimeDto extends PaginationDto {
  @IsOptional()
  @IsString()
  employeeId?: string;

  @IsOptional()
  @IsIn(Object.values(OvertimeStatus))
  status?: OvertimeStatus;

  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @IsOptional()
  @IsDateString()
  dateTo?: string;

  /** `true`: a manager's own records only, instead of the whole company's. */
  @IsOptional()
  @IsIn(['true'])
  mine?: string;
}
