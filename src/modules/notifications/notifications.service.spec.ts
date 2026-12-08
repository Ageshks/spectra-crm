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
