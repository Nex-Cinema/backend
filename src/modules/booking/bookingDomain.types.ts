import type { Prisma } from '@prisma/client';

/**
 * Outcome returned when settling a booking after a successful payment callback/poll.
 * - `CONFIRMED`: booking moved to `DA_THANH_TOAN` and all seats moved to `DA_DAT`.
 * - `ALREADY_CONFIRMED`: booking was already `DA_THANH_TOAN` (idempotent repeat).
 * - `LATE_PAYMENT_CONFLICT`: booking or seat hold expired/changed; caller must not claim seats.
 */
export type ConfirmBookingResult =
  | { outcome: 'CONFIRMED'; seatIds: string[] }
  | { outcome: 'ALREADY_CONFIRMED' }
  | {
      outcome: 'LATE_PAYMENT_CONFLICT';
      reason: 'BOOKING_NOT_PENDING' | 'SEAT_NO_LONGER_HELD';
    };

/**
 * Cross-module domain boundary exposed by `booking` for `billing` workflows.
 * All methods run inside the caller's Prisma transaction (`tx`).
 */
export interface IBookingDomainService {
  /**
   * Confirms a pending `TRUC_TUYEN` or `TAI_QUAY` booking on payment success.
   * When `maTaiKhoan` is `null` (e.g. PayOS webhook or VNPay IPN), derives/checks
   * hold ownership against the booking's customer or counter-sale ticket details.
   */
  confirmBookingFromPayment(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maTaiKhoan: string | null; maGiaoDich?: string; now: Date },
  ): Promise<ConfirmBookingResult>;

  /**
   * Cancels a `CHO_THANH_TOAN` booking on payment failure and releases only seats
   * still held (`DANG_GIU`) for that booking/owner (`maTaiKhoan` may be `null` on callbacks).
   */
  failBookingFromPayment(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maTaiKhoan: string | null },
  ): Promise<void>;

  /**
   * Moves a paid (`DA_THANH_TOAN`), non-checked-in customer booking to `CHO_HOAN_TIEN`
   * after enforcing the refund cutoff window (`REFUND_CUTOFF_MINUTES`).
   * Returns `tongTien` as a VND `number` converted from `PhieuDatVe.TongTien`.
   */
  markBookingPendingRefund(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maKhachHang: string; now: Date },
  ): Promise<{ maPhieuDat: string; tongTien: number }>;

  /**
   * Finalizes an approved refund by cancelling (`DA_HUY`) a `CHO_HOAN_TIEN` booking
   * (or `DA_THANH_TOAN` when `allowFromPaid` is `true` for direct admin refunds)
   * and releasing `DA_DAT` seats not claimed by another active booking.
   * Must be a no-op on `HET_HAN`/`DA_HUY` late-payment bookings.
   */
  finalizeBookingRefundApproved(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; allowFromPaid?: boolean },
  ): Promise<void>;

  /**
   * Restores a `CHO_HOAN_TIEN` booking back to `DA_THANH_TOAN` when an admin
   * rejects the refund request, keeping its seats `DA_DAT`.
   */
  restoreBookingFromRejectedRefund(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string },
  ): Promise<void>;
}
