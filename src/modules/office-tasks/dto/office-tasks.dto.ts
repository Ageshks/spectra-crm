import { IsDateString, IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class CreateOfficeTaskDto {
  @IsString()
  @MinLength(1)
  @MaxLength(180)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @IsUUID()
  assigneeId!: string;

  @IsOptional()
  @IsUUID()
  companyId?: string;

  @IsOptional()
  @IsDateString()
  dueDate?: string;
}

export class UpdateOfficeTaskStatusDto {
  @IsIn(['STARTED', 'IN_PROGRESS', 'COMPLETED'])
  status!: 'STARTED' | 'IN_PROGRESS' | 'COMPLETED';
}
