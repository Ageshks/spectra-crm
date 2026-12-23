import { describe, expect, it, jest } from '@jest/globals';
import { LIVE_TICKET_TTL_MS, signLiveTicket, verifyLiveTicket } from './attendance-live-ticket';
import { AttendanceService } from './attendance.service';

const secret = 'test-secret-1234567890';
const id = '11111111-2222-4333-8444-555555555555';

describe('live location ticket', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0);
  const expires = now + LIVE_TICKET_TTL_MS;
  const signature = signLiveTicket(secret, id, expires);

  it('accepts its own signature until it expires', () => {
    expect(verifyLiveTicket(secret, id, expires, signature, now)).toBe(true);
    expect(verifyLiveTicket(secret, id, expires, signature, expires + 1)).toBe(false);
  });

  it('refuses another day, a changed expiry or a forged signature', () => {
    expect(verifyLiveTicket(secret, '99999999-2222-4333-8444-555555555555', expires, signature, now)).toBe(false);
    expect(verifyLiveTicket(secret, id, expires + 60_000, signature, now)).toBe(false);
    expect(verifyLiveTicket('other-secret-1234567890', id, expires, signature, now)).toBe(false);
    expect(verifyLiveTicket(secret, id, expires, 'x'.repeat(43), now)).toBe(false);
  });

  it('refuses an expiry too far ahead', () => {
    const far = now + LIVE_TICKET_TTL_MS * 10;
    expect(verifyLiveTicket(secret, id, far, signLiveTicket(secret, id, far), now)).toBe(false);
  });
});

describe('AttendanceService live location from the phone', () => {
  const setup = () => {
    const prisma = { attendance: { updateMany: jest.fn().mockResolvedValue({ count: 1 } as never) } };
    const config = { get: jest.fn((key: string) => (key === 'jwt.accessSecret' ? secret : undefined)) };
    const service = new AttendanceService(
      prisma as never, {} as never, {} as never, {} as never, {} as never, config as never,
    );
    return { service, prisma };
  };

  it('stores the location sent with a valid ticket on the open day', async () => {
    const { service, prisma } = setup();
    const ticket = service.liveLocationTicket(id);
    expect(ticket.type).toBe('LIVE_LOCATION_REQUEST');
    await expect(service.reportLiveLocation({
      attendanceId: id, latitude: 9.59, longitude: 76.52, expires: ticket.expires, signature: ticket.signature,
    })).resolves.toEqual({ recorded: true });
    expect(prisma.attendance.updateMany).toHaveBeenCalledWith({
      where: { id, checkInTime: { not: null }, checkOutTime: null },
      data: expect.objectContaining({ lastLatitude: 9.59, lastLongitude: 76.52, lastLocationAt: expect.any(Date) }),
    });
  });

  it('refuses a forged ticket', async () => {
    const { service, prisma } = setup();
    const ticket = service.liveLocationTicket(id);
    await expect(service.reportLiveLocation({
      attendanceId: id, latitude: 9.59, longitude: 76.52, expires: ticket.expires, signature: 'A'.repeat(43),
    })).rejects.toThrow('expired');
    expect(prisma.attendance.updateMany).not.toHaveBeenCalled();
  });
});
