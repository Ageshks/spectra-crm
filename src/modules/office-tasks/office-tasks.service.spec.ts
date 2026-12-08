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
  assignee: { id: 'staff-1', firstName: 'Asha', lastName: 'K' },
  createdBy: { id: 'admin-1', firstName: 'Rahul', lastName: 'M' },
});

function setup() {
  const prisma = {
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'staff-1', companyId: 'c-1' }) },
    officeTask: {
      create: jest.fn().mockResolvedValue(task(OfficeTaskStatus.STARTED)),
      findUnique: jest.fn().mockResolvedValue(task(OfficeTaskStatus.STARTED)),
      update: jest.fn().mockResolvedValue(task(OfficeTaskStatus.IN_PROGRESS)),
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
});
