import { Role } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { LocalServiceImageStorageService } from '../../common/uploads/uploads.module';
import { ServicesService } from './services.service';

const admin = { id: 'u1', role: Role.ADMIN, companyId: 'c1' } as never;

const fn = (value?: unknown): jest.Mock<(...args: any[]) => Promise<any>> =>
  jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue(value);

const exists = (path: string) => access(path).then(() => true, () => false);

const pngFile = async (width = 2400, height = 1600): Promise<Express.Multer.File> => {
  const buffer = await sharp({
    create: { width, height, channels: 3, background: { r: 20, g: 120, b: 90 } },
  }).png().toBuffer();
  return { buffer, mimetype: 'image/png', size: buffer.length, originalname: 'pump.png' } as Express.Multer.File;
};

describe('ServicesService photos', () => {
  let root: string;
  let storage: LocalServiceImageStorageService;
  let prisma: {
    service: { findFirst: ReturnType<typeof fn>; update: ReturnType<typeof fn>; delete: ReturnType<typeof fn> };
  };
  let audit: { log: jest.Mock };
  let services: ServicesService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'spectra-service-images-'));
    storage = new LocalServiceImageStorageService({ get: (key: string) => (key === 'UPLOAD_STORAGE_DIR' ? root : undefined) } as never);
    prisma = {
      service: {
        findFirst: fn({ id: 's1', companyId: 'c1', image: null }),
        update: jest.fn(async ({ data }: { data: { image: string | null } }) => ({ id: 's1', image: data.image })) as never,
        delete: fn({ id: 's1' }),
      },
    };
    audit = { log: jest.fn() };
    services = new ServicesService(prisma as never, audit as never, storage);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('stores an uploaded photo as a resized JPEG and saves its link on the service', async () => {
    const result = (await services.setImage('s1', await pngFile(), admin)) as { image: string };

    expect(result.image).toMatch(/^\/api\/v1\/services\/images\/[0-9a-f-]+\.jpg$/);
    const stored = await readFile(join(root, 'service-images', result.image.split('/').pop()!));
    const meta = await sharp(stored).metadata();
    expect(meta.format).toBe('jpeg');
    expect(Math.max(meta.width!, meta.height!)).toBe(1600);
    expect(prisma.service.findFirst).toHaveBeenCalledWith({ where: { id: 's1', companyId: 'c1' } });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'UPDATE_SERVICE_IMAGE' }));

    const fileName = result.image.split('/').pop()!;
    expect(await services.readImage(fileName)).toEqual(stored);
  });

  it('only reads stored photo names through the public link', async () => {
    await expect(services.readImage('../../etc/passwd')).rejects.toThrow('Photo not found');
    await expect(services.readImage('00000000-0000-0000-0000-000000000000.jpg')).rejects.toThrow('Photo not found');
  });

  it('deletes the old stored photo when it is replaced or removed', async () => {
    const first = (await services.setImage('s1', await pngFile(800, 600), admin)) as { image: string };
    const firstPath = join(root, 'service-images', first.image.split('/').pop()!);
    prisma.service.findFirst.mockResolvedValue({ id: 's1', companyId: 'c1', image: first.image });

    const second = (await services.setImage('s1', await pngFile(800, 600), admin)) as { image: string };
    const secondPath = join(root, 'service-images', second.image.split('/').pop()!);
    expect(await exists(firstPath)).toBe(false);
    expect(await exists(secondPath)).toBe(true);

    prisma.service.findFirst.mockResolvedValue({ id: 's1', companyId: 'c1', image: second.image });
    const removed = (await services.removeImage('s1', admin)) as { image: string | null };
    expect(removed.image).toBeNull();
    expect(await exists(secondPath)).toBe(false);
  });

  it('leaves a photo link that points elsewhere alone when removing it', async () => {
    prisma.service.findFirst.mockResolvedValue({ id: 's1', companyId: 'c1', image: 'https://cdn.example.com/a.jpg' });
    await expect(services.removeImage('s1', admin)).resolves.toEqual({ id: 's1', image: null });
  });

  it('refuses a missing file, a non-image and a file over 5 MB', async () => {
    await expect(services.setImage('s1', undefined, admin)).rejects.toThrow('Choose a photo to upload');
    const pdf = { buffer: Buffer.from('%PDF'), mimetype: 'application/pdf', size: 4 } as Express.Multer.File;
    await expect(services.setImage('s1', pdf, admin)).rejects.toThrow('Invalid image type');
    const big = { ...(await pngFile(10, 10)), size: 6 * 1024 * 1024 };
    await expect(services.setImage('s1', big, admin)).rejects.toThrow('File too large');
    expect(prisma.service.update).not.toHaveBeenCalled();
  });

  it('refuses a file that claims to be an image but is not one', async () => {
    const fake = { buffer: Buffer.from('not really'), mimetype: 'image/jpeg', size: 10 } as Express.Multer.File;
    await expect(services.setImage('s1', fake, admin)).rejects.toThrow('could not be read as an image');
    expect(prisma.service.update).not.toHaveBeenCalled();
  });

  it('does not touch another company’s service', async () => {
    prisma.service.findFirst.mockResolvedValue(null);
    await expect(services.setImage('s1', await pngFile(10, 10), admin)).rejects.toThrow('Service not found');
    expect(prisma.service.update).not.toHaveBeenCalled();
  });
});
