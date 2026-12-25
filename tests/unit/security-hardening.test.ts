const mockTx = {
  passwordResetOtp: {
    updateMany: jest.fn(),
  },
  taiKhoan: {
    update: jest.fn(),
  },
  refreshToken: {
    updateMany: jest.fn(),
  },
};

const mockPrisma = {
  $transaction: jest.fn(),
  taiKhoan: {
    findUnique: jest.fn(),
  },
};

const mockVerifyAccessToken = jest.fn();
const mockFindTaiKhoanByEmail = jest.fn();
const mockFindActiveOtpByAccountId = jest.fn();
const mockComparePassword = jest.fn();
const mockHashPassword = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/utils/jwt', () => ({
  verifyAccessToken: mockVerifyAccessToken,
  signAccessToken: jest.fn(),
  signRefreshToken: jest.fn(),
  verifyRefreshToken: jest.fn(),
  calculateExpiry: jest.fn(),
}));

jest.mock('../../src/utils/password', () => ({
  hashPassword: mockHashPassword,
  comparePassword: mockComparePassword,
  hashToken: jest.fn(),
  compareToken: jest.fn(),
}));

jest.mock('../../src/modules/identity/account/taikhoan.repository', () => ({
  findTaiKhoanByTenDangNhap: jest.fn(),
  findTaiKhoanById: jest.fn(),
  createTaiKhoan: jest.fn(),
  findTaiKhoanByEmail: mockFindTaiKhoanByEmail,
  updatePasswordAndRevokeTokens: jest.fn(),
}));

jest.mock('../../src/modules/identity/auth/otp.repository', () => ({
  ...jest.requireActual('../../src/modules/identity/auth/otp.repository'),
  findActiveOtpByAccountId: mockFindActiveOtpByAccountId,
}));

import type { Request, Response } from 'express';
import { BadRequestError, UnauthorizedError } from '../../src/utils/errors';
import { authMiddleware } from '../../src/middlewares/auth.middleware';
import { createRateLimiter } from '../../src/middlewares/rateLimit.middleware';
import { resetPassword } from '../../src/modules/identity/auth/auth.service';

describe('Security hardening (NC-12)', () => {
  const originalEnableRateLimit = process.env.ENABLE_RATE_LIMIT_IN_TEST;

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(
      async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx),
    );
    mockHashPassword.mockResolvedValue('hashed-new-pass');
  });

  afterEach(() => {
    jest.useRealTimers();
    if (originalEnableRateLimit === undefined) {
      delete process.env.ENABLE_RATE_LIMIT_IN_TEST;
    } else {
      process.env.ENABLE_RATE_LIMIT_IN_TEST = originalEnableRateLimit;
    }
  });

  it('rate limiter allows up to maxRequests, returns 429 with Retry-After, and resets after window', () => {
    process.env.ENABLE_RATE_LIMIT_IN_TEST = 'true';
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-25T00:00:00.000Z'));

    const limiter = createRateLimiter({
      windowMs: 60_000,
      maxRequests: 2,
      message: 'Quá nhiều yêu cầu',
    });

    const makeRes = () => {
      const res: Partial<Response> = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      return res as Response;
    };

    const req = { ip: '127.0.0.1', body: {} } as Request;
    const next1 = jest.fn();
    const next2 = jest.fn();
    const next3 = jest.fn();
    const res3 = makeRes();

    limiter(req, makeRes(), next1);
    limiter(req, makeRes(), next2);
    limiter(req, res3, next3);

    expect(next1).toHaveBeenCalledTimes(1);
    expect(next2).toHaveBeenCalledTimes(1);
    expect(next3).not.toHaveBeenCalled();
    expect(res3.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
    expect(res3.status).toHaveBeenCalledWith(429);
    expect(res3.json).toHaveBeenCalledWith({
      success: false,
      message: 'Quá nhiều yêu cầu',
    });

    jest.advanceTimersByTime(60_001);
    const next4 = jest.fn();
    limiter(req, makeRes(), next4);
    expect(next4).toHaveBeenCalledTimes(1);
  });

  it('resetPassword consumes OTP, updates password, and revokes tokens atomically inside one transaction', async () => {
    mockFindTaiKhoanByEmail.mockResolvedValue({
      MaTaiKhoan: 'acc-1',
      KhaDung: true,
    });
    mockFindActiveOtpByAccountId.mockResolvedValue({
      MaOtp: 'otp-1',
      OtpHash: 'hash',
      SoLanThu: 0,
    });
    mockComparePassword.mockResolvedValue(true);

    // First call succeeds atomically
    mockTx.passwordResetOtp.updateMany.mockResolvedValueOnce({ count: 1 });
    await resetPassword({
      Email: 'user@example.com',
      Otp: '123456',
      MatKhauMoi: 'newPass123!',
      XacNhanMatKhauMoi: 'newPass123!',
    });

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.passwordResetOtp.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          MaOtp: 'otp-1',
          MaTaiKhoan: 'acc-1',
          DaSuDung: false,
        }),
        data: { DaSuDung: true },
      }),
    );
    expect(mockTx.taiKhoan.update).toHaveBeenCalledWith({
      where: { MaTaiKhoan: 'acc-1' },
      data: { MatKhau: 'hashed-new-pass' },
    });
    expect(mockTx.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { MaTaiKhoan: 'acc-1', BiThuHoi: false },
      data: { BiThuHoi: true },
    });

    // Second concurrent call gets count: 0 -> rejects without modifying password or tokens
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(
      async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx),
    );
    mockFindTaiKhoanByEmail.mockResolvedValue({ MaTaiKhoan: 'acc-1', KhaDung: true });
    mockFindActiveOtpByAccountId.mockResolvedValue({ MaOtp: 'otp-1', OtpHash: 'hash', SoLanThu: 0 });
    mockComparePassword.mockResolvedValue(true);
    mockHashPassword.mockResolvedValue('hashed-new-pass');
    mockTx.passwordResetOtp.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(
      resetPassword({
        Email: 'user@example.com',
        Otp: '123456',
        MatKhauMoi: 'newPass123!',
        XacNhanMatKhauMoi: 'newPass123!',
      }),
    ).rejects.toThrow(BadRequestError);
    expect(mockTx.taiKhoan.update).not.toHaveBeenCalled();
    expect(mockTx.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('authMiddleware blocks deactivated or missing accounts with UnauthorizedError', async () => {
    mockVerifyAccessToken.mockReturnValue({ maTaiKhoan: 'acc-locked', vaiTro: 'CUSTOMER' });
    const req = { headers: { authorization: 'Bearer valid-token' } } as Request;
    const res = {} as Response;

    mockPrisma.taiKhoan.findUnique.mockResolvedValueOnce({ KhaDung: false });
    const nextLocked = jest.fn();
    await authMiddleware(req, res, nextLocked);
    expect(nextLocked).toHaveBeenCalledWith(expect.any(UnauthorizedError));

    mockPrisma.taiKhoan.findUnique.mockResolvedValueOnce({ KhaDung: true, VaiTro: 'ADMIN' });
    const nextActive = jest.fn();
    await authMiddleware(req, res, nextActive);
    expect(nextActive).toHaveBeenCalledWith();
    expect(req.user).toEqual({ maTaiKhoan: 'acc-locked', vaiTro: 'ADMIN' });
  });
});
