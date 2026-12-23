import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DevicePlatform } from '@prisma/client';
import * as webpush from 'web-push';
import type { PushSubscription } from 'web-push';
import { AppConfig } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';

/**
 * Firebase Cloud Messaging. The Firebase app is initialised lazily so the API
 * can boot (and the test suite run) without credentials. When Firebase is not
 * configured, deliveries degrade gracefully to in-app notifications only.
 */
@Injectable()
export class FcmService {
  private readonly logger = new Logger(FcmService.name);
  private app: import('firebase-admin/app').App | null = null;
  private initFailed = false;
  private readonly initialization: Promise<void>;
  private readonly webPushKeys: AppConfig['webPush'];
  private readonly webPushReady: boolean;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    const firebase =
      config.get<AppConfig['firebase']>('firebase') ??
      ({
        projectId: config.get<string>('FIREBASE_PROJECT_ID') || undefined,
        clientEmail: config.get<string>('FIREBASE_CLIENT_EMAIL') || undefined,
        privateKey: config.get<string>('FIREBASE_PRIVATE_KEY') || undefined,
      } satisfies AppConfig['firebase']);
    if (firebase?.projectId && firebase.clientEmail && firebase.privateKey) {
      this.initialization = this.initialise(firebase);
    } else {
      this.initialization = Promise.resolve();
      this.logger.warn('Firebase is not configured — push delivery disabled');
    }
    this.webPushKeys =
      config.get<AppConfig['webPush']>('webPush') ?? {
        publicKey: config.get<string>('VAPID_PUBLIC_KEY') || undefined,
        privateKey: config.get<string>('VAPID_PRIVATE_KEY') || undefined,
        subject: config.get<string>('VAPID_SUBJECT') || 'mailto:admin@specterra.in',
      };
    this.webPushReady = !!(this.webPushKeys.publicKey && this.webPushKeys.privateKey);
    if (!this.webPushReady) {
      this.logger.warn('VAPID keys are not configured — browser push disabled');
    }
  }

  private async initialise(firebase: NonNullable<AppConfig['firebase']>): Promise<void> {
    try {
      const { initializeApp, cert, getApps } = await import('firebase-admin/app');
      const { getMessaging } = await import('firebase-admin/messaging');
      if (getApps().length === 0) {
        this.app = initializeApp({
          credential: cert({
            projectId: firebase.projectId,
            clientEmail: firebase.clientEmail,
            privateKey: firebase.privateKey,
          }),
        });
      } else {
        this.app = getApps()[0] ?? null;
      }
      void getMessaging;
    } catch (error) {
      this.initFailed = true;
      this.logger.error(
        `Firebase initialisation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** VAPID public key browsers need to subscribe, or null when not configured. */
  webPushPublicKey(): string | null {
    return this.webPushReady ? this.webPushKeys.publicKey ?? null : null;
  }

  /**
   * Delivers a push to every active device of the user: Android/iOS through
   * Firebase Cloud Messaging, browsers through standard Web Push.
   */
  async sendToUser(
    userId: string,
    payload: { title: string; body: string; data?: Record<string, string> },
  ): Promise<number> {
    const tokens = await this.prisma.deviceToken.findMany({
      where: { userId, isActive: true },
      select: { id: true, token: true, platform: true },
    });
    if (tokens.length === 0) return 0;
    const web = tokens.filter((t) => t.platform === DevicePlatform.WEB);
    const mobile = tokens.filter((t) => t.platform !== DevicePlatform.WEB);
    const [mobileSent, webSent] = await Promise.all([
      this.sendFcm(mobile, payload),
      this.sendWebPush(web, payload),
    ]);
    return mobileSent + webSent;
  }

  /**
   * A data-only, high-priority push to the user's phones (no visible
   * notification): the app handles it in the background, e.g. to send its
   * live location. Browsers are skipped.
   */
  async sendSilentToUser(userId: string, data: Record<string, string>): Promise<number> {
    const tokens = await this.prisma.deviceToken.findMany({
      where: { userId, isActive: true, platform: { not: DevicePlatform.WEB } },
      select: { id: true, token: true },
    });
    if (tokens.length === 0) return 0;
    await this.initialization;
    if (!this.app || this.initFailed) return 0;
    try {
      const { getMessaging } = await import('firebase-admin/messaging');
      const response = await getMessaging().sendEachForMulticast({
        tokens: tokens.map((t) => t.token),
        data,
        // Wakes the app even when it is closed; expires quickly because a
        // late location is no use.
        android: { priority: 'high', ttl: 5 * 60 * 1000 },
        apns: {
          headers: { 'apns-priority': '5', 'apns-push-type': 'background' },
          payload: { aps: { 'content-available': 1 } },
        },
      });
      return response.successCount;
    } catch (error) {
      this.logger.error(
        `FCM silent send failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    }
  }

  private async sendFcm(
    tokens: { id: string; token: string }[],
    payload: { title: string; body: string; data?: Record<string, string> },
  ): Promise<number> {
    if (tokens.length === 0) return 0;
    await this.initialization;
    if (!this.app || this.initFailed) return 0;

    try {
      const { getMessaging } = await import('firebase-admin/messaging');
      const response = await getMessaging().sendEachForMulticast({
        tokens: tokens.map((t) => t.token),
        notification: { title: payload.title, body: payload.body },
        data: payload.data,
        android: {
          priority: 'high',
          notification: {
            channelId: 'general_notifications',
            sound: 'default',
          },
        },
        apns: {
          headers: { 'apns-priority': '10' },
          payload: { aps: { sound: 'default' } },
        },
      });

      const invalidIndices = response.responses
        .map((r, index) => {
          const code = r.error?.code;
          return code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token' ? index : -1;
        })
        .filter((index) => index >= 0);
      if (invalidIndices.length > 0) {
        await this.prisma.deviceToken.updateMany({
          where: { id: { in: invalidIndices.map((i) => tokens[i]?.id).filter(Boolean) } },
          data: { isActive: false },
        });
      }
      await this.prisma.deviceToken.updateMany({
        where: { id: { in: tokens.map((t) => t.id) } },
        data: { lastUsedAt: new Date() },
      });
      return response.successCount;
    } catch (error) {
      this.logger.error(
        `FCM send failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    }
  }

  private async sendWebPush(
    tokens: { id: string; token: string }[],
    payload: { title: string; body: string; data?: Record<string, string> },
  ): Promise<number> {
    if (tokens.length === 0 || !this.webPushReady) return 0;
    const body = JSON.stringify({ title: payload.title, body: payload.body, data: payload.data ?? {} });
    let sent = 0;
    const expired: string[] = [];
    await Promise.all(tokens.map(async ({ id, token }) => {
      let subscription: PushSubscription;
      try {
        subscription = JSON.parse(token) as PushSubscription;
      } catch {
        expired.push(id);
        return;
      }
      try {
        await webpush.sendNotification(subscription, body, {
          TTL: 24 * 60 * 60,
          urgency: 'high',
          vapidDetails: {
            subject: this.webPushKeys.subject,
            publicKey: this.webPushKeys.publicKey!,
            privateKey: this.webPushKeys.privateKey!,
          },
        });
        sent += 1;
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        // 404/410: the browser dropped the subscription.
        if (status === 404 || status === 410) expired.push(id);
        else this.logger.warn(`Web push failed (${status ?? 'network'}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    if (expired.length > 0) {
      await this.prisma.deviceToken.updateMany({ where: { id: { in: expired } }, data: { isActive: false } });
    }
    if (sent > 0) {
      await this.prisma.deviceToken.updateMany({
        where: { id: { in: tokens.map((t) => t.id).filter((id) => !expired.includes(id)) } },
        data: { lastUsedAt: new Date() },
      });
    }
    return sent;
  }

  async registerDevice(
    userId: string,
    token: string,
    platform: DevicePlatform,
    deviceName?: string,
  ): Promise<void> {
    await this.prisma.deviceToken.upsert({
      where: { userId_token: { userId, token } },
      create: { userId, token, platform, deviceName },
      update: { isActive: true, lastUsedAt: new Date(), deviceName: deviceName ?? undefined, platform },
    });
  }

  async removeDevice(userId: string, token: string): Promise<void> {
    await this.prisma.deviceToken.updateMany({
      where: { userId, token },
      data: { isActive: false },
    });
  }

  async listDevices(userId: string): Promise<unknown> {
    return this.prisma.deviceToken.findMany({
      where: { userId, isActive: true },
      orderBy: { lastUsedAt: 'desc' },
      select: { id: true, platform: true, deviceName: true, lastUsedAt: true, createdAt: true },
    });
  }
}
