import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { AuthUser } from '../../common/types/auth.types';
import { AuditService } from '../../common/audit/audit.module';
import {
  normalizePagination,
  paginated,
  PaginatedResult,
  safeOrderBy,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateCategoryDto,
  ListCategoriesDto,
  UpdateCategoryDto,
} from './dto/service-categories.dto';

@Injectable()
export class ServiceCategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListCategoriesDto): Promise<PaginatedResult<unknown>> {
    const { skip, take, page, limit, sortBy, sortOrder, search } = normalizePagination(query);
    const where: Prisma.ServiceCategoryWhereInput = {
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(query.parentId ? { parentId: query.parentId } : {}),
      ...(query.companySlug ? { company: { slug: query.companySlug } } : { company: { slug: 'default' } }),
      ...(search
        ? { name: { contains: search, mode: 'insensitive' } }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.serviceCategory.findMany({
        where,
        skip,
        take,
        orderBy: safeOrderBy(sortBy, sortOrder, ['createdAt', 'name']),
        include: { _count: { select: { services: true } } },
      }),
      this.prisma.serviceCategory.count({ where }),
    ]);
    return paginated(items, page, limit, total);
  }

  /** Everything needed to browse the catalogue, unpaginated: counts are active services only. */
  async tree(companySlug = 'default'): Promise<unknown> {
    const activeServices = { select: { services: { where: { isActive: true } } } };
    return this.prisma.serviceCategory.findMany({
      where: { parentId: null, isActive: true, company: { slug: companySlug } },
      orderBy: { name: 'asc' },
      include: {
        _count: activeServices,
        subcategories: {
          where: { isActive: true },
          orderBy: { name: 'asc' },
          include: { _count: activeServices },
        },
      },
    });
  }

  async create(dto: CreateCategoryDto, actor: AuthUser): Promise<unknown> {
    const companyId = actor.role === Role.SUPER_ADMIN ? dto.companyId ?? actor.companyId : actor.companyId;
    if (!companyId) throw new BadRequestException('companyId is required');
    if (actor.role !== Role.SUPER_ADMIN && dto.companyId && dto.companyId !== actor.companyId) throw new BadRequestException('Cross-company catalog access is not allowed');
    if (dto.parentId) await this.assertMainCategory(dto.parentId, companyId);
    const category = await this.prisma.serviceCategory.create({ data: { ...dto, companyId } });
    await this.audit.log({
      action: 'CREATE_CATEGORY',
      module: 'services',
      entity: 'ServiceCategory',
      entityId: category.id,
      userId: actor.id,
      newValues: { name: dto.name, ...(dto.parentId ? { parentId: dto.parentId } : {}) },
    });
    return category;
  }

  async getById(id: string, actor?: AuthUser): Promise<unknown> {
    const category = await this.prisma.serviceCategory.findFirst({
      where: { id, ...(actor && actor.role !== Role.SUPER_ADMIN ? { companyId: actor.companyId ?? '__none__' } : {}) },
      include: { _count: { select: { services: true } } },
    });
    if (!category) throw new NotFoundException('Category not found');
    return category;
  }

  async update(id: string, dto: UpdateCategoryDto, actor: AuthUser): Promise<unknown> {
    const existing = await this.prisma.serviceCategory.findFirst({ where: { id, ...(actor.role === Role.SUPER_ADMIN ? {} : { companyId: actor.companyId ?? '__none__' }) } });
    if (!existing) throw new NotFoundException('Category not found');
    if (dto.parentId && dto.parentId !== existing.parentId) {
      if (dto.parentId === id) throw new BadRequestException('A category cannot be its own subcategory');
      await this.assertMainCategory(dto.parentId, existing.companyId);
      const children = await this.prisma.serviceCategory.count({ where: { parentId: id } });
      if (children > 0) throw new BadRequestException('This category has subcategories, so it cannot become a subcategory');
    }
    if (dto.isActive === false && existing.isActive) await this.assertEmpty(id);
    const category = await this.prisma.serviceCategory.update({ where: { id }, data: dto });
    await this.audit.log({
      action: 'UPDATE_CATEGORY',
      module: 'services',
      entity: 'ServiceCategory',
      entityId: id,
      userId: actor.id,
      oldValues: { name: existing.name, isActive: existing.isActive, parentId: existing.parentId },
      newValues: dto as Prisma.InputJsonValue,
    });
    return category;
  }

  /** Deletion is a soft deactivation to keep historical relations intact. */
  async deactivate(id: string, actor: AuthUser): Promise<unknown> {
    const existing = await this.prisma.serviceCategory.findFirst({ where: { id, ...(actor.role === Role.SUPER_ADMIN ? {} : { companyId: actor.companyId ?? '__none__' }) } });
    if (!existing) throw new NotFoundException('Category not found');
    await this.assertEmpty(id);
    const category = await this.prisma.serviceCategory.update({
      where: { id },
      data: { isActive: false },
    });
    await this.audit.log({
      action: 'DEACTIVATE_CATEGORY',
      module: 'services',
      entity: 'ServiceCategory',
      entityId: id,
      userId: actor.id,
    });
    return category;
  }

  /** The catalogue is two levels deep, so only a main category can hold subcategories. */
  private async assertMainCategory(id: string, companyId: string): Promise<void> {
    const parent = await this.prisma.serviceCategory.findFirst({ where: { id, companyId, isActive: true } });
    if (!parent) throw new BadRequestException('Main category does not exist');
    if (parent.parentId) throw new BadRequestException('A subcategory cannot have its own subcategories');
  }

  /** Hiding a category that is in use would hide its services from customers too. */
  private async assertEmpty(id: string): Promise<void> {
    const [subcategories, services] = await Promise.all([
      this.prisma.serviceCategory.count({ where: { parentId: id, isActive: true } }),
      this.prisma.service.count({ where: { categoryId: id, isActive: true } }),
    ]);
    if (subcategories > 0) throw new BadRequestException(`Remove or move its ${subcategories} subcategor${subcategories === 1 ? 'y' : 'ies'} first`);
    if (services > 0) throw new BadRequestException(`Remove or move its ${services} service${services === 1 ? '' : 's'} first`);
  }
}
