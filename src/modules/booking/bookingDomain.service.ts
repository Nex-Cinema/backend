import { Prisma, Role } from '@prisma/client';
import { emitSeatStatusChanged as emitRealtimeSeatStatusChanged } from '../../realtime';
import { REFUND_CUTOFF_MINUTES } from '../../shared/booking.constants';
import { milliseconds } from '../../shared/time';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { combineShowtimeDateTime } from '../../utils/showtimeDateTime';
import { seatHoldOperations } from '../showtime';
import type { ConfirmBookingResult, IBookingDomainService } from './bookingDomain.types';
import { queueReceipt } from './receipt/receiptQueue';
import { queueTicketCancellation, queueTicketInvitation } from './calendar/calendarQueue';
import { lockBookingTransactionsAndHeaders } from './reservation/datve.repository';

const { lockSeatsForUpdate } = seatHoldOperations;

const ACTIVE_BOOKING_STATUSES = ['CHO_THANH_TOAN', 'DA_THANH_TOAN', 'CHO_HOAN_TIEN'] as const;

const sortUniqueIds = (ids: string[]): string[] =>
  Array.from(new Set(ids)).sort();

/**
 * Post-commit seat status change hook that broadcasts committed seat changes via Socket.IO.
 * Must only be invoked after the enclosing database transaction has committed.
 */
export const emitSeatStatusChanged = (
  maSuatChieu: string,
  seatIds: string[],
): void => {
  emitRealtimeSeatStatusChanged(maSuatChieu, seatIds);
};

const findBookingWithSeatsForDomainTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
) =>
  tx.phieuDatVe.findUnique({
    where: { MaPhieuDat: maPhieuDat },
    include: {
      KhachHang: { select: {
        MaTaiKhoan: true,
        KhaDung: true,
        TaiKhoan: { select: { Email: true, KhaDung: true } },
      } },
      ChiTietDatVes: {
        where: { KhaDung: true },
        select: { MaGheSuatChieu: true },
      },
    },
  });

const hasConflictingActiveClaimTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
  seatIds: string[],
): Promise<boolean> => {
  const conflictingDetail = await tx.chiTietDatVe.findFirst({
    where: {
      MaGheSuatChieu: { in: seatIds },
      MaPhieuDat: { not: maPhieuDat },
      KhaDung: true,
      PhieuDatVe: {
        KhaDung: true,
        TrangThai: { in: [...ACTIVE_BOOKING_STATUSES] },
      },
    },
    select: { MaChiTietDat: true },
  });
  return Boolean(conflictingDetail);
};

const verifySeatsStillHeldForBookingTx = async (
  tx: Prisma.TransactionClient,
  params: {
    maPhieuDat: string;
    seatIds: string[];
    expectedOwner: string | null;
    isCounterSale: boolean;
    now: Date;
  },
): Promise<boolean> => {
  const { maPhieuDat, seatIds, expectedOwner, isCounterSale, now } = params;
  const seats = await tx.gheSuatChieu.findMany({
    where: { MaGheSuatChieu: { in: seatIds } },
    select: {
      MaGheSuatChieu: true,
      TrangThai: true,
      MaTaiKhoanGiu: true,
      ThoiGianGiuGhe: true,
      KhaDung: true,
      Ghe: { select: { KhaDung: true } },
    },
  });
  if (seats.length !== seatIds.length) return false;

  const allValid = seats.every((seat) => {
    const roomSeatActive = seat.Ghe?.KhaDung ?? true;
    if (!seat.KhaDung || !roomSeatActive || seat.TrangThai !== 'DANG_GIU') return false;
    if (seat.ThoiGianGiuGhe && seat.ThoiGianGiuGhe < now) return false;
    return expectedOwner ? seat.MaTaiKhoanGiu === expectedOwner : isCounterSale;
  });
  if (!allValid) return false;

  if (!expectedOwner && isCounterSale) {
    return !(await hasConflictingActiveClaimTx(tx, maPhieuDat, seatIds));
  }
  return true;
};

const claimBookingAndSeatsConfirmedTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
  seatIds: string[],
  expectedOwner: string | null,
): Promise<boolean> => {
  const seatUpdate = await tx.gheSuatChieu.updateMany({
    where: {
      MaGheSuatChieu: { in: seatIds },
      TrangThai: 'DANG_GIU',
      KhaDung: true,
      Ghe: { KhaDung: true },
      ...(expectedOwner && { MaTaiKhoanGiu: expectedOwner }),
    },
    data: {
      TrangThai: 'DA_DAT',
      ThoiGianGiuGhe: null,
      MaTaiKhoanGiu: null,
    },
  });
  if (seatUpdate.count !== seatIds.length) return false;

  const bookingUpdate = await tx.phieuDatVe.updateMany({
    where: { MaPhieuDat: maPhieuDat, TrangThai: 'CHO_THANH_TOAN', KhaDung: true },
    data: { TrangThai: 'DA_THANH_TOAN' },
  });
  return bookingUpdate.count === 1;
};

const evaluatePendingBookingForConfirmation = (
  booking: Awaited<ReturnType<typeof findBookingWithSeatsForDomainTx>>,
  now: Date,
): { ready: true; booking: NonNullable<typeof booking> } | { ready: false; result: ConfirmBookingResult } => {
  if (!booking || !booking.KhaDung) {
    return { ready: false, result: { outcome: 'LATE_PAYMENT_CONFLICT', reason: 'BOOKING_NOT_PENDING' } };
  }
  if (booking.TrangThai === 'DA_THANH_TOAN') {
    return { ready: false, result: { outcome: 'ALREADY_CONFIRMED' } };
  }
  if (booking.TrangThai !== 'CHO_THANH_TOAN' || (booking.HetHanLuc && booking.HetHanLuc < now)) {
    return { ready: false, result: { outcome: 'LATE_PAYMENT_CONFLICT', reason: 'BOOKING_NOT_PENDING' } };
  }
  return { ready: true, booking };
};

const confirmBookingFromPayment = async (
  tx: Prisma.TransactionClient,
  params: { maPhieuDat: string; maTaiKhoan: string | null; maGiaoDich?: string; now: Date },
): Promise<ConfirmBookingResult> => {
  await lockBookingTransactionsAndHeaders(tx, [params.maPhieuDat]);

  const check = evaluatePendingBookingForConfirmation(
    await findBookingWithSeatsForDomainTx(tx, params.maPhieuDat),
    params.now,
  );
  if (!check.ready) return check.result;

  const seatIds = sortUniqueIds(check.booking.ChiTietDatVes.map((d) => d.MaGheSuatChieu));
  if (seatIds.length === 0) {
    return { outcome: 'LATE_PAYMENT_CONFLICT', reason: 'SEAT_NO_LONGER_HELD' };
  }

  await lockSeatsForUpdate(tx, seatIds);
  const isCounterSale = check.booking.KenhDat === 'TAI_QUAY' && check.booking.MaKhachHang === null;
  const expectedOwner = params.maTaiKhoan ?? check.booking.KhachHang?.MaTaiKhoan ?? null;
  const allHeld = await verifySeatsStillHeldForBookingTx(tx, {
    maPhieuDat: params.maPhieuDat,
    seatIds,
    expectedOwner,
    isCounterSale,
    now: params.now,
  });
  if (!allHeld) {
    return { outcome: 'LATE_PAYMENT_CONFLICT', reason: 'SEAT_NO_LONGER_HELD' };
  }

  const confirmed = await claimBookingAndSeatsConfirmedTx(tx, params.maPhieuDat, seatIds, expectedOwner);
  const customer = check.booking.KhachHang;
  if (confirmed && check.booking.KenhDat === 'TRUC_TUYEN' && customer?.KhaDung && customer.TaiKhoan.KhaDung) {
    await queueTicketInvitation(tx, params.maPhieuDat, customer.TaiKhoan.Email, params.now);
    if (params.maGiaoDich) {
      await queueReceipt(tx, params.maPhieuDat, params.maGiaoDich, customer.TaiKhoan.Email, params.now);
    }
  }
  return confirmed
    ? { outcome: 'CONFIRMED', seatIds }
    : { outcome: 'LATE_PAYMENT_CONFLICT', reason: 'SEAT_NO_LONGER_HELD' };
};

const releaseFailedBookingSeatsTx = async (
  tx: Prisma.TransactionClient,
  params: {
    maPhieuDat: string;
    seatIds: string[];
    expectedOwner: string | null;
    isCounterSale: boolean;
    bookingHetHanLuc: Date | null;
  },
): Promise<void> => {
  const { maPhieuDat, seatIds, expectedOwner, isCounterSale, bookingHetHanLuc } = params;
  if (expectedOwner) {
    await tx.gheSuatChieu.updateMany({
      where: {
        MaGheSuatChieu: { in: seatIds },
        TrangThai: 'DANG_GIU',
        MaTaiKhoanGiu: expectedOwner,
      },
      data: { TrangThai: 'TRONG', ThoiGianGiuGhe: null, MaTaiKhoanGiu: null },
    });
    return;
  }

  if (isCounterSale) {
    await tx.gheSuatChieu.updateMany({
      where: {
        MaGheSuatChieu: { in: seatIds },
        TrangThai: 'DANG_GIU',
        TaiKhoanGiu: { is: { VaiTro: Role.ADMIN } },
        ...(bookingHetHanLuc && { ThoiGianGiuGhe: { lte: bookingHetHanLuc } }),
        ChiTietDatVes: {
          none: {
            MaPhieuDat: { not: maPhieuDat },
            KhaDung: true,
            PhieuDatVe: { KhaDung: true, TrangThai: { in: [...ACTIVE_BOOKING_STATUSES] } },
          },
        },
      },
      data: { TrangThai: 'TRONG', ThoiGianGiuGhe: null, MaTaiKhoanGiu: null },
    });
  }
};

const failBookingFromPayment = async (
  tx: Prisma.TransactionClient,
  params: { maPhieuDat: string; maTaiKhoan: string | null },
): Promise<void> => {
  await lockBookingTransactionsAndHeaders(tx, [params.maPhieuDat]);

  const booking = await findBookingWithSeatsForDomainTx(tx, params.maPhieuDat);
  if (!booking || !booking.KhaDung || booking.TrangThai !== 'CHO_THANH_TOAN') {
    return;
  }

  const seatIds = sortUniqueIds(booking.ChiTietDatVes.map((d) => d.MaGheSuatChieu));
  await lockSeatsForUpdate(tx, seatIds);

  const cancelled = await tx.phieuDatVe.updateMany({
    where: { MaPhieuDat: params.maPhieuDat, TrangThai: 'CHO_THANH_TOAN', KhaDung: true },
    data: { TrangThai: 'DA_HUY' },
  });
  if (cancelled.count !== 1 || seatIds.length === 0) {
    return;
  }

  await releaseFailedBookingSeatsTx(tx, {
    maPhieuDat: params.maPhieuDat,
    seatIds,
    expectedOwner: params.maTaiKhoan ?? booking.KhachHang?.MaTaiKhoan ?? null,
    isCounterSale: booking.KenhDat === 'TAI_QUAY' && booking.MaKhachHang === null,
    bookingHetHanLuc: booking.HetHanLuc ?? null,
  });
};

const assertBookingEligibleForPendingRefund = (
  booking: {
    TrangThai: string;
    DaCheckIn: boolean;
    ChiTietDatVes: Array<{ GheSuatChieu: { SuatChieu: { NgayChieu: Date; GioChieu: Date } } }>;
  },
  now: Date,
): void => {
  if (booking.TrangThai !== 'DA_THANH_TOAN') {
    throw new BadRequestError('Chỉ có thể yêu cầu hoàn tiền cho phiếu đặt vé đã thanh toán.');
  }
  if (booking.DaCheckIn) {
    throw new BadRequestError('Vé đã check-in nên không thể hủy và hoàn tiền.');
  }

  const showtime = booking.ChiTietDatVes[0]?.GheSuatChieu?.SuatChieu;
  if (!showtime) {
    throw new BadRequestError('Phiếu đặt vé không chứa thông tin suất chiếu hợp lệ.');
  }

  const showtimeStart = combineShowtimeDateTime(showtime.NgayChieu, showtime.GioChieu);
  if (showtimeStart.getTime() - now.getTime() < milliseconds.minutes(REFUND_CUTOFF_MINUTES)) {
    throw new BadRequestError(
      `Chỉ có thể hủy và hoàn tiền trước giờ chiếu ít nhất ${REFUND_CUTOFF_MINUTES} phút.`,
    );
  }
};

const markBookingPendingRefund = async (
  tx: Prisma.TransactionClient,
  params: { maPhieuDat: string; maKhachHang: string; now: Date },
): Promise<{ maPhieuDat: string; tongTien: number }> => {
  const { maPhieuDat, maKhachHang, now } = params;
  await lockBookingTransactionsAndHeaders(tx, [maPhieuDat]);

  const booking = await tx.phieuDatVe.findFirst({
    where: { MaPhieuDat: maPhieuDat, MaKhachHang: maKhachHang, KhaDung: true },
    include: {
      ChiTietDatVes: {
        where: { KhaDung: true },
        include: { GheSuatChieu: { include: { SuatChieu: true } } },
      },
    },
  });
  if (!booking) {
    throw new NotFoundError(`Không tìm thấy phiếu đặt vé với mã: ${maPhieuDat}`);
  }

  assertBookingEligibleForPendingRefund(booking, now);

  const updated = await tx.phieuDatVe.updateMany({
    where: {
      MaPhieuDat: maPhieuDat,
      MaKhachHang: maKhachHang,
      TrangThai: 'DA_THANH_TOAN',
      DaCheckIn: false,
    },
    data: { TrangThai: 'CHO_HOAN_TIEN' },
  });
  if (updated.count !== 1) {
    throw new BadRequestError('Vé đã check-in hoặc không còn ở trạng thái có thể hoàn tiền.');
  }

  return { maPhieuDat: booking.MaPhieuDat, tongTien: Number(booking.TongTien) };
};

const cancelRefundedBookingAndReleaseSeatsTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
  seatIds: string[],
  allowFromPaid: boolean,
): Promise<void> => {
  const updated = await tx.phieuDatVe.updateMany({
    where: {
      MaPhieuDat: maPhieuDat,
      DaCheckIn: false,
      TrangThai: { in: allowFromPaid ? ['CHO_HOAN_TIEN', 'DA_THANH_TOAN'] : ['CHO_HOAN_TIEN'] },
    },
    data: { TrangThai: 'DA_HUY' },
  });
  if (updated.count !== 1) {
    throw new BadRequestError('Vé đã check-in hoặc không ở trạng thái hợp lệ để hoàn tiền.');
  }

  if (seatIds.length === 0) return;

  await tx.gheSuatChieu.updateMany({
    where: {
      MaGheSuatChieu: { in: seatIds },
      TrangThai: 'DA_DAT',
      ChiTietDatVes: {
        some: { MaPhieuDat: maPhieuDat },
        none: {
          MaPhieuDat: { not: maPhieuDat },
          KhaDung: true,
          PhieuDatVe: { KhaDung: true, TrangThai: { in: [...ACTIVE_BOOKING_STATUSES] } },
        },
      },
    },
    data: { TrangThai: 'TRONG', ThoiGianGiuGhe: null, MaTaiKhoanGiu: null },
  });
};

const finalizeBookingRefundApproved = async (
  tx: Prisma.TransactionClient,
  params: { maPhieuDat: string; allowFromPaid?: boolean },
): Promise<void> => {
  const { maPhieuDat, allowFromPaid = false } = params;
  await lockBookingTransactionsAndHeaders(tx, [maPhieuDat]);

  const booking = await findBookingWithSeatsForDomainTx(tx, maPhieuDat);
  if (!booking || !booking.KhaDung || booking.TrangThai === 'HET_HAN' || booking.TrangThai === 'DA_HUY') {
    return;
  }
  if (booking.DaCheckIn) {
    throw new BadRequestError('Vé đã check-in nên không thể hoàn tiền.');
  }

  const canFinalize =
    booking.TrangThai === 'CHO_HOAN_TIEN'
    || (allowFromPaid && booking.TrangThai === 'DA_THANH_TOAN');
  if (!canFinalize) {
    throw new BadRequestError('Trạng thái phiếu đặt vé không hợp lệ để hoàn tất hoàn tiền.');
  }

  const seatIds = sortUniqueIds(booking.ChiTietDatVes.map((d) => d.MaGheSuatChieu));
  await lockSeatsForUpdate(tx, seatIds);
  await cancelRefundedBookingAndReleaseSeatsTx(tx, maPhieuDat, seatIds, allowFromPaid);
  await queueTicketCancellation(tx, maPhieuDat);
};

const restoreBookingFromRejectedRefund = async (
  tx: Prisma.TransactionClient,
  params: { maPhieuDat: string },
): Promise<void> => {
  await lockBookingTransactionsAndHeaders(tx, [params.maPhieuDat]);

  const updated = await tx.phieuDatVe.updateMany({
    where: {
      MaPhieuDat: params.maPhieuDat,
      TrangThai: 'CHO_HOAN_TIEN',
      KhaDung: true,
    },
    data: { TrangThai: 'DA_THANH_TOAN' },
  });
  if (updated.count !== 1) {
    throw new BadRequestError('Phiếu đặt vé không ở trạng thái chờ hoàn tiền để khôi phục.');
  }
};

export const bookingDomainService: IBookingDomainService = {
  confirmBookingFromPayment,
  failBookingFromPayment,
  markBookingPendingRefund,
  finalizeBookingRefundApproved,
  restoreBookingFromRejectedRefund,
};
