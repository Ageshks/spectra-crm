import { describe, expect, it, jest } from '@jest/globals';
import { NotificationsService } from './notifications.service';

describe('NotificationsService push delivery', () => {
  const setup = (queued: boolean) => {
    const prisma = {
      notification: { create: jest.fn().mockResolvedValue({ id: 'n-1' }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u-2' }, { id: 'u-3' }]) },
    };
    const queues = { enqueuePush: jest.fn().mockResolvedValue(queued) };
    const fcm = { sendToUser: jest.fn().mockResolvedValue(1) };
    return { prisma, queues, fcm, service: new NotificationsService(prisma as never, queues as never, fcm as never) };
  };

  it('queues the push when the queue is available', async () => {
    const { service, fcm, queues } = setup(true);
    await service.notify({ userId: 'u-1', title: 'T', message: 'M' });
    expect(queues.enqueuePush).toHaveBeenCalled();
    expect(fcm.sendToUser).not.toHaveBeenCalled();
  });

  it('sends the push directly when the queue is unavailable', async () => {
    const { service, fcm } = setup(false);
    await service.notify({ userId: 'u-1', title: 'T', message: 'M', referenceType: 'officeTask', referenceId: 't-1' });
    expect(fcm.sendToUser).toHaveBeenCalledWith('u-1', expect.objectContaining({
      title: 'T',
      body: 'M',
      data: expect.objectContaining({ notificationId: 'n-1', referenceType: 'officeTask', referenceId: 't-1' }),
    }));
  });

  it('notifies every matching company user except the excluded ones', async () => {
    const { service, prisma } = setup(true);
    await service.notifyCompanyRoles('c-1', ['ADMIN' as never], { title: 'T', message: 'M' }, ['u-1']);
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: 'c-1', id: { notIn: ['u-1'] } }),
    }));
    expect(prisma.notification.create).toHaveBeenCalledTimes(2);
  });
});

describe('NotificationsService customer technician notice', () => {
  const setup = (customerUserId: string | null) => {
    const prisma = {
      notification: { create: jest.fn().mockResolvedValue({ id: 'n-1' }) },
      workOrder: {
        findUnique: jest.fn().mockResolvedValue({
          bookingId: 'b-1',
          booking: { bookingNumber: 'BK-2026-000003' },
          service: { name: 'ETP Servicing' },
          customer: { userId: customerUserId },
        }),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([
          { designation: 'Field Technician', user: { firstName: 'Ravi', lastName: 'Kumar', phone: '9876543210' } },
        ]),
      },
    };
    const queues = { enqueuePush: jest.fn().mockResolvedValue(true) };
    return { prisma, queues, service: new NotificationsService(prisma as never, queues as never, { sendToUser: jest.fn() } as never) };
  };

  it('tells the customer who is coming, with the phone number, linked to the booking', async () => {
    const { service, prisma, queues } = setup('cust-user');
    await service.notifyCustomerOfTechnicians('wo-1', ['e-1']);
    expect(prisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'cust-user',
        title: 'Technician assigned',
        message: 'Your technician is Ravi Kumar (Field Technician), 9876543210 for ETP Servicing (booking BK-2026-000003). Open the booking to call them.',
        type: 'TECHNICIAN_ASSIGNED',
        referenceType: 'booking',
        referenceId: 'b-1',
      }),
    });
    expect(queues.enqueuePush).toHaveBeenCalled();
  });

  it('says the technician changed on a reassignment', async () => {
    const { service, prisma } = setup('cust-user');
    await service.notifyCustomerOfTechnicians('wo-1', ['e-1'], true);
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({ title: 'Technician changed' }) });
  });

  it('does nothing for a customer without an app account', async () => {
    const { service, prisma } = setup(null);
    await service.notifyCustomerOfTechnicians('wo-1', ['e-1']);
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });
});
