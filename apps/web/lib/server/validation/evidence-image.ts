import sharp from 'sharp';
import { BadRequestError } from '../errors';

export async function validateEvidenceImage(bytes: Buffer, mimeType: string) {
  try {
    const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 25_000_000 });
    const { format } = await image.metadata();
    if (!format || `image/${format}` !== mimeType) throw new Error('Image format mismatch');
    await image.resize(1, 1).raw().toBuffer();
  } catch {
    throw new BadRequestError('The photo is unreadable, too large to decode, or does not match its file type. Upload a valid JPEG, PNG, or WebP photo.');
  }
}
