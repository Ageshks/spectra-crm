import { EarlyStartStatus } from '@prisma/client';
import { IsDateString, IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { PaginationDto } from '../../../common/dto/pagination.dto';

export class CreateEarlyStartDto {
  /** The working day, YYYY-MM-DD. */
  @IsDateString()
  date!: string;

  /** Local start time, HH:mm, any time before 09:00 (checked by the service). */
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'startTime must be HH:mm' })
  startTime!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class EarlyStartDecisionDto {
  @IsIn([EarlyStartStatus.APPROVED, EarlyStartStatus.REJECTED])
  decision!: 'APPROVED' | 'REJECTED';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ListEarlyStartsDto extends PaginationDto {
  @IsOptional()
  @IsIn(Object.values(EarlyStartStatus))
  status?: EarlyStartStatus;

  /** Managers: only their own requests. */
  @IsOptional()
  @IsIn(['true', 'false'])
  mine?: 'true' | 'false';

  /** Only requests on or after this date (YYYY-MM-DD). */
  @IsOptional()
  @IsDateString()
  dateFrom?: string;
}
