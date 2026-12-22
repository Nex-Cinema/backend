import { z } from 'zod';

export const createPaymentLinkBodySchema = z.object({
  MaPhieuDat: z.string().uuid('Mã phiếu đặt (MaPhieuDat) phải là UUID hợp lệ'),
});

export const paymentStatusParamSchema = z.object({
  maGiaoDich: z
    .string()
    .trim()
    .min(1, 'Mã giao dịch (maGiaoDich) là bắt buộc')
    .max(255, 'Mã giao dịch không hợp lệ'),
});
