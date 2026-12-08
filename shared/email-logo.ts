// Logo attached to notification emails: the uploaded branding logo when it is a
// PNG or JPEG (WebP isn't shown by several mail clients), otherwise the built-in
// logo. Best effort: a failure to read the bucket falls back to the built-in one.

import { DEFAULT_LOGO_BASE64 } from './default-logo';
import type { AttachmentPart } from './mime';

export const BRANDING_LOGO_KEY = 'branding/logo';

function fromBase64(value: string): Uint8Array {
  const bin = atob(value);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function notificationLogo(bucket: R2Bucket | undefined): Promise<AttachmentPart> {
  try {
    const branded = await bucket?.get(BRANDING_LOGO_KEY);
    const type = branded?.httpMetadata?.contentType ?? '';
    if (branded && (type === 'image/png' || type === 'image/jpeg')) {
      return { filename: type === 'image/png' ? 'logo.png' : 'logo.jpg', contentType: type, bytes: new Uint8Array(await branded.arrayBuffer()), contentId: 'logo', disposition: 'inline' };
    }
    await branded?.body.cancel();
  } catch {
    // fall through to the built-in logo
  }
  return { filename: 'logo.png', contentType: 'image/png', bytes: fromBase64(DEFAULT_LOGO_BASE64), contentId: 'logo', disposition: 'inline' };
}
