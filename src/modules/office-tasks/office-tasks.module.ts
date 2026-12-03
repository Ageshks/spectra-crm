import { Module } from '@nestjs/common';
import { OfficeTasksController } from './office-tasks.controller';
import { OfficeTasksService } from './office-tasks.service';

@Module({
  controllers: [OfficeTasksController],
  providers: [OfficeTasksService],
})
export class OfficeTasksModule {}
