import { Role } from '@prisma/client';
import { describe, expect, it, jest } from '@jest/globals';
import { ServicesService } from '../services/services.service';
import { ServiceCategoriesService } from './service-categories.service';

const admin = { id: 'u1', role: Role.ADMIN, companyId: 'c1' } as never;

// Loose mocks: each test sets only what it needs.
const fn = (value?: unknown): jest.Mock<(...args: any[]) => Promise<any>> =>
  jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue(value);

const setup = () => {
  const prisma = {
    serviceCategory: {
      findFirst: fn(),
      findUnique: fn(),
      findMany: fn([]),
      count: fn(0),
      create: fn({ id: 'new' }),
      update: fn({ id: 'cat' }),
    },
    service: {
      count: fn(0),
      findFirst: fn(),
      findMany: fn([]),
      create: fn({ id: 'svc' }),
      update: fn({ id: 'svc' }),
    },
    $transaction: jest.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
  };
  const audit = { log: jest.fn() };
  return {
    prisma,
    categories: new ServiceCategoriesService(prisma as never, audit as never),
    services: new ServicesService(prisma as never, audit as never, {} as never),
  };
};

const main = { id: 'main', companyId: 'c1', parentId: null, isActive: true, name: 'Water' };
const child = { id: 'sub', companyId: 'c1', parentId: 'main', isActive: true, name: 'RO' };

describe('service subcategories', () => {
  it('creates a subcategory under a main category', async () => {
    const { prisma, categories } = setup();
    prisma.serviceCategory.findFirst.mockResolvedValue(main);
    await categories.create({ name: 'RO', parentId: 'main' }, admin);
    expect(prisma.serviceCategory.create).toHaveBeenCalledWith({ data: { name: 'RO', parentId: 'main', companyId: 'c1' } });
  });

  it('refuses a third level', async () => {
    const { prisma, categories } = setup();
    prisma.serviceCategory.findFirst.mockResolvedValue(child);
    await expect(categories.create({ name: 'x', parentId: 'sub' }, admin)).rejects.toThrow('cannot have its own');
    expect(prisma.serviceCategory.create).not.toHaveBeenCalled();
  });

  it('refuses a main category that is missing or from another company', async () => {
    const { prisma, categories } = setup();
    prisma.serviceCategory.findFirst.mockResolvedValue(null);
    await expect(categories.create({ name: 'x', parentId: 'other' }, admin)).rejects.toThrow('does not exist');
  });

  it('does not move a category that has subcategories under another one', async () => {
    const { prisma, categories } = setup();
    prisma.serviceCategory.findFirst.mockResolvedValue(main);
    prisma.serviceCategory.count.mockResolvedValue(2);
    await expect(categories.update('main', { parentId: 'main2' }, admin)).rejects.toThrow('has subcategories');
  });

  it('refuses to remove a category in use, by delete or by update', async () => {
    const { prisma, categories } = setup();
    prisma.serviceCategory.findFirst.mockResolvedValue(main);
    prisma.serviceCategory.count.mockResolvedValue(1);
    await expect(categories.deactivate('main', admin)).rejects.toThrow('1 subcategory first');
    prisma.serviceCategory.count.mockResolvedValue(0);
    prisma.service.count.mockResolvedValue(3);
    await expect(categories.update('main', { isActive: false }, admin)).rejects.toThrow('3 services first');
    expect(prisma.serviceCategory.update).not.toHaveBeenCalled();
  });

  it('only accepts a subcategory for a new service', async () => {
    const { prisma, services } = setup();
    prisma.serviceCategory.findUnique.mockResolvedValue(main);
    await expect(services.create({ name: 's', categoryId: 'main', basePrice: 1 }, admin)).rejects.toThrow('Choose a subcategory');
    prisma.serviceCategory.findUnique.mockResolvedValue(child);
    await services.create({ name: 's', categoryId: 'sub', basePrice: 1 }, admin);
    expect(prisma.service.create).toHaveBeenCalledTimes(1);
  });

  it('still edits a service left directly under a main category', async () => {
    const { prisma, services } = setup();
    prisma.service.findFirst.mockResolvedValue({ id: 'svc', companyId: 'c1', categoryId: 'main', basePrice: 1 });
    await services.update('svc', { name: 'renamed', categoryId: 'main' }, admin);
    expect(prisma.service.update).toHaveBeenCalled();
  });

  it('filters services by a main category including its subcategories', async () => {
    const { prisma, services } = setup();
    await services.list({ categoryId: 'main' });
    expect(prisma.service.findMany.mock.calls[0][0].where.category).toEqual({ OR: [{ id: 'main' }, { parentId: 'main' }] });
  });
});
