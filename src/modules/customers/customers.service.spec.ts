import { CustomersService } from './customers.service';
import { expect, it, jest, describe } from '@jest/globals';

describe('CustomersService profile', () => {
  it('includes the customer company slug for the customer app catalogue', async () => {
    const customer = { id: 'customer-1', company: { slug: 'north-company' } };
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue(customer) },
    };
    const service = new CustomersService(
      prisma as never,
      {} as never,
    );

    await service.getByUserId('user-1');

    expect(prisma.customer.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1' },
        include: expect.objectContaining({
          company: { select: { slug: true } },
        }),
      }),
    );
  });
});
