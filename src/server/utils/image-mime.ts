/**
 * Binary magic-byte image MIME detection and normalization.
 *
 * IM channels (e.g. WeChat via OpenClaw) frequently download decrypted images
 * without filenames or concrete MIME types (passing `undefined` or `image/*`).
 * Falling back to `image/jpeg` when the payload is actually a PNG screenshot
 * causes strict multimodal backends (Antigravity ACP `-32602`, Anthropic
 * Messages API HTTP 400, etc.) to reject the request. Sniffing magic bytes
 * ensures every runtime and storage layer always sees the true image MIME type.
 */

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

/**
 * Inspect leading binary magic bytes to identify a concrete image MIME type.
 * Returns `null` when the bytes do not match a known image signature.
 */
export function detectImageMimeFromBuffer(data: Uint8Array): string | null {
  if (
    data.length >= 8
    && data[0] === 0x89
    && data[1] === 0x50
    && data[2] === 0x4e
    && data[3] === 0x47
    && data[4] === 0x0d
    && data[5] === 0x0a
    && data[6] === 0x1a
    && data[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    data.length >= 6
    && data[0] === 0x47
    && data[1] === 0x49
    && data[2] === 0x46
    && data[3] === 0x38
    && (data[4] === 0x37 || data[4] === 0x39)
    && data[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    data.length >= 12
    && data[0] === 0x52
    && data[1] === 0x49
    && data[2] === 0x46
    && data[3] === 0x46
    && data[8] === 0x57
    && data[9] === 0x45
    && data[10] === 0x42
    && data[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Detect image MIME type from a base64-encoded string by decoding only the
 * leading header bytes (avoids allocating a full decoded buffer for large images).
 */
export function detectImageMimeFromBase64(base64: string): string | null {
  if (!base64) return null;
  const trimmed = base64.trimStart();
  if (!trimmed) return null;
  // 24 base64 chars decode to 18 raw bytes — enough for all 12-byte signatures.
  const head = trimmed.slice(0, 24);
  if (head.length < 4) return null;
  try {
    return detectImageMimeFromBuffer(Buffer.from(head, 'base64'));
  } catch {
    return null;
  }
}

/**
 * Normalize an image MIME type using binary magic bytes as the source of truth.
 * When magic bytes match a concrete image format (PNG/JPEG/GIF/WebP), that
 * format overrides missing, wildcard (`image/*`), or mismatched declarations
 * (e.g. PNG bytes labeled `image/jpeg`).
 */
export function normalizeImageMimeType(
  declaredMime: string | undefined,
  data: Uint8Array | string,
): string {
  const sniffed = typeof data === 'string'
    ? detectImageMimeFromBase64(data)
    : detectImageMimeFromBuffer(data);
  if (sniffed) return sniffed;
  const trimmed = declaredMime?.trim().toLowerCase();
  if (trimmed === 'image/jpg') return 'image/jpeg';
  return trimmed || 'application/octet-stream';
}

/** Return canonical file extension (including leading dot) for a known image MIME. */
export function imageExtFromMime(mimeType: string | undefined): string {
  if (!mimeType) return '';
  return MIME_TO_EXT[mimeType.trim().toLowerCase()] ?? '';
}
