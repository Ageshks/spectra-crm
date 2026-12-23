import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { NotificationType, Role } from '@prisma/client';
import {
  normalizePagination,
  paginated,
  PaginatedResult,
} from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import { QueueService } from '../../queues/queues.module';
import { ListNotificationsDto } from './dto/notifications.dto';
import { FcmService } from './fcm.service';

export interface NotifyInput {
  userId: string;
  title: string;
  message: string;
  type?: NotificationType;
  /** Deep-link reference: e.g. referenceType='booking', referenceId=<booking id> */
  referenceType?: string;
  referenceId?: string;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    private readonly fcm: FcmService,
  ) {}

  /** Persists an in-app notification and enqueues FCM delivery. */
  async notify(input: NotifyInput): Promise<string> {
    const notification = await this.prisma.notification.create({
      data: {
        userId: input.userId,
        title: input.title,
        message: input.message,
        type: input.type ?? NotificationType.GENERAL,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
      },
    });
    const queued = await this.queues.enqueuePush({
      notificationId: notification.id,
      userId: input.userId,
      title: input.title,
      message: input.message,
      type: input.type ?? NotificationType.GENERAL,
      referenceType: input.referenceType,
      referenceId: input.referenceId,
    });
    if (!queued) {
      // Queue (Redis) unavailable: deliver directly so the push is not lost.
      void this.fcm
        .sendToUser(input.userId, {
          title: input.title,
          body: input.message,
          data: Object.fromEntries(
            Object.entries({
              notificationId: notification.id,
              type: input.type ?? NotificationType.GENERAL,
              referenceType: input.referenceType,
              referenceId: input.referenceId,
            }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
          ),
        })
        .catch((error: unknown) =>
          this.logger.warn(`Direct push failed: ${error instanceof Error ? error.message : String(error)}`),
        );
    }
    return notification.id;
  }

  /**
   * Notifies every active user with one of [roles] in the company (e.g. the
   * admins and managers who must act on an overtime request).
   */
  /**
   * Asks the staff member's phone, silently, to send its live location now
   * (used for the automatic end-of-day check-out). Never throws.
   */
  async requestLiveLocation(userId: string, ticket: Record<string, string>): Promise<number> {
    try {
      return await this.fcm.sendSilentToUser(userId, ticket);
    } catch (error) {
      this.logger.error(
        `Live location request for attendance ${ticket.attendanceId} failed`,
        error instanceof Error ? error.stack : String(error),
      );
      return 0;
    }
  }

  async notifyCompanyRoles(
    companyId: string | null | undefined,
    roles: Role[],
    input: Omit<NotifyInput, 'userId'>,
    excludeUserIds: string[] = [],
  ): Promise<void> {
    if (!companyId) return;
    const users = await this.prisma.user.findMany({
      where: { companyId, role: { in: roles }, isActive: true, id: { notIn: excludeUserIds } },
      select: { id: true },
    });
    for (const user of users) {
      await this.notify({ ...input, userId: user.id });
    }
  }

  async notifyMany(inputs: NotifyInput[]): Promise<void> {
    for (const input of inputs) {
      await this.notify(input);
    }
  }

  /**
   * Tells the customer who is coming for their booking: the technician's
   * name and phone number, so they can call from the app. Sent when work is
   * assigned (or moved to another technician). Never fails the caller.
   */
  async notifyCustomerOfTechnicians(
    workOrderId: string,
    employeeIds: string[],
    changed = false,
  ): Promise<void> {
    if (employeeIds.length === 0) return;
    try {
      const workOrder = await this.prisma.workOrder.findUnique({
        where: { id: workOrderId },
        select: {
          bookingId: true,
          booking: { select: { bookingNumber: true } },
          service: { select: { name: true } },
          customer: { select: { userId: true } },
        },
      });
      const customerUserId = workOrder?.customer.userId;
      if (!workOrder || !customerUserId) return;
      const employees = await this.prisma.employee.findMany({
        where: { id: { in: employeeIds } },
        select: { designation: true, user: { select: { firstName: true, lastName: true, phone: true } } },
      });
      if (employees.length === 0) return;
      const people = employees.map(({ user, designation }) => {
        const name = `${user.firstName} ${user.lastName}`.trim();
        const role = designation ? ` (${designation})` : '';
        const phone = user.phone ? `, ${user.phone}` : '';
        return `${name}${role}${phone}`;
      });
      const service = workOrder.service?.name ?? 'your service';
      const booking = workOrder.booking?.bookingNumber ? ` (booking ${workOrder.booking.bookingNumber})` : '';
      const who = people.length === 1 ? `Your technician is ${people[0]}` : `Your technicians are ${people.join('; ')}`;
      await this.notify({
        userId: customerUserId,
        title: changed ? 'Technician changed' : 'Technician assigned',
        message: `${who} for ${service}${booking}. Open the booking to call them.`,
        type: NotificationType.TECHNICIAN_ASSIGNED,
        referenceType: 'booking',
        referenceId: workOrder.bookingId,
      });
    } catch (error) {
      this.logger.warn(`Customer technician notice failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async list(userId: string, query: ListNotificationsDto): Promise<PaginatedResult<unknown>> {
    const { skip, take, page, limit } = normalizePagination(query);
    const where = {
      userId,
      ...(query.type ? { type: query.type } : {}),
      ...(query.isRead !== undefined ? { isRead: query.isRead } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.notification.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
      this.prisma.notification.count({ where }),
    ]);
    return paginated(items, page, limit, total);
  }

  async unreadCount(userId: string): Promise<number> {
    return this.prisma.notification.count({ where: { userId, isRead: false } });
  }

  async markRead(userId: string, id: string): Promise<unknown> {
    const existing = await this.prisma.notification.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('Notification not found');
    return this.prisma.notification.update({
      where: { id },
      data: { isRead: true, readAt: new Date() },
    });
  }

  async markAllRead(userId: string): Promise<{ updated: number }> {
    const result = await this.prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    return { updated: result.count };
  }
}
