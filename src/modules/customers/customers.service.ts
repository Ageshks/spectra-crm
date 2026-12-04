import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { AuditService } from '../../common/audit/audit.module';
import { hashPassword } from '../../common/utils/password.util';
import {
  normalizePagination,
  paginated,
  PaginatedResult,
  safeOrderBy,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import { AuthUser } from '../../common/types/auth.types';
import {
  CreateAddressDto,
  CreateCustomerDto,
  ListCustomersDto,
  UpdateAddressDto,
  UpdateCustomerAdminDto,
  UpdateCustomerDto,
} from './dto/customers.dto';

const customerInclude = {
  company: { select: { slug: true } },
  user: {
    select: {
      id: true, firstName: true, lastName: true, email: true, phone: true,
      profilePhoto: true, isActive: true, isVerified: true, lastLoginAt: true,
      createdAt: true, updatedAt: true, role: true,
    },
  },
  addresses: { orderBy: { createdAt: 'desc' as const } },
} satisfies Prisma.CustomerInclude;

type IncludedCustomer = Prisma.CustomerGetPayload<{ include: typeof customerInclude }>;
const directoryCustomer = (customer: IncludedCustomer) => ({
  ...customer,
  contactName: customer.contactName ?? [customer.user?.firstName, customer.user?.lastName].filter(Boolean).join(' '),
  email: customer.email ?? customer.user?.email ?? null,
  phone: customer.phone ?? customer.user?.phone ?? null,
  hasLoginAccount: !!customer.userId,
});

@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListCustomersDto, actor?: AuthUser): Promise<PaginatedResult<unknown>> {
    const { skip, take, page, limit, sortBy, sortOrder, search } = normalizePagination(query);
    const where: Prisma.CustomerWhereInput = {
      ...(actor && actor.role !== Role.SUPER_ADMIN ? { companyId: actor.companyId ?? '__none__' } : {}),
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(search
        ? {
            OR: [
              { user: { firstName: { contains: search, mode: 'insensitive' } } },
              { user: { lastName: { contains: search, mode: 'insensitive' } } },
              { user: { email: { contains: search, mode: 'insensitive' } } },
              { user: { phone: { contains: search } } },
              { contactName: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              { phone: { contains: search } },
              { organizationName: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.customer.findMany({
        where,
        skip,
        take,
        orderBy: safeOrderBy(sortBy, sortOrder, ['createdAt'], 'createdAt'),
        include: customerInclude,
      }),
      this.prisma.customer.count({ where }),
    ]);
    return paginated(items.map(directoryCustomer), page, limit, total);
  }

  async create(dto: CreateCustomerDto, actor: AuthUser): Promise<unknown> {
    const companyId = actor.role === Role.SUPER_ADMIN ? dto.companyId : actor.companyId;
    if (!companyId || !await this.prisma.company.findFirst({ where: { id: companyId, isActive: true }, select: { id: true } })) {
      throw new BadRequestException('An active company is required to create a customer');
    }
    const email = dto.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) throw new ConflictException('An account with this email already exists');

    const passwordHash = await hashPassword(dto.password);
    const customer = await this.prisma.customer.create({
      data: {
        company: { connect: { id: companyId } },
        notes: dto.notes,
        organizationName: dto.organizationName,
        contactName: `${dto.firstName} ${dto.lastName}`.trim(),
        email,
        phone: dto.phone,
        user: {
          create: {
            firstName: dto.firstName,
            lastName: dto.lastName,
            email,
            phone: dto.phone,
            passwordHash,
            role: Role.CUSTOMER,
            companyId,
            isVerified: true,
          },
        },
        ...(dto.address ? { addresses: { create: dto.address } } : {}),
      },
      include: customerInclude,
    });

    await this.audit.log({
      action: 'CREATE_CUSTOMER',
      module: 'customers',
      entity: 'Customer',
      entityId: customer.id,
      userId: actor.id,
      newValues: { email, firstName: dto.firstName, lastName: dto.lastName },
    });
    return directoryCustomer(customer);
  }

  async getById(id: string, actor?: AuthUser): Promise<unknown> {
    const customer = await this.prisma.customer.findUnique({
      where: { id, ...(actor && actor.role !== Role.SUPER_ADMIN ? { companyId: actor.companyId ?? '__none__' } : {}) },
      include: customerInclude,
    });
    if (!customer) throw new NotFoundException('Customer not found');
    return directoryCustomer(customer);
  }

  async getByUserId(userId: string): Promise<unknown> {
    const customer = await this.prisma.customer.findUnique({
      where: { userId },
      include: customerInclude,
    });
    if (!customer) throw new NotFoundException('Customer profile not found');
    return directoryCustomer(customer);
  }

  async updateByUserId(
    userId: string,
    dto: UpdateCustomerDto,
    actorId: string,
    newPassword?: string,
  ): Promise<unknown> {
    const customer = await this.prisma.customer.findUnique({ where: { userId } });
    if (!customer) throw new NotFoundException('Customer profile not found');

    const { notes, organizationName, ...userFields } = dto;
    const [oldFirst = '', ...oldLastParts] = (customer.contactName ?? '').split(/\s+/);
    const email = userFields.email?.trim().toLowerCase();
    if (email && email !== (await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } }))?.email) {
      const emailClash = await this.prisma.user.findUnique({ where: { email } });
      if (emailClash) throw new BadRequestException('Email address is already in use');
    }
    if (userFields.phone) {
      const clash = await this.prisma.user.findFirst({
        where: { phone: userFields.phone, NOT: { id: userId } },
      });
      if (clash) throw new BadRequestException('Phone number is already in use');
    }

    const passwordHash = newPassword ? await hashPassword(newPassword) : undefined;
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: {
          ...userFields,
          ...(email ? { email } : {}),
          ...(passwordHash ? { passwordHash } : {}),
        },
      }),
      this.prisma.customer.update({
        where: { id: customer.id },
        data: {
          notes: notes ?? undefined,
          organizationName: organizationName ?? undefined,
          contactName: [userFields.firstName ?? oldFirst, userFields.lastName ?? oldLastParts.join(' ')].filter(Boolean).join(' ') || undefined,
          email: email ?? undefined,
          phone: userFields.phone ?? undefined,
        },
      }),
      ...(passwordHash
        ? [
            this.prisma.refreshToken.updateMany({
              where: { userId, revokedAt: null },
              data: { revokedAt: new Date() },
            }),
          ]
        : []),
    ]);

    await this.audit.log({
      action: 'UPDATE_CUSTOMER',
      module: 'customers',
      entity: 'Customer',
      entityId: customer.id,
      userId: actorId,
      newValues: {
        ...dto,
        ...(passwordHash ? { passwordUpdated: true } : {}),
      } as Prisma.InputJsonValue,
    });
    return this.getByUserId(userId);
  }

  async updateAdmin(id: string, dto: UpdateCustomerAdminDto, actor: AuthUser): Promise<unknown> {
    const customer = await this.prisma.customer.findFirst({ where: { id, ...(actor.role === Role.SUPER_ADMIN ? {} : { companyId: actor.companyId ?? '__none__' }) } });
    if (!customer) throw new NotFoundException('Customer not found');
    const { password, ...profileDto } = dto;
    if (customer.userId) {
      await this.updateByUserId(customer.userId, profileDto, actor.id, password);
    } else {
      if (password) {
        throw new BadRequestException('This customer does not have a login account, so its password cannot be changed');
      }
      const [oldFirst = '', ...oldLastParts] = (customer.contactName ?? '').split(/\s+/);
      const contactName = profileDto.firstName !== undefined || profileDto.lastName !== undefined
        ? `${profileDto.firstName ?? oldFirst} ${profileDto.lastName ?? oldLastParts.join(' ')}`.trim()
        : undefined;
      const email = profileDto.email?.trim().toLowerCase();
      await this.prisma.customer.update({
        where: { id },
        data: {
          ...(contactName !== undefined ? { contactName } : {}),
          ...(email !== undefined ? { email } : {}),
          ...(profileDto.phone !== undefined ? { phone: profileDto.phone } : {}),
          ...(profileDto.organizationName !== undefined ? { organizationName: profileDto.organizationName } : {}),
          ...(profileDto.notes !== undefined ? { notes: profileDto.notes } : {}),
        },
      });
      await this.audit.log({ action: 'UPDATE_CUSTOMER', module: 'customers', entity: 'Customer', entityId: id, userId: actor.id, newValues: profileDto as Prisma.InputJsonValue });
    }
    return this.getById(id, actor);
  }

  // ---------------------------------------------------------------
  // Service locations (multiple per customer)
  // ---------------------------------------------------------------

  private async resolveCustomerId(userId: string): Promise<string> {
    const customer = await this.prisma.customer.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!customer) throw new NotFoundException('Customer profile not found');
    return customer.id;
  }

  async listAddresses(userId: string): Promise<unknown> {
    const customerId = await this.resolveCustomerId(userId);
    return this.prisma.customerAddress.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createAddress(userId: string, dto: CreateAddressDto, actorId: string): Promise<unknown> {
    const customerId = await this.resolveCustomerId(userId);
    return this.createAddressForCustomer(customerId, dto, actorId);
  }

  async createAddressForCustomer(
    customerId: string,
    dto: CreateAddressDto,
    actorId: string,
  ): Promise<unknown> {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    const address = await this.prisma.customerAddress.create({
      data: { ...dto, customerId },
    });
    await this.audit.log({
      action: 'CREATE_SERVICE_LOCATION',
      module: 'customers',
      entity: 'CustomerAddress',
      entityId: address.id,
      userId: actorId,
      newValues: { locationName: dto.locationName, city: dto.city },
    });
    return address;
  }

  async updateAddress(
    userId: string,
    addressId: string,
    dto: UpdateAddressDto,
    actorId: string,
  ): Promise<unknown> {
    const customerId = await this.resolveCustomerId(userId);
    const existing = await this.prisma.customerAddress.findFirst({
      where: { id: addressId, customerId },
    });
    if (!existing) throw new NotFoundException('Service location not found');
    const updated = await this.prisma.customerAddress.update({
      where: { id: addressId },
      data: dto,
    });
    await this.audit.log({
      action: 'UPDATE_SERVICE_LOCATION',
      module: 'customers',
      entity: 'CustomerAddress',
      entityId: addressId,
      userId: actorId,
      oldValues: { locationName: existing.locationName, isActive: existing.isActive },
      newValues: dto as Prisma.InputJsonValue,
    });
    return updated;
  }

  async updateAddressForCustomer(customerId: string, addressId: string, dto: UpdateAddressDto, actor: AuthUser): Promise<unknown> {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, ...(actor.role === Role.SUPER_ADMIN ? {} : { companyId: actor.companyId ?? '__none__' }) },
      select: { id: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    const existing = await this.prisma.customerAddress.findFirst({ where: { id: addressId, customerId } });
    if (!existing) throw new NotFoundException('Service location not found');
    const address = await this.prisma.customerAddress.update({ where: { id: addressId }, data: dto });
    await this.audit.log({
      action: 'ADMIN_UPDATE_SERVICE_LOCATION', module: 'customers', entity: 'CustomerAddress', entityId: addressId,
      userId: actor.id, oldValues: { locationName: existing.locationName, city: existing.city, state: existing.state },
      newValues: dto as Prisma.InputJsonValue,
    });
    return address;
  }

  /** Soft delete: the location is deactivated to preserve booking history. */
  async deactivateAddress(userId: string, addressId: string, actorId: string): Promise<unknown> {
    const customerId = await this.resolveCustomerId(userId);
    const existing = await this.prisma.customerAddress.findFirst({
      where: { id: addressId, customerId },
    });
    if (!existing) throw new NotFoundException('Service location not found');
    const updated = await this.prisma.customerAddress.update({
      where: { id: addressId },
      data: { isActive: false },
    });
    await this.audit.log({
      action: 'DEACTIVATE_SERVICE_LOCATION',
      module: 'customers',
      entity: 'CustomerAddress',
      entityId: addressId,
      userId: actorId,
    });
    return updated;
  }

  // ---------------------------------------------------------------
  // Service history (customer scope — strictly own records)
  // ---------------------------------------------------------------

  // ---------------------------------------------------------------
  // Delete / deactivate customer (admin)
  // ---------------------------------------------------------------

  async remove(id: string, actor: AuthUser): Promise<unknown> {
    const existing = await this.prisma.customer.findFirst({
      where: { id, ...(actor.role === Role.SUPER_ADMIN ? {} : { companyId: actor.companyId ?? '__none__' }) },
      include: {
        _count: {
          select: {
            addresses: true,
            enquiries: true,
            bookings: true,
            workOrders: true,
            maintenanceSchedules: true,
          },
        },
      },
    });
    if (!existing) throw new NotFoundException('Customer not found');

    const references =
      existing._count.enquiries +
      existing._count.bookings +
      existing._count.workOrders +
      existing._count.maintenanceSchedules;

    if (references > 0) {
      await this.prisma.$transaction([
        this.prisma.customer.update({ where: { id }, data: { isActive: false } }),
        ...(existing.userId ? [this.prisma.user.update({ where: { id: existing.userId }, data: { isActive: false } })] : []),
      ]);
      await this.audit.log({
        action: 'DEACTIVATE_CUSTOMER',
        module: 'customers',
        entity: 'Customer',
        entityId: id,
        userId: actor.id,
        oldValues: { isActive: existing.isActive },
        newValues: { isActive: false },
      });
      return { id, deleted: false, deactivated: true };
    }

    await this.prisma.$transaction([
      this.prisma.customer.delete({ where: { id } }),
      ...(existing.userId ? [this.prisma.user.delete({ where: { id: existing.userId } })] : []),
    ]);
    await this.audit.log({
      action: 'DELETE_CUSTOMER',
      module: 'customers',
      entity: 'Customer',
      entityId: id,
      userId: actor.id,
      oldValues: { isActive: existing.isActive },
    });
    return { id, deleted: true };
  }

  async serviceHistory(userId: string, query: { page?: number; limit?: number }): Promise<unknown> {
    const customerId = await this.resolveCustomerId(userId);
    const { skip, take, page, limit } = normalizePagination(query);

    const where: Prisma.BookingWhereInput = { customerId };
    const [bookings, total] = await this.prisma.$transaction([
      this.prisma.booking.findMany({
        where,
        skip,
        take,
        orderBy: { preferredDate: 'desc' },
        select: {
          id: true,
          bookingNumber: true,
          preferredDate: true,
          preferredTime: true,
          status: true,
          remarks: true,
          createdAt: true,
          service: { select: { id: true, name: true, image: true, basePrice: true, requiresMaintenance: true } },
          serviceLocation: { select: { id: true, locationName: true, address: true, city: true } },
          workOrder: {
            select: {
              id: true,
              workOrderNumber: true,
              status: true,
              priority: true,
              scheduledDate: true,
              scheduledStartTime: true,
              scheduledEndTime: true,
              completedAt: true,
              assignments: {
                select: {
                  status: true,
                  employee: {
                    select: { user: { select: { firstName: true, lastName: true, profilePhoto: true } } },
                  },
                },
              },
              serviceReport: {
                select: {
                  id: true,
                  reportNumber: true,
                  status: true,
                  submittedAt: true,
                  reviewedAt: true,
                  workSummary: true,
                  workPerformed: true,
                  issuesFound: true,
                  materialsUsed: true,
                  recommendations: true,
                  completionRemarks: true,
                  employee: {
                    select: {
                      employeeNo: true,
                      user: { select: { firstName: true, lastName: true, profilePhoto: true } },
                    },
                  },
                  reviewedBy: { select: { firstName: true, lastName: true } },
                  photos: { select: { id: true, imageUrl: true, thumbnailUrl: true, caption: true } },
                },
              },
              photos: {
                where: { serviceReportId: null },
                select: { id: true, imageUrl: true, thumbnailUrl: true, caption: true },
              },
            },
          },
        },
      }),
      this.prisma.booking.count({ where }),
    ]);

    // Business rule #9: customers only ever see APPROVED reports.
    const data = await Promise.all(
      bookings.map(async (booking) => {
        const workOrder = booking.workOrder;
        const approvedReport =
          workOrder?.serviceReport && workOrder.serviceReport.status === 'APPROVED'
            ? workOrder.serviceReport
            : null;
        const maintenance = await this.prisma.maintenanceSchedule.findFirst({
          where: { customerId, serviceId: booking.service.id },
          orderBy: { nextServiceDate: 'asc' },
          select: { id: true, nextServiceDate: true, frequency: true, status: true },
        });
        // Customers see completion evidence only after a manager approves the
        // service report. Field work can be physically finished while its
        // report is still waiting for review or corrections.
        const workDone = approvedReport !== null;
        const customerWorkStatus = workDone || !workOrder ||
          !['COMPLETED', 'UNDER_REVIEW', 'CORRECTION_REQUIRED', 'APPROVED'].includes(workOrder.status)
          ? workOrder?.status
          : 'IN_PROGRESS';
        return {
          booking: !workDone && booking.status === 'COMPLETED'
            ? { ...booking, status: 'IN_PROGRESS' }
            : booking,
          workOrder: workOrder
            ? {
                id: workOrder.id,
                workOrderNumber: workOrder.workOrderNumber,
                status: customerWorkStatus,
                priority: workOrder.priority,
                scheduledDate: workOrder.scheduledDate,
                scheduledStartTime: workOrder.scheduledStartTime,
                scheduledEndTime: workOrder.scheduledEndTime,
                completedAt: workDone ? workOrder.completedAt : null,
                technicians: workOrder.assignments.map((a) => a.employee.user),
                photos: workDone
                  ? [...workOrder.photos, ...(approvedReport?.photos ?? [])]
                  : [],
              }
            : null,
          serviceReport: approvedReport,
          nextMaintenance: maintenance,
        };
      }),
    );

    return paginated(data, page, limit, total);
  }
}
