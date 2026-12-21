import type { Prisma } from '@prisma/client';

export type ConfirmBookingResult =
  | { outcome: 'CONFIRMED'; seatIds: string[] }
  | { outcome: 'ALREADY_CONFIRMED' }
  | {
      outcome: 'LATE_PAYMENT_CONFLICT';
      reason: 'BOOKING_NOT_PENDING' | 'SEAT_NO_LONGER_HELD';
    };

export interface IBookingDomainService {
  confirmBookingFromPayment(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maTaiKhoan: string | null; now: Date },
  ): Promise<ConfirmBookingResult>;

  failBookingFromPayment(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maTaiKhoan: string | null },
  ): Promise<void>;

  markBookingPendingRefund(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maKhachHang: string; now: Date },
  ): Promise<{ maPhieuDat: string; tongTien: number }>;

  finalizeBookingRefundApproved(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; allowFromPaid?: boolean },
  ): Promise<void>;

  restoreBookingFromRejectedRefund(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string },
  ): Promise<void>;
}
