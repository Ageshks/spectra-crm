import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { DevicePlatform, NotificationType } from '@prisma/client';
import { PaginationDto } from '../../../common/dto/pagination.dto';

export class RegisterDeviceDto {
  /** FCM registration token, or a browser PushSubscription as JSON (WEB). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;

  @IsIn(Object.values(DevicePlatform))
  platform!: DevicePlatform;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  deviceName?: string;
}

export class ListNotificationsDto extends PaginationDto {
  @IsOptional()
  @IsIn(Object.values(NotificationType))
  type?: NotificationType;

  @IsOptional()
  isRead?: boolean;
}

export class RemoveDeviceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;
}
