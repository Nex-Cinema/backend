import crypto from 'crypto';
import { Prisma, type GiaoDich } from '@prisma/client';
import prisma from '../../../config/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../../utils/errors';
import { combineShowtimeDateTime } from '../../../utils/showtimeDateTime';

export const MIN_PAYMENT_LINK_TTL_SECONDS = 30;
const MAX_ORDER_CODE_RETRIES = 5;

export type PaymentBookingWithSeats = Prisma.PhieuDatVeGetPayload<{
  include: { ChiTietDatVes: { include: { GheSuatChieu: { include: { SuatChieu: true } } } } };
}>;

export type PaymentLinkProvider = 'PAYOS' | 'VNPAY';

export type ReservePaymentScope =
  | { type: 'CUSTOMER'; maKhachHang: string; maTaiKhoan: string }
  | { type: 'COUNTER'; adminAccountId: string };

export type ReservePaymentAttemptResult =
  | { action: 'REUSE'; booking: PaymentBookingWithSeats; transaction: GiaoDich }
  | {
      action: 'CREATE';
      booking: PaymentBookingWithSeats;
      transaction: GiaoDich;
      expiresAt: Date;
      stalePayosOrderCodes: number[];
    };

/**
 * Resolves the effective payment deadline as the minimum of booking.HetHanLuc
 * and all held seats' ThoiGianGiuGhe timestamps.
 */
export const resolveBookingExpiresAt = (
  bookingExpiresAt: Date | null | undefined,
  seatExpiryDates: Array<Date | null | undefined>,
): Date | null => {
  const candidates = [bookingExpiresAt, ...seatExpiryDates].filter(
    (value): value is Date => value instanceof Date && !Number.isNaN(value.getTime()),
  );
  if (candidates.length === 0) return null;
  return new Date(Math.min(...candidates.map((value) => value.getTime())));
};

export const hasSufficientPaymentTtl = (
  expiresAt: Date,
  now: Date,
  minSeconds = MIN_PAYMENT_LINK_TTL_SECONDS,
): boolean => expiresAt.getTime() - now.getTime() >= minSeconds * 1000;

const generatePayosOrderCode = (): number =>
  (Date.now() % 1_000_000_000) * 1000 + crypto.randomInt(0, 1000);

const isUniqueConstraintError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/**
 * Locks all payment transaction rows for a booking in ascending ID order.
 */
export const lockBookingTransactionsTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
): Promise<void> => {
  await tx.$queryRaw`
    SELECT MaGiaoDich
    FROM giao_dich
    WHERE MaPhieuDat = ${maPhieuDat}
    ORDER BY MaGiaoDich ASC
    FOR UPDATE
  `;
};

/**
 * Locks payment rows and booking header following the global lock hierarchy:
 * giao_dich (ordered ASC) -> phieu_dat_ve.
 */
export const lockBookingPaymentScopeTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
): Promise<void> => {
  await lockBookingTransactionsTx(tx, maPhieuDat);
  await tx.$queryRaw`
    SELECT MaPhieuDat
    FROM phieu_dat_ve
    WHERE MaPhieuDat = ${maPhieuDat}
    FOR UPDATE
  `;
};

const findBookingInScopeTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
  scope: ReservePaymentScope,
): Promise<PaymentBookingWithSeats> => {
  const where: Prisma.PhieuDatVeWhereInput =
    scope.type === 'CUSTOMER'
      ? {
          MaPhieuDat: maPhieuDat,
          MaKhachHang: scope.maKhachHang,
          KhaDung: true,
        }
      : {
          MaPhieuDat: maPhieuDat,
          KenhDat: 'TAI_QUAY',
          MaKhachHang: null,
          KhaDung: true,
        };

  const booking = await tx.phieuDatVe.findFirst({
    where,
    include: {
      ChiTietDatVes: {
        include: {
          GheSuatChieu: {
            include: {
              SuatChieu: true,
            },
          },
        },
      },
    },
  });

  if (!booking) {
    throw new NotFoundError(
      scope.type === 'CUSTOMER'
        ? `Không tìm thấy phiếu đặt vé với mã: ${maPhieuDat}`
        : 'Không tìm thấy phiếu bán vé tại quầy.',
    );
  }

  return booking;
};

const reservePayosAttemptTx = async (
  tx: Prisma.TransactionClient,
  booking: PaymentBookingWithSeats,
  blankPlaceholder: GiaoDich | undefined,
  expiresAt: Date,
): Promise<GiaoDich> => {
  for (let attempt = 0; attempt < MAX_ORDER_CODE_RETRIES; attempt += 1) {
    const orderCode = generatePayosOrderCode();
    try {
      if (blankPlaceholder) {
        return await tx.giaoDich.update({
          where: { MaGiaoDich: blankPlaceholder.MaGiaoDich },
          data: {
            MaGiaoDichNgoai: orderCode.toString(),
            HetHanLuc: expiresAt,
          },
        });
      }

      return await tx.giaoDich.create({
        data: {
          MaPhieuDat: booking.MaPhieuDat,
          PhuongThuc: 'PAYOS',
          SoTien: booking.TongTien,
          TrangThai: 'CHO_XU_LY',
          MaGiaoDichNgoai: orderCode.toString(),
          HetHanLuc: expiresAt,
          KhaDung: true,
        },
      });
    } catch (error) {
      if (isUniqueConstraintError(error) && attempt < MAX_ORDER_CODE_RETRIES - 1) {
        continue;
      }
      if (isUniqueConstraintError(error)) {
        throw new BadRequestError('Không thể tạo mã đơn hàng duy nhất lúc này. Vui lòng thử lại.');
      }
      throw error;
    }
  }

  throw new BadRequestError('Không thể tạo mã đơn hàng duy nhất lúc này. Vui lòng thử lại.');
};

const reserveVnpayAttemptTx = async (
  tx: Prisma.TransactionClient,
  booking: PaymentBookingWithSeats,
  blankPlaceholder: GiaoDich | undefined,
  expiresAt: Date,
): Promise<GiaoDich> => {
  if (blankPlaceholder) {
    return tx.giaoDich.update({
      where: { MaGiaoDich: blankPlaceholder.MaGiaoDich },
      data: {
        MaGiaoDichNgoai: blankPlaceholder.MaGiaoDich,
        HetHanLuc: expiresAt,
      },
    });
  }

  const newTransactionId = crypto.randomUUID();
  return tx.giaoDich.create({
    data: {
      MaGiaoDich: newTransactionId,
      MaPhieuDat: booking.MaPhieuDat,
      PhuongThuc: 'VNPAY',
      SoTien: booking.TongTien,
      TrangThai: 'CHO_XU_LY',
      MaGiaoDichNgoai: newTransactionId,
      HetHanLuc: expiresAt,
      KhaDung: true,
    },
  });
};

/**
 * Phase 1 of the 3-phase payment link flow.
 * Uses READ COMMITTED to avoid gap-lock deadlocks when no giao_dich rows exist yet,
 * while strictly serializing via row locks in giao_dich -> phieu_dat_ve order.
 */
export const reservePaymentAttemptTx = async (
  maPhieuDat: string,
  provider: PaymentLinkProvider,
  scope: ReservePaymentScope,
): Promise<ReservePaymentAttemptResult> => {
  return prisma.$transaction(
    async (tx) => {
      await lockBookingPaymentScopeTx(tx, maPhieuDat);

      const booking = await findBookingInScopeTx(tx, maPhieuDat, scope);
      if (booking.TrangThai !== 'CHO_THANH_TOAN') {
        throw new BadRequestError(
          scope.type === 'CUSTOMER'
            ? `Phiếu đặt vé không ở trạng thái chờ thanh toán (Trạng thái hiện tại: ${booking.TrangThai})`
            : `Phiếu đặt không còn chờ thanh toán (trạng thái: ${booking.TrangThai}).`,
        );
      }

      const now = new Date();
      if (booking.ChiTietDatVes.length === 0) {
        throw new BadRequestError('Phiếu đặt vé không chứa thông tin suất chiếu hợp lệ.');
      }
      for (const detail of booking.ChiTietDatVes) {
        const showtime = detail.GheSuatChieu.SuatChieu;
        if (!showtime) {
          throw new BadRequestError('Phiếu đặt vé không chứa thông tin suất chiếu hợp lệ.');
        }
        if (!showtime.KhaDung) {
          throw new BadRequestError('Suất chiếu đã bị tạm khóa, không thể thanh toán.');
        }
        if (combineShowtimeDateTime(showtime.NgayChieu, showtime.GioChieu) <= now) {
          throw new BadRequestError('Suất chiếu đã bắt đầu, không thể tiếp tục thanh toán.');
        }
      }

      const expectedHolderId =
        scope.type === 'CUSTOMER' ? scope.maTaiKhoan : scope.adminAccountId;
      const seatsAreHeld =
        booking.ChiTietDatVes.length > 0 &&
        booking.ChiTietDatVes.every(({ GheSuatChieu }) => (
          GheSuatChieu.TrangThai === 'DANG_GIU' &&
          GheSuatChieu.MaTaiKhoanGiu === expectedHolderId &&
          Boolean(GheSuatChieu.ThoiGianGiuGhe) &&
          GheSuatChieu.ThoiGianGiuGhe! >= now
        ));

      if (!seatsAreHeld) {
        throw new BadRequestError(
          scope.type === 'CUSTOMER'
            ? 'Một số ghế trong phiếu đặt vé của bạn đã hết hạn giữ hoặc không thuộc sở hữu của bạn.'
            : 'Ghế tại quầy đã hết hạn giữ hoặc không thuộc phiên Admin hiện tại.',
        );
      }

      const expiresAt = resolveBookingExpiresAt(
        booking.HetHanLuc,
        booking.ChiTietDatVes.map(({ GheSuatChieu }) => GheSuatChieu.ThoiGianGiuGhe),
      );
      if (!expiresAt || !hasSufficientPaymentTtl(expiresAt, now)) {
        throw new BadRequestError(
          'Thời gian giữ ghế còn lại quá ngắn để tạo liên kết thanh toán (tối thiểu 30 giây). Vui lòng đặt lại.',
        );
      }

      const pendingTransactions = await tx.giaoDich.findMany({
        where: { MaPhieuDat: maPhieuDat, TrangThai: 'CHO_XU_LY', KhaDung: true },
        orderBy: { NgayTao: 'desc' },
      });

      const sameProvider = pendingTransactions.filter((t) => t.PhuongThuc === provider);
      const activeLink = sameProvider.find(
        (t) => Boolean(t.PaymentUrl) && Boolean(t.HetHanLuc) && t.HetHanLuc! > now,
      );
      if (activeLink) {
        return { action: 'REUSE', booking, transaction: activeLink };
      }

      const inFlight = sameProvider.find(
        (t) => Boolean(t.MaGiaoDichNgoai) && !t.PaymentUrl && Boolean(t.HetHanLuc) && t.HetHanLuc! > now,
      );
      if (inFlight) {
        throw new ConflictError(
          'Liên kết thanh toán đang được khởi tạo, vui lòng thử lại sau giây lát.',
        );
      }

      const blankPlaceholder = sameProvider.find((t) => !t.MaGiaoDichNgoai && !t.PaymentUrl);
      const toFail = pendingTransactions.filter(
        (t) => t.MaGiaoDich !== blankPlaceholder?.MaGiaoDich,
      );

      const stalePayosOrderCodes = toFail
        .filter(
          (t) =>
            t.PhuongThuc === 'PAYOS' &&
            Boolean(t.MaGiaoDichNgoai) &&
            /^\d+$/.test(t.MaGiaoDichNgoai!),
        )
        .map((t) => Number(t.MaGiaoDichNgoai));

      if (toFail.length > 0) {
        await tx.giaoDich.updateMany({
          where: {
            MaGiaoDich: { in: toFail.map((t) => t.MaGiaoDich) },
            TrangThai: 'CHO_XU_LY',
          },
          data: { TrangThai: 'THAT_BAI' },
        });
      }

      const reservedTransaction =
        provider === 'PAYOS'
          ? await reservePayosAttemptTx(tx, booking, blankPlaceholder, expiresAt)
          : await reserveVnpayAttemptTx(tx, booking, blankPlaceholder, expiresAt);

      return {
        action: 'CREATE',
        booking,
        transaction: reservedTransaction,
        expiresAt,
        stalePayosOrderCodes,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
};

/**
 * Phase 3: persist generated gateway URL/QR/expiration on the reserved pending transaction.
 */
export const savePaymentLinkDetails = async (
  maGiaoDich: string,
  data: { paymentUrl: string; qrCode: string | null; expiresAt: Date },
): Promise<void> => {
  await prisma.giaoDich.updateMany({
    where: { MaGiaoDich: maGiaoDich, TrangThai: 'CHO_XU_LY' },
    data: {
      PaymentUrl: data.paymentUrl,
      QrCode: data.qrCode,
      HetHanLuc: data.expiresAt,
    },
  });
};

/**
 * Cleanup when Phase 2 gateway call fails before a URL could be saved.
 * Guarded by PaymentUrl IS NULL so it never cancels an already-issued link.
 */
export const markPaymentAttemptFailed = async (maGiaoDich: string): Promise<void> => {
  await prisma.giaoDich.updateMany({
    where: { MaGiaoDich: maGiaoDich, TrangThai: 'CHO_XU_LY', PaymentUrl: null },
    data: { TrangThai: 'THAT_BAI' },
  });
};

export const isAmountMatchingVnd = (
  receivedVnd: number,
  expectedSoTien: Prisma.Decimal | number,
): boolean =>
  Number.isFinite(receivedVnd) && Math.round(receivedVnd) === Math.round(Number(expectedSoTien));

export const isVnpayAmountMatching = (
  receivedVnpAmount: number,
  expectedSoTien: Prisma.Decimal | number,
): boolean =>
  Number.isFinite(receivedVnpAmount) &&
  Math.round(receivedVnpAmount) === Math.round(Number(expectedSoTien) * 100);

export const findPayosTransactionByOrderCode = async (orderCode: string) =>
  prisma.giaoDich.findFirst({
    where: {
      PhuongThuc: 'PAYOS',
      MaGiaoDichNgoai: orderCode,
      KhaDung: true,
    },
    include: {
      PhieuDatVe: {
        include: {
          KhachHang: true,
        },
      },
    },
  });

export const findVnpayTransactionByReference = async (transactionReference: string) =>
  prisma.giaoDich.findFirst({
    where: {
      PhuongThuc: 'VNPAY',
      KhaDung: true,
      OR: [
        { MaGiaoDichNgoai: transactionReference },
        { MaGiaoDich: transactionReference },
      ],
    },
    include: {
      PhieuDatVe: {
        include: {
          KhachHang: true,
        },
      },
    },
  });

/**
 * Resolves a transaction by exact transaction ID / gateway reference first,
 * falling back to booking ID (preferring THANH_CONG, then CHO_XU_LY, then latest).
 */
export const findTransactionForStatusLookup = async (
  identifier: string,
  provider?: PaymentLinkProvider,
) => {
  const providerFilter = provider ? { PhuongThuc: provider } : {};

  const exactMatch = await prisma.giaoDich.findFirst({
    where: {
      ...providerFilter,
      KhaDung: true,
      OR: [
        { MaGiaoDich: identifier },
        { MaGiaoDichNgoai: identifier },
      ],
    },
    include: {
      PhieuDatVe: {
        include: {
          KhachHang: true,
        },
      },
    },
  });
  if (exactMatch) return exactMatch;

  const byBooking = await prisma.giaoDich.findMany({
    where: {
      ...providerFilter,
      MaPhieuDat: identifier,
      KhaDung: true,
    },
    include: {
      PhieuDatVe: {
        include: {
          KhachHang: true,
        },
      },
    },
    orderBy: { NgayTao: 'desc' },
  });
  if (byBooking.length === 0) return null;

  return (
    byBooking.find((item) => item.TrangThai === 'THANH_CONG') ??
    byBooking.find((item) => item.TrangThai === 'CHO_XU_LY') ??
    byBooking[0]
  );
};

export const findTransactionStatusSnapshot = async (maGiaoDich: string) =>
  prisma.giaoDich.findUnique({
    where: { MaGiaoDich: maGiaoDich },
    include: {
      PhieuDatVe: true,
    },
  });

export const findTransactionByIdForReconcile = async (maGiaoDich: string) =>
  prisma.giaoDich.findFirst({
    where: {
      MaGiaoDich: maGiaoDich,
      KhaDung: true,
    },
    include: {
      PhieuDatVe: true,
    },
  });

export const createAutoRefundIfMissingTx = async (
  tx: Prisma.TransactionClient,
  params: { maGiaoDich: string; soTienHoan: Prisma.Decimal | number; lyDo: string },
): Promise<{ created: boolean; maHoanTien: string }> => {
  const existing = await tx.lichSuHoanTien.findFirst({
    where: {
      MaGiaoDich: params.maGiaoDich,
      TrangThai: { in: ['CHO_XU_LY', 'DA_HOAN'] },
      KhaDung: true,
    },
  });
  if (existing) {
    return { created: false, maHoanTien: existing.MaHoanTien };
  }

  const created = await tx.lichSuHoanTien.create({
    data: {
      MaGiaoDich: params.maGiaoDich,
      SoTienHoan: params.soTienHoan,
      LyDo: params.lyDo,
      TrangThai: 'CHO_XU_LY',
      NgayHoanTien: null,
      KhaDung: true,
    },
  });
  return { created: true, maHoanTien: created.MaHoanTien };
};
