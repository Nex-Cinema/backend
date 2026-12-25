import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Request, RequestHandler } from 'express';
import { sendError } from '../../../utils/response';

// Only the isolated loopback demo opts into this extra channel. It has no
// customer identity and cannot grant access to seats, history or payments.
// The secret is supplied by the private server, never by browser JavaScript.
const previewKey = () => {
  const file = process.env.NEX_PREVIEW_VOICE_KEY_FILE;
  if (!file || process.env.BIND_HOST !== '127.0.0.1') return;
  try {
    const key = readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(key) ? Buffer.from(key) : undefined;
  } catch {
    // A missing or unreadable optional credential disables preview only.
    return undefined;
  }
};
const key = previewKey();
export const privatePreview = (req: Request) => {
  if (!key || req.socket.remoteAddress !== '127.0.0.1') return false;
  const supplied = Buffer.from(req.get('X-Nex-Preview') || '');
  return supplied.length === key.length && timingSafeEqual(supplied, key);
};
export const requirePreview: RequestHandler = (req, res, next) => {
  if (privatePreview(req)) return next();
  sendError(res, 'Chỉ dùng trên bản xem trước riêng tư.', 401);
};
