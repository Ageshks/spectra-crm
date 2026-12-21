import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../../common/types/auth.types';
import { CreateEarlyStartDto, EarlyStartDecisionDto, ListEarlyStartsDto } from './dto/early-starts.dto';
import { EarlyStartsService } from './early-starts.service';

@ApiTags('early-starts')
@ApiBearerAuth()
@Controller('early-starts')
export class EarlyStartsController {
  constructor(private readonly earlyStarts: EarlyStartsService) {}

  @Post()
  @Roles(Role.EMPLOYEE, Role.MANAGER)
  @ApiOperation({ summary: 'Ask for a special check-in: a range of dates (check in any time) or an early start before 09:00' })
  @ResponseMessage('Early check-in requested')
  create(@CurrentUser() actor: AuthUser, @Body() dto: CreateEarlyStartDto) {
    return this.earlyStarts.create(dto, actor);
  }

  @Get()
  @Roles(Role.EMPLOYEE, Role.MANAGER, Role.ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'List early check-in requests (staff see their own)' })
  @ResponseMessage('Early check-in requests retrieved')
  list(@CurrentUser() actor: AuthUser, @Query() query: ListEarlyStartsDto) {
    return this.earlyStarts.list(query, actor);
  }

  @Patch(':id/decision')
  @Roles(Role.ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'Approve or reject an early check-in request' })
  @ResponseMessage('Early check-in request decided')
  decide(@CurrentUser() actor: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: EarlyStartDecisionDto) {
    return this.earlyStarts.decide(id, dto, actor);
  }

  @Patch(':id/cancel')
  @Roles(Role.EMPLOYEE, Role.MANAGER)
  @ApiOperation({ summary: 'Cancel your own early check-in request' })
  @ResponseMessage('Early check-in request cancelled')
  cancel(@CurrentUser() actor: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.earlyStarts.cancel(id, actor);
  }
}
