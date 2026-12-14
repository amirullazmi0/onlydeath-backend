import {
  BadRequestException,
  Controller,
  Injectable,
  Module,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { ResponseMessage } from '../common/decorators/message.decorator.js';

export const MAX_UPLOAD_SIZE = 5 * 1024 * 1024;
const MAX_SIZE = MAX_UPLOAD_SIZE;
const ALLOWED = ['image/jpeg', 'image/png', 'image/webp'];
const ALLOWED_DOCUMENTS = ['application/pdf', 'image/jpeg', 'image/png'];
/** Payment proofs and chat attachments from buyers */
export const ALLOWED_ATTACHMENTS = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

/** The type the file's first bytes prove, so a renamed file cannot pass as an image. */
const sniff = (buf: Buffer) => {
  if (buf.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
};

/** Refuses a missing file, or one whose declared and actual type are not both allowed. */
export const assertFile = (file: Express.Multer.File | undefined, allowed: string[], message: string) => {
  if (!file) throw new BadRequestException('File is required');
  if (!allowed.includes(file.mimetype) || sniff(file.buffer) !== file.mimetype) {
    throw new BadRequestException(message);
  }
  return file;
};

@Injectable()
export class ImageKitService {
  constructor(private readonly config: ConfigService) {}

  /** Uploads via ImageKit REST API (basic auth with the private key). */
  async upload(file: Express.Multer.File) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file.buffer)], { type: file.mimetype }), file.originalname);
    // Random name: buyer files must not be found by guessing their original names
    form.append('fileName', `${randomUUID()}${extname(file.originalname).toLowerCase()}`);
    form.append('folder', this.config.get('IMAGEKIT_FOLDER') ?? '/onlydeath');
    form.append('useUniqueFileName', 'true');

    const auth = Buffer.from(`${this.config.getOrThrow('IMAGEKIT_PRIVATE_KEY')}:`).toString('base64');
    const res = await fetch('https://upload.imagekit.io/api/v1/files/upload', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}` },
      body: form,
    });
    const body = (await res.json()) as { url?: string; fileId?: string; message?: string };
    if (!res.ok || !body.url) {
      throw new BadRequestException(body.message ?? 'Upload failed');
    }
    return { url: body.url, file_id: body.fileId };
  }
}

@Controller('uploads')
export class UploadsController {
  constructor(private readonly imagekit: ImageKitService) {}

  @Post()
  @ResponseMessage('Image uploaded')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_SIZE } }))
  upload(@UploadedFile() file?: Express.Multer.File) {
    return this.imagekit.upload(assertFile(file, ALLOWED, 'Image must be JPG, PNG or WEBP'));
  }

  /** Shipping paperwork for manual international orders. */
  @Post('document')
  @ResponseMessage('Document uploaded')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_SIZE } }))
  uploadDocument(@UploadedFile() file?: Express.Multer.File) {
    return this.imagekit.upload(assertFile(file, ALLOWED_DOCUMENTS, 'Document must be PDF, JPG or PNG'));
  }
}

@Module({
  controllers: [UploadsController],
  providers: [ImageKitService],
  exports: [ImageKitService],
})
export class UploadsModule {}
