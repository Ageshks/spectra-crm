import { BadRequestException, Global, Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { AppConfig } from '../../config/configuration';
import { ALLOWED_IMAGE_EXTENSIONS, ALLOWED_IMAGE_MIME_TYPES } from '../constants';
import sharp from 'sharp';

export interface UploadedImage {
  imageUrl: string;
  thumbnailUrl?: string;
  publicId: string;
  format: string;
  bytes: number;
  width?: number;
  height?: number;
}

export const validateImageFile = (
  file: Express.Multer.File,
  maxSize: number,
): void => {
  const allowedMimes = ALLOWED_IMAGE_MIME_TYPES as unknown as string[];
  if (!allowedMimes.includes(file.mimetype)) {
    throw new BadRequestException(
      `Invalid image type. Allowed: ${ALLOWED_IMAGE_EXTENSIONS.join(', ').toUpperCase()}`,
    );
  }
  if (file.size > maxSize) {
    throw new BadRequestException(
      `File too large. Maximum size is ${Math.round(maxSize / 1024 / 1024)} MB`,
    );
  }
  if (!file.buffer || file.buffer.length === 0) {
    throw new BadRequestException('Empty file upload');
  }
};

export const WORK_PHOTO_URL_PREFIX = '/uploads/work-photos/';
/**
 * Service photos are public (the catalogue is) and are served by the API
 * itself, because the web server only forwards /api to the backend.
 */
export const serviceImageUrlPrefix = (apiPrefix = process.env.API_PREFIX ?? 'api/v1'): string =>
  `/${apiPrefix.replace(/^\/+|\/+$/g, '')}/services/images/`;

const uploadRoot = (storageRoot?: string): string =>
  resolve(storageRoot ?? process.env.UPLOAD_STORAGE_DIR ?? join(process.cwd(), 'storage', 'uploads'));

export const getWorkPhotoStorageDirectory = (storageRoot?: string): string =>
  join(uploadRoot(storageRoot), 'work-photos');

export const getServiceImageStorageDirectory = (storageRoot?: string): string =>
  join(uploadRoot(storageRoot), 'service-images');

/**
 * Keeps images on the server's own storage volume, served under a fixed
 * /uploads/<folder>/ path. Images are re-encoded as JPEG and shrunk to fit
 * the given size, so the original upload is never stored as sent.
 */
abstract class LocalImageStorage {
  protected constructor(
    private readonly storageDirectory: string,
    private readonly urlPrefix: string,
    private readonly maxDimension: number,
  ) {}

  protected get prefix(): string {
    return this.urlPrefix;
  }

  async save(file: Express.Multer.File): Promise<UploadedImage> {
    const { data, info } = await sharp(file.buffer)
      .rotate()
      .resize(this.maxDimension, this.maxDimension, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    const fileName = `${randomUUID()}.jpg`;
    await mkdir(this.storageDirectory, { recursive: true, mode: 0o750 });
    await writeFile(join(this.storageDirectory, fileName), data, { flag: 'wx', mode: 0o640 });

    const imageUrl = `${this.urlPrefix}${fileName}`;
    return {
      imageUrl,
      thumbnailUrl: imageUrl,
      publicId: fileName,
      format: 'jpg',
      bytes: data.length,
      width: info.width,
      height: info.height,
    };
  }

  /** The stored file name for a URL this storage handed out, otherwise null. */
  private fileNameOf(imageUrl: string): string | null {
    let pathname = imageUrl;
    if (/^https?:\/\//i.test(imageUrl)) {
      try {
        pathname = new URL(imageUrl).pathname;
      } catch {
        return null;
      }
    }
    if (!pathname.startsWith(this.urlPrefix)) return null;
    const fileName = decodeURIComponent(pathname.slice(this.urlPrefix.length));
    if (!fileName || basename(fileName) !== fileName) return null;
    return fileName;
  }

  owns(imageUrl: string | null | undefined): boolean {
    return !!imageUrl && this.fileNameOf(imageUrl) !== null;
  }

  async delete(imageUrl: string): Promise<void> {
    const fileName = this.fileNameOf(imageUrl);
    if (!fileName) return;
    try {
      await unlink(join(this.storageDirectory, fileName));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async read(imageUrl: string): Promise<Buffer | null> {
    const fileName = this.fileNameOf(imageUrl);
    if (!fileName) return null;
    try {
      return await readFile(join(this.storageDirectory, fileName));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
}

@Injectable()
export class LocalWorkPhotoStorageService extends LocalImageStorage {
  constructor(config: ConfigService) {
    super(getWorkPhotoStorageDirectory(config.get<string>('UPLOAD_STORAGE_DIR')), WORK_PHOTO_URL_PREFIX, 1920);
  }
}

@Injectable()
export class LocalServiceImageStorageService extends LocalImageStorage {
  constructor(config: ConfigService) {
    super(
      getServiceImageStorageDirectory(config.get<string>('UPLOAD_STORAGE_DIR')),
      serviceImageUrlPrefix(config.get<string>('API_PREFIX') ?? undefined),
      1600,
    );
  }

  /** The stored photo for a file name from a service image link, or null. */
  readFile(fileName: string): Promise<Buffer | null> {
    if (!/^[0-9a-f-]{36}\.jpg$/i.test(fileName)) return Promise.resolve(null);
    return this.read(`${this.prefix}${fileName}`);
  }
}

/**
 * Reusable Cloudinary service (§22). Configured purely from env vars, degrades
 * gracefully when credentials are absent: local dev / tests that never
 * configure Cloudinary get a deterministic local URL instead of a crash.
 */
@Injectable()
export class CloudinaryService {
  private readonly logger = new Logger(CloudinaryService.name);
  private configured = false;

  constructor(config: ConfigService) {
    const cloudinary =
      config.get<AppConfig['cloudinary']>('cloudinary') ??
      ({
        cloudName: config.get<string>('CLOUDINARY_CLOUD_NAME'),
        apiKey: config.get<string>('CLOUDINARY_API_KEY'),
        apiSecret: config.get<string>('CLOUDINARY_API_SECRET'),
      } satisfies AppConfig['cloudinary']);
    if (cloudinary?.cloudName && cloudinary.apiKey && cloudinary.apiSecret) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { v2 } = require('cloudinary');
      v2.config({
        cloud_name: cloudinary.cloudName,
        api_key: cloudinary.apiKey,
        api_secret: cloudinary.apiSecret,
        secure: true,
      });
      this.configured = true;
    } else {
      this.logger.warn('Cloudinary is not configured — uploads use local fallback URLs');
    }
  }

  isConfigured(): boolean {
    return this.configured;
  }

  private localFallback(folder: string, originalName: string): UploadedImage {
    const safe = originalName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const publicId = `${folder}/${Date.now()}-${safe}`;
    const imageUrl = `/uploads/${publicId}`;
    return { imageUrl, thumbnailUrl: imageUrl, publicId, format: 'jpg', bytes: 0 };
  }

  async uploadImage(
    file: Express.Multer.File,
    folder = 'spectra',
    compress = false,
  ): Promise<UploadedImage> {
    const uploadBuffer = compress
      ? await sharp(file.buffer)
          .rotate()
          .resize(1920, 1920, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82, mozjpeg: true })
          .toBuffer()
      : file.buffer;
    if (!this.configured) {
      return this.localFallback(folder, file.originalname || 'image.jpg');
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { v2 } = require('cloudinary');
    const publicId = `${folder}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise<UploadedImage>((resolve, reject) => {
      const stream = v2.uploader.upload_stream(
        {
          public_id: publicId,
          folder: undefined,
          resource_type: 'image',
          transformation: [{ quality: 'auto', fetch_format: 'auto' }],
        },
        (
          error: Error | undefined,
          result: Record<string, unknown> | undefined,
        ) => {
          if (error || !result) {
            this.logger.error(`Cloudinary upload failed: ${String(error)}`);
            reject(new Error('Image upload failed'));
            return;
          }
          const imageUrl = String(result.secure_url ?? result.url ?? '');
          resolve({
            imageUrl,
            thumbnailUrl: this.generateSecureUrl(imageUrl, 'thumbnail'),
            publicId: String(result.public_id ?? publicId),
            format: String(result.format ?? 'jpg'),
            bytes: Number(result.bytes ?? file.size),
            width: result.width as number | undefined,
            height: result.height as number | undefined,
          });
        },
      );
      stream.end(uploadBuffer);
    });
  }

  async deleteImage(publicId: string): Promise<void> {
    if (!this.configured) return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { v2 } = require('cloudinary');
      await v2.uploader.destroy(publicId);
    } catch (error) {
      this.logger.warn(`Cloudinary delete failed for ${publicId}: ${String(error)}`);
    }
  }

  generateSecureUrl(imageUrl: string, variant: 'thumbnail' | 'medium' | 'original'): string {
    if (!imageUrl || !this.configured) return imageUrl;
    if (variant === 'original') return imageUrl;
    // Insert a Cloudinary transformation segment after /upload/.
    const marker = '/upload/';
    const idx = imageUrl.indexOf(marker);
    if (idx === -1) return imageUrl;
    const transform =
      variant === 'thumbnail' ? 'c_thumb,w_300,h_300' : 'c_limit,w_1024';
    return `${imageUrl.slice(0, idx + marker.length)}${transform}/${imageUrl.slice(idx + marker.length)}`;
  }
}

@Global()
@Module({
  providers: [CloudinaryService, LocalWorkPhotoStorageService, LocalServiceImageStorageService],
  exports: [CloudinaryService, LocalWorkPhotoStorageService, LocalServiceImageStorageService],
})
export class UploadsModule {}
