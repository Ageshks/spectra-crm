import { createHmac, timingSafeEqual } from 'crypto';

/** How long the phone may answer an end-of-day live location request. */
export const LIVE_TICKET_TTL_MS = 20 * 60_000;

const message = (attendanceId: string, expiresAt: number): string =>
  `live-location:${attendanceId}:${expiresAt}`;

/**
 * Signs a live location request for one attendance day, so the phone can
 * answer it from the background without its login session (no token refresh).
 */
export function signLiveTicket(secret: string, attendanceId: string, expiresAt: number): string {
  return createHmac('sha256', secret).update(message(attendanceId, expiresAt)).digest('base64url');
}

export function verifyLiveTicket(
  secret: string,
  attendanceId: string,
  expiresAt: number,
  signature: string,
  now = Date.now(),
): boolean {
  if (!Number.isFinite(expiresAt) || expiresAt < now || expiresAt > now + LIVE_TICKET_TTL_MS) return false;
  const expected = Buffer.from(signLiveTicket(secret, attendanceId, expiresAt));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
