import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../../common/types/auth.types';
import { CreateOfficeTaskDto, UpdateOfficeTaskStatusDto } from './dto/office-tasks.dto';
import { OfficeTasksService } from './office-tasks.service';

@ApiTags('office-tasks')
@ApiBearerAuth()
@Controller('office-tasks')
export class OfficeTasksController {
  constructor(private readonly tasks: OfficeTasksService) {}

  @Get()
  @Roles(Role.ADMIN, Role.MANAGER, Role.EMPLOYEE, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'List office tasks in the company or assigned to the current employee' })
  @ResponseMessage('Office tasks retrieved')
  list(@CurrentUser() actor: AuthUser) {
    return this.tasks.list(actor);
  }

  @Get('assignees')
  @Roles(Role.ADMIN, Role.MANAGER, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'List staff and managers available for office task assignment' })
  @ResponseMessage('Office task assignees retrieved')
  assignees(@CurrentUser() actor: AuthUser) {
    return this.tasks.assignees(actor);
  }

  @Post()
  @Roles(Role.ADMIN, Role.MANAGER, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'Create and assign an office task to staff or a manager' })
  @ResponseMessage('Office task assigned')
  create(@CurrentUser() actor: AuthUser, @Body() dto: CreateOfficeTaskDto) {
    return this.tasks.create(dto, actor);
  }

  @Patch(':id/status')
  @Roles(Role.ADMIN, Role.MANAGER, Role.EMPLOYEE, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'Move an office task to its next progress status' })
  @ResponseMessage('Office task status updated')
  updateStatus(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOfficeTaskStatusDto,
  ) {
    return this.tasks.updateStatus(id, dto.status, actor);
  }
}
