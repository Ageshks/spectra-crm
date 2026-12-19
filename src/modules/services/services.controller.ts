import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../../common/types/auth.types';
import { CreateServiceDto, ListServicesDto, UpdateServiceDto } from './dto/services.dto';
import { ServicesService } from './services.service';

@ApiTags('services')
@ApiBearerAuth()
@Controller('services')
export class ServicesController {
  constructor(private readonly services: ServicesService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Browse active services (public)' })
  @ResponseMessage('Services retrieved')
  list(@Query() query: ListServicesDto) {
    return this.services.list({ ...query, isActive: query.isActive ?? true });
  }

  @Public()
  @Get('images/:file')
  @ApiParam({ name: 'file', example: '6f1c….jpg' })
  @ApiOperation({ summary: 'Read a service photo (public)' })
  async image(@Param('file') file: string, @Res() response: Response) {
    const data = await this.services.readImage(file);
    response
      .status(200)
      .set('Content-Type', 'image/jpeg')
      .set('Cache-Control', 'public, max-age=604800, immutable')
      .set('Cross-Origin-Resource-Policy', 'cross-origin')
      .send(data);
  }

  @Post()
  @Roles(Role.ADMIN, Role.MANAGER, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'Create a service' })
  @ResponseMessage('Service created')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateServiceDto) {
    return this.services.create(dto, user);
  }

  @Get(':id')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({ summary: 'Get a service' })
  @ResponseMessage('Service retrieved')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.services.getById(id, user);
  }

  @Patch(':id')
  @Roles(Role.ADMIN, Role.MANAGER, Role.SUPER_ADMIN)
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({ summary: 'Update a service' })
  @ResponseMessage('Service updated')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateServiceDto,
  ) {
    return this.services.update(id, dto, user);
  }

  @Post(':id/image')
  @Roles(Role.ADMIN, Role.MANAGER, Role.SUPER_ADMIN)
  @UseInterceptors(FileInterceptor('image', { storage: memoryStorage(), limits: { fileSize: ServicesService.MAX_IMAGE_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { image: { type: 'string', format: 'binary' } }, required: ['image'] } })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({ summary: 'Upload or replace the service photo (JPEG/PNG/WEBP, max 5 MB)' })
  @ResponseMessage('Service photo saved')
  setImage(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.services.setImage(id, file, user);
  }

  @Delete(':id/image')
  @Roles(Role.ADMIN, Role.MANAGER, Role.SUPER_ADMIN)
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({ summary: 'Remove the service photo' })
  @ResponseMessage('Service photo removed')
  removeImage(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.services.removeImage(id, user);
  }

  @Patch(':id/status')
  @Roles(Role.ADMIN, Role.MANAGER, Role.SUPER_ADMIN)
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({ summary: 'Activate / deactivate a service' })
  @ResponseMessage('Service status updated')
  setStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: { isActive: boolean },
  ) {
    return this.services.setStatus(id, dto.isActive, user);
  }

  @Delete(':id')
  @Roles(Role.ADMIN, Role.SUPER_ADMIN)
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({ summary: 'Delete a service when safe, otherwise deactivate' })
  @ResponseMessage('Service removed')
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.services.remove(id, user);
  }
}
