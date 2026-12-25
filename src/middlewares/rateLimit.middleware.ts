import { NextFunction, Request, Response } from 'express';

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  message: string;
  keyGenerator?: (req: Request) => string;
}

export interface RateLimiterMiddleware {
  (req: Request, res: Response, next: NextFunction): void;
  reset: () => void;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

const getClientIp = (req: Request): string =>
  req.ip || req.socket?.remoteAddress || 'unknown';

const normalizeKeyPart = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

/**
 * Lightweight fixed-window in-memory rate limiter suitable for single-instance deployment.
 * Automatically disabled in Jest tests unless ENABLE_RATE_LIMIT_IN_TEST === 'true'.
 */
export const createRateLimiter = (options: RateLimiterOptions): RateLimiterMiddleware => {
  const buckets = new Map<string, BucketEntry>();
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }, Math.min(Math.max(options.windowMs, 10_000), 60_000));
  cleanupTimer.unref?.();

  const middleware = ((req: Request, res: Response, next: NextFunction): void => {
    if (process.env.NODE_ENV === 'test' && process.env.ENABLE_RATE_LIMIT_IN_TEST !== 'true') {
      next();
      return;
    }

    const now = Date.now();
    const key = options.keyGenerator ? options.keyGenerator(req) : getClientIp(req);
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    if (existing.count >= options.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        success: false,
        message: options.message,
      });
      return;
    }

    existing.count += 1;
    next();
  }) as RateLimiterMiddleware;

  middleware.reset = () => {
    buckets.clear();
  };

  return middleware;
};

export const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  message: 'Bạn đã thử đăng nhập quá nhiều lần. Vui lòng thử lại sau ít phút.',
  keyGenerator: (req) => `login:${getClientIp(req)}:${normalizeKeyPart(req.body?.TenDangNhap)}`,
});

export const forgotPasswordRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  message: 'Bạn đã yêu cầu gửi mã OTP quá nhiều lần. Vui lòng thử lại sau ít phút.',
  keyGenerator: (req) => `forgot:${getClientIp(req)}:${normalizeKeyPart(req.body?.Email)}`,
});

export const otpVerifyRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  message: 'Bạn đã gửi yêu cầu xác thực OTP quá nhiều lần. Vui lòng thử lại sau ít phút.',
  keyGenerator: (req) => `otp:${getClientIp(req)}:${normalizeKeyPart(req.body?.Email)}`,
});

export const seatHoldRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 30,
  message: 'Bạn đang thao tác giữ ghế quá nhanh. Vui lòng thử lại sau giây lát.',
  keyGenerator: (req) => `hold:${req.user?.maTaiKhoan ?? getClientIp(req)}`,
});
