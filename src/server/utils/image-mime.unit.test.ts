import { describe, expect, it } from 'vitest';
import {
  detectImageMimeFromBase64,
  detectImageMimeFromBuffer,
  imageExtFromMime,
  normalizeImageMimeType,
} from './image-mime';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF89_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'ascii');
const WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'ascii');

describe('image-mime magic-byte detection', () => {
  it('detects PNG, JPEG, GIF, and WebP from raw buffers and base64', () => {
    expect(detectImageMimeFromBuffer(PNG_BYTES)).toBe('image/png');
    expect(detectImageMimeFromBuffer(JPEG_BYTES)).toBe('image/jpeg');
    expect(detectImageMimeFromBuffer(GIF89_BYTES)).toBe('image/gif');
    expect(detectImageMimeFromBuffer(WEBP_BYTES)).toBe('image/webp');
    expect(detectImageMimeFromBuffer(Buffer.from('plain text'))).toBeNull();

    expect(detectImageMimeFromBase64(PNG_BYTES.toString('base64'))).toBe('image/png');
    expect(detectImageMimeFromBase64(JPEG_BYTES.toString('base64'))).toBe('image/jpeg');
    expect(detectImageMimeFromBase64(GIF89_BYTES.toString('base64'))).toBe('image/gif');
    expect(detectImageMimeFromBase64(WEBP_BYTES.toString('base64'))).toBe('image/webp');
    expect(detectImageMimeFromBase64('')).toBeNull();
  });

  it('overrides mislabeled or wildcard MIME types with the true binary format', () => {
    // WeChat PNG screenshots arrive with MediaType=image/* and fallback image/jpeg
    expect(normalizeImageMimeType('image/jpeg', PNG_BYTES)).toBe('image/png');
    expect(normalizeImageMimeType('image/*', PNG_BYTES)).toBe('image/png');
    expect(normalizeImageMimeType('image/jpeg', PNG_BYTES.toString('base64'))).toBe('image/png');
    expect(normalizeImageMimeType('application/octet-stream', WEBP_BYTES)).toBe('image/webp');
    expect(normalizeImageMimeType('image/png', JPEG_BYTES)).toBe('image/jpeg');
    expect(normalizeImageMimeType('image/jpg', Buffer.from('unknown'))).toBe('image/jpeg');
    expect(normalizeImageMimeType(undefined, Buffer.from('unknown'))).toBe('application/octet-stream');
  });

  it('maps canonical image MIME types to file extensions', () => {
    expect(imageExtFromMime('image/png')).toBe('.png');
    expect(imageExtFromMime('image/jpeg')).toBe('.jpg');
    expect(imageExtFromMime('image/gif')).toBe('.gif');
    expect(imageExtFromMime('image/webp')).toBe('.webp');
    expect(imageExtFromMime('application/octet-stream')).toBe('');
  });
});
