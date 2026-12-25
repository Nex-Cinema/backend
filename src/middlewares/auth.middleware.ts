import { Request, Response, NextFunction } from 'express';
import prisma from '../config/prisma';
import { verifyAccessToken } from '../utils/jwt';
import { UnauthorizedError } from '../utils/errors';

/**
 * Verifies the Bearer access token in the Authorization header and confirms
 * the underlying account is still active (`KhaDung = true`).
 */
export const authMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const authHeader = req.headers['authorization'];

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedError('Không tìm thấy token xác thực');
    }

    const token = authHeader.split(' ')[1];

    if (!token) {
      throw new UnauthorizedError('Token không được cung cấp');
    }

    const decoded = verifyAccessToken(token);
    const account = await prisma.taiKhoan.findUnique({
      where: { MaTaiKhoan: decoded.maTaiKhoan },
      select: { KhaDung: true, VaiTro: true },
    });
    if (!account || !account.KhaDung) {
      throw new UnauthorizedError('Tài khoản đã bị vô hiệu hóa');
    }

    req.user = { ...decoded, vaiTro: account.VaiTro ?? decoded.vaiTro };

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Optional auth: attach user if token present and account active, but don't reject if not
 */
export const optionalAuthMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const authHeader = req.headers['authorization'];

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      if (token) {
        const decoded = verifyAccessToken(token);
        const account = await prisma.taiKhoan.findUnique({
          where: { MaTaiKhoan: decoded.maTaiKhoan },
          select: { KhaDung: true, VaiTro: true },
        });
        if (account?.KhaDung) {
          req.user = { ...decoded, vaiTro: account.VaiTro ?? decoded.vaiTro };
        }
      }
    }

    next();
  } catch {
    // Ignore errors - token is optional
    next();
  }
};
