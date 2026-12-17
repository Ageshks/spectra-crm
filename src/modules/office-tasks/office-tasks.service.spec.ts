import { OfficeTaskStatus, Role } from '@prisma/client';
import { describe, expect, it, jest } from '@jest/globals';
import { OfficeTasksService } from './office-tasks.service';

const admin = { id: 'admin-1', role: Role.ADMIN, companyId: 'c-1', email: 'a@x.test', isActive: true };
const staff = { id: 'staff-1', role: Role.EMPLOYEE, companyId: 'c-1', employeeId: 'e-1', email: 's@x.test', isActive: true };

const task = (status: OfficeTaskStatus) => ({
  id: 'task-1',
  companyId: 'c-1',
  title: 'File GST returns',
  assigneeId: 'staff-1',
  createdById: 'admin-1',
  dueDate: null,
  status,
  startedAt: new Date(Date.now() - 60_000),
  assignee: { id: 'staff-1', firstName: 'Asha', lastName: 'K' },
  createdBy: { id: 'admin-1', firstName: 'Rahul', lastName: 'M' },
});

function setup() {
  const prisma = {
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'staff-1', companyId: 'c-1' }) },
    officeTask: {
      create: jest.fn().mockResolvedValue(task(OfficeTaskStatus.STARTED)),
      findUnique: jest.fn().mockResolvedValue(task(OfficeTaskStatus.STARTED)),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(task(OfficeTaskStatus.IN_PROGRESS)),
    },
  };
  const notifications = { notify: jest.fn().mockResolvedValue('n-1') };
  return { prisma, notifications, service: new OfficeTasksService(prisma as never, notifications as never) };
}

describe('OfficeTasksService notifications', () => {
  it('notifies the assignee when office work is assigned', async () => {
    const { service, notifications } = setup();
    await service.create({ title: 'File GST returns', assigneeId: 'staff-1' } as never, admin);
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'staff-1',
      type: 'OFFICE_TASK_ASSIGNED',
      referenceType: 'officeTask',
      referenceId: 'task-1',
    }));
  });

  it('notifies the assigner when the assignee moves the task forward', async () => {
    const { service, notifications } = setup();
    await service.updateStatus('task-1', OfficeTaskStatus.IN_PROGRESS, staff);
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'admin-1',
      type: 'OFFICE_TASK_UPDATED',
      message: 'Asha K marked "File GST returns" as in progress.',
    }));
  });

  it('tells both the assigner and the assignee when someone else updates the task', async () => {
    const { service, notifications } = setup();
    await service.updateStatus('task-1', OfficeTaskStatus.IN_PROGRESS, { ...admin, id: 'manager-1', role: Role.MANAGER });
    const told = notifications.notify.mock.calls.map(([input]) => (input as { userId: string }).userId);
    expect(told.sort()).toEqual(['admin-1', 'staff-1']);
  });

  it('rejects and stays silent when another update got there first', async () => {
    const { service, prisma, notifications } = setup();
    prisma.officeTask.updateMany.mockResolvedValue({ count: 0 } as never);
    await expect(service.updateStatus('task-1', OfficeTaskStatus.IN_PROGRESS, staff)).rejects.toThrow('just updated');
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('ignores a double tap on start, but lets finished work be completed', async () => {
    const { service, prisma } = setup();
    prisma.officeTask.findUnique.mockResolvedValue({ ...task(OfficeTaskStatus.IN_PROGRESS), startedAt: new Date() } as never);
    await expect(service.updateStatus('task-1', OfficeTaskStatus.COMPLETED, staff)).rejects.toThrow('only just started');
    expect(prisma.officeTask.updateMany).not.toHaveBeenCalled();
    prisma.officeTask.findUnique.mockResolvedValue(task(OfficeTaskStatus.IN_PROGRESS) as never);
    await service.updateStatus('task-1', OfficeTaskStatus.COMPLETED, staff);
    expect(prisma.officeTask.updateMany).toHaveBeenCalledTimes(1);
  });

  it('does not let a task skip straight to completed, or staff touch someone else\'s task', async () => {
    const { service } = setup();
    await expect(service.updateStatus('task-1', OfficeTaskStatus.COMPLETED, staff)).rejects.toThrow('must move from');
    await expect(service.updateStatus('task-1', OfficeTaskStatus.IN_PROGRESS, { ...staff, id: 'staff-2' })).rejects.toThrow('assigned to you');
  });
});
