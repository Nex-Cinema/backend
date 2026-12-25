import prisma from '../../../config/prisma';
import { PhuongThucThanhToan, Prisma } from '@prisma/client';
import { BadRequestError } from '../../../utils/errors';
import { combineShowtimeDateTime } from '../../../utils/showtimeDateTime';
import { seatHoldOperations } from '../../showtime';
import type { RowSeatSnapshot } from './seatGap';

const { lockSeatsForUpdate } = seatHoldOperations;

const sortUniqueIds = (ids: string[]): string[] =>
  Array.from(new Set(ids)).sort();

export const lockCustomerForCheckoutTx = async (
  tx: Prisma.TransactionClient,
  maKhachHang: string,
): Promise<void> => {
  await tx.$queryRaw<Array<{ MaKhachHang: string }>>`
    SELECT MaKhachHang
    FROM khach_hang
    WHERE MaKhachHang = ${maKhachHang}
    FOR UPDATE
  `;
};

export const lockBookingTransactionsAndHeaders = async (
  tx: Prisma.TransactionClient,
  bookingIds: string[],
): Promise<void> => {
  const sortedIds = sortUniqueIds(bookingIds);
  if (sortedIds.length === 0) {
    return;
  }

  await tx.$queryRaw<Array<{ MaGiaoDich: string }>>`
    SELECT MaGiaoDich
    FROM giao_dich
    WHERE MaPhieuDat IN (${Prisma.join(sortedIds)})
    ORDER BY MaGiaoDich ASC
    FOR UPDATE
  `;

  await tx.$queryRaw<Array<{ MaPhieuDat: string }>>`
    SELECT MaPhieuDat
    FROM phieu_dat_ve
    WHERE MaPhieuDat IN (${Prisma.join(sortedIds)})
    ORDER BY MaPhieuDat ASC
    FOR UPDATE
  `;
};

/**
 * Retrieve GHE_SUATCHIEU details needed for validation and pricing from GheSuatChieu.GiaVe.
 */
export const findHeldSeatsForPayment = async (
  maSuatChieu: string,
  seatIds: string[],
  maTaiKhoan: string,
  now: Date,
  tx?: Prisma.TransactionClient,
) => {
  const client = tx ?? prisma;
  return client.gheSuatChieu.findMany({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: seatIds },
      TrangThai: 'DANG_GIU',
      MaTaiKhoanGiu: maTaiKhoan,
      ThoiGianGiuGhe: { gte: now },
      KhaDung: true,
      Ghe: { KhaDung: true, LoaiGhe: { KhaDung: true } },
    },
    include: {
      Ghe: true,
      SuatChieu: true,
    },
    orderBy: [{ Ghe: { ViTriDay: 'asc' } }, { Ghe: { ViTriCot: 'asc' } }],
  });
};

export type RowSnapshotLockScope = 'neighborhood' | 'selectedOnly';

interface SeatSpanRef {
  MaGheSuatChieu: string;
  Ghe: { ViTriDay: string; ViTriCot: number; DoRongCot: number };
}

const isWithinGapNeighborhood = (
  seat: SeatSpanRef,
  targetsByRow: Map<string, Array<{ startCol: number; endCol: number }>>,
): boolean => {
  const ranges = targetsByRow.get(seat.Ghe.ViTriDay);
  if (!ranges) return false;
  const seatStart = seat.Ghe.ViTriCot;
  const seatEnd = seat.Ghe.ViTriCot + seat.Ghe.DoRongCot - 1;
  return ranges.some(
    (target) => seatEnd >= target.startCol - 2 && seatStart <= target.endCol + 2,
  );
};

const selectSeatIdsToLockForRowTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  sortedSeatIds: string[],
  targetSeats: SeatSpanRef[],
  lockScope: RowSnapshotLockScope,
): Promise<string[]> => {
  if (lockScope === 'selectedOnly') {
    return sortedSeatIds;
  }

  const targetsByRow = new Map<string, Array<{ startCol: number; endCol: number }>>();
  for (const target of targetSeats) {
    const list = targetsByRow.get(target.Ghe.ViTriDay) ?? [];
    list.push({
      startCol: target.Ghe.ViTriCot,
      endCol: target.Ghe.ViTriCot + target.Ghe.DoRongCot - 1,
    });
    targetsByRow.set(target.Ghe.ViTriDay, list);
  }

  const rowNames = Array.from(targetsByRow.keys());
  const rowSeatRefs = await tx.gheSuatChieu.findMany({
    where: { MaSuatChieu: maSuatChieu, Ghe: { ViTriDay: { in: rowNames } } },
    select: {
      MaGheSuatChieu: true,
      Ghe: { select: { ViTriDay: true, ViTriCot: true, DoRongCot: true } },
    },
  });

  const targetSet = new Set(sortedSeatIds);
  return sortUniqueIds(
    rowSeatRefs
      .filter((seat) => targetSet.has(seat.MaGheSuatChieu) || isWithinGapNeighborhood(seat, targetsByRow))
      .map((seat) => seat.MaGheSuatChieu),
  );
};

export const findAffectedRowSnapshotsTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  seatIds: string[],
  lockScope: RowSnapshotLockScope = 'neighborhood',
): Promise<RowSeatSnapshot[]> => {
  const sortedSeatIds = sortUniqueIds(seatIds);
  if (sortedSeatIds.length === 0) {
    return [];
  }

  const targetSeats = await tx.gheSuatChieu.findMany({
    where: { MaSuatChieu: maSuatChieu, MaGheSuatChieu: { in: sortedSeatIds } },
    select: {
      MaGheSuatChieu: true,
      Ghe: { select: { ViTriDay: true, ViTriCot: true, DoRongCot: true } },
    },
  });
  const rowNames = Array.from(new Set(targetSeats.map((item) => item.Ghe.ViTriDay)));
  if (rowNames.length === 0) {
    return [];
  }

  const idsToLock = await selectSeatIdsToLockForRowTx(
    tx,
    maSuatChieu,
    sortedSeatIds,
    targetSeats,
    lockScope,
  );
  await lockSeatsForUpdate(tx, idsToLock, maSuatChieu);

  const lockedSeats = await tx.gheSuatChieu.findMany({
    where: { MaSuatChieu: maSuatChieu, Ghe: { ViTriDay: { in: rowNames } } },
    include: {
      Ghe: {
        select: {
          ViTriDay: true,
          ViTriCot: true,
          DoRongCot: true,
          SucChua: true,
          KhaDung: true,
          LoaiGhe: { select: { KhaDung: true } },
        },
      },
    },
    orderBy: [{ Ghe: { ViTriDay: 'asc' } }, { Ghe: { ViTriCot: 'asc' } }],
  });

  return lockedSeats.map((seat) => ({
    maGheSuatChieu: seat.MaGheSuatChieu,
    viTriDay: seat.Ghe.ViTriDay,
    viTriCot: seat.Ghe.ViTriCot,
    doRongCot: seat.Ghe.DoRongCot,
    sucChua: seat.Ghe.SucChua ?? 1,
    khaDung: seat.KhaDung && seat.Ghe.KhaDung && (seat.Ghe.LoaiGhe?.KhaDung ?? true),
    trangThai: seat.TrangThai,
    maTaiKhoanGiu: seat.MaTaiKhoanGiu,
    thoiGianGiuGhe: seat.ThoiGianGiuGhe,
  }));
};

const claimHeldSeatsForPaidBookingTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  sortedSeatIds: string[],
  maTaiKhoan: string,
  now: Date,
): Promise<void> => {
  await lockSeatsForUpdate(tx, sortedSeatIds, maSuatChieu);

  const sc = await tx.suatChieu.findUnique({
    where: { MaSuatChieu: maSuatChieu },
    select: { KhaDung: true, NgayChieu: true, GioChieu: true },
  });
  if (!sc || !sc.KhaDung) {
    throw new BadRequestError('Suất chiếu đã bị tạm khóa, không thể thực hiện thanh toán.');
  }
  if (combineShowtimeDateTime(sc.NgayChieu, sc.GioChieu) <= now) {
    throw new BadRequestError('Suất chiếu đã bắt đầu, không thể thực hiện thanh toán.');
  }

  const updateResult = await tx.gheSuatChieu.updateMany({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: sortedSeatIds },
      TrangThai: 'DANG_GIU',
      MaTaiKhoanGiu: maTaiKhoan,
      ThoiGianGiuGhe: { gte: now },
    },
    data: {
      TrangThai: 'DA_DAT',
      ThoiGianGiuGhe: null,
      MaTaiKhoanGiu: null,
    },
  });

  if (updateResult.count !== sortedSeatIds.length) {
    throw new BadRequestError('Một số ghế đã hết hạn giữ hoặc không còn thuộc quyền sở hữu của bạn.');
  }
};

/**
 * Transaction to update seats to DA_DAT, create PhieuDatVe, ChiTietDatVe, and GiaoDich.
 */
export const createPaidBookingTransaction = async (
  maKhachHang: string,
  maSuatChieu: string,
  seatIds: string[],
  phuongThuc: PhuongThucThanhToan,
  maThamChieuDoiTac: string,
  tongTien: Prisma.Decimal | number,
  seatPrices: { maGheSuatChieu: string; price: Prisma.Decimal | number }[],
  maTaiKhoan: string,
) => {
  const now = new Date();
  const sortedSeatIds = sortUniqueIds(seatIds);

  return prisma.$transaction(
    async (tx) => {
      await claimHeldSeatsForPaidBookingTx(tx, maSuatChieu, sortedSeatIds, maTaiKhoan, now);

      const phieuDatVe = await tx.phieuDatVe.create({
        data: {
          MaKhachHang: maKhachHang,
          TongTien: tongTien,
          TrangThai: 'DA_THANH_TOAN',
          KhaDung: true,
        },
      });

      await tx.chiTietDatVe.createMany({
        data: seatPrices.map((sp) => ({
          MaPhieuDat: phieuDatVe.MaPhieuDat,
          MaGheSuatChieu: sp.maGheSuatChieu,
          GiaVe: sp.price,
          KhaDung: true,
        })),
      });

      const giaoDich = await tx.giaoDich.create({
        data: {
          MaPhieuDat: phieuDatVe.MaPhieuDat,
          PhuongThuc: phuongThuc,
          SoTien: tongTien,
          TrangThai: 'THANH_CONG',
          MaGiaoDichNgoai: maThamChieuDoiTac,
          NgayGiaoDich: now,
          KhaDung: true,
        },
      });

      return { phieuDatVe, giaoDich };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
};

/**
 * Release held seats inside a transaction context.
 */
export const releaseHeldSeats = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  seatIds: string[],
  maTaiKhoan: string,
) => {
  const sortedSeatIds = sortUniqueIds(seatIds);
  await lockSeatsForUpdate(tx, sortedSeatIds, maSuatChieu);

  return tx.gheSuatChieu.updateMany({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: sortedSeatIds },
      TrangThai: 'DANG_GIU',
      MaTaiKhoanGiu: maTaiKhoan,
    },
    data: {
      TrangThai: 'TRONG',
      ThoiGianGiuGhe: null,
      MaTaiKhoanGiu: null,
    },
  });
};

/**
 * Cancel pending bookings tied to seats being manually released by the customer.
 */
export const cancelPendingBookingsForReleasedSeatsTx = async (
  tx: Prisma.TransactionClient,
  maKhachHang: string,
  seatIds: string[],
): Promise<void> => {
  const sortedSeatIds = sortUniqueIds(seatIds);
  if (sortedSeatIds.length === 0) {
    return;
  }

  const pendingBookings = await tx.phieuDatVe.findMany({
    where: {
      MaKhachHang: maKhachHang,
      TrangThai: 'CHO_THANH_TOAN',
      KhaDung: true,
      ChiTietDatVes: {
        some: { MaGheSuatChieu: { in: sortedSeatIds } },
      },
    },
    select: { MaPhieuDat: true },
  });

  if (pendingBookings.length === 0) {
    return;
  }

  const bookingIds = sortUniqueIds(pendingBookings.map((b) => b.MaPhieuDat));
  await lockBookingTransactionsAndHeaders(tx, bookingIds);

  await tx.phieuDatVe.updateMany({
    where: { MaPhieuDat: { in: bookingIds }, TrangThai: 'CHO_THANH_TOAN' },
    data: { TrangThai: 'DA_HUY' },
  });

  await tx.giaoDich.updateMany({
    where: { MaPhieuDat: { in: bookingIds }, TrangThai: 'CHO_XU_LY' },
    data: { TrangThai: 'THAT_BAI' },
  });
};

/**
 * Find booking by ID for a specific customer.
 */
export const findBookingForCustomer = async (maPhieuDat: string, maKhachHang: string) => {
  return prisma.phieuDatVe.findFirst({
    where: {
      MaPhieuDat: maPhieuDat,
      MaKhachHang: maKhachHang,
      KhaDung: true,
    },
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
};

/**
 * Cancel an unpaid (CHO_THANH_TOAN) booking, fail pending transactions, and release seats owned by the caller.
 */
export const cancelBooking = async (
  maPhieuDat: string,
  seatIds: string[],
  maTaiKhoan: string,
): Promise<void> => {
  const sortedSeatIds = sortUniqueIds(seatIds);

  await prisma.$transaction(
    async (tx) => {
      await lockBookingTransactionsAndHeaders(tx, [maPhieuDat]);
      await lockSeatsForUpdate(tx, sortedSeatIds);

      const updatedBooking = await tx.phieuDatVe.updateMany({
        where: { MaPhieuDat: maPhieuDat, TrangThai: 'CHO_THANH_TOAN' },
        data: { TrangThai: 'DA_HUY' },
      });
      if (updatedBooking.count !== 1) {
        throw new BadRequestError('Trạng thái phiếu đặt vé không hợp lệ để thực hiện hủy.');
      }

      await tx.giaoDich.updateMany({
        where: { MaPhieuDat: maPhieuDat, TrangThai: 'CHO_XU_LY' },
        data: { TrangThai: 'THAT_BAI' },
      });

      if (sortedSeatIds.length > 0) {
        await tx.gheSuatChieu.updateMany({
          where: {
            MaGheSuatChieu: { in: sortedSeatIds },
            TrangThai: 'DANG_GIU',
            MaTaiKhoanGiu: maTaiKhoan,
          },
          data: { TrangThai: 'TRONG', ThoiGianGiuGhe: null, MaTaiKhoanGiu: null },
        });
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
};

/**
 * Create a refund request.
 */
export const createRefundRequest = async (
  tx: Prisma.TransactionClient,
  maGiaoDich: string,
  soTienHoan: number,
  lyDo: string,
  bankInfo?: { TenNganHang: string; SoTaiKhoan: string; TenChuTaiKhoan: string },
) => {
  return tx.lichSuHoanTien.create({
    data: {
      MaGiaoDich: maGiaoDich,
      SoTienHoan: soTienHoan,
      LyDo: lyDo,
      TrangThai: 'CHO_XU_LY',
      NgayHoanTien: null,
      KhaDung: true,
      TenNganHang: bankInfo?.TenNganHang || null,
      SoTaiKhoan: bankInfo?.SoTaiKhoan || null,
      TenChuTaiKhoan: bankInfo?.TenChuTaiKhoan || null,
    },
  });
};

/**
 * Find pending refund request by booking ID.
 */
export const findPendingRefundRequest = async (
  maPhieuDat: string,
  tx?: Prisma.TransactionClient,
) => {
  const client = tx ?? prisma;
  return client.lichSuHoanTien.findFirst({
    where: {
      GiaoDich: { MaPhieuDat: maPhieuDat },
      TrangThai: 'CHO_XU_LY',
      KhaDung: true,
    },
  });
};

/**
 * Find successful transaction by booking ID.
 */
export const findSuccessfulTransactionByBooking = async (
  maPhieuDat: string,
  tx?: Prisma.TransactionClient,
) => {
  const client = tx ?? prisma;
  return client.giaoDich.findFirst({
    where: {
      MaPhieuDat: maPhieuDat,
      TrangThai: 'THANH_CONG',
      KhaDung: true,
    },
  });
};

const pendingBookingInclude = {
  ChiTietDatVes: {
    include: {
      GheSuatChieu: {
        include: { Ghe: true },
      },
    },
    orderBy: [
      { GheSuatChieu: { Ghe: { ViTriDay: 'asc' as const } } },
      { GheSuatChieu: { Ghe: { ViTriCot: 'asc' as const } } },
    ],
  },
  GiaoDichs: {
    orderBy: { NgayTao: 'desc' as const },
  },
};

export type PendingBookingWithDetails = Prisma.PhieuDatVeGetPayload<{
  include: typeof pendingBookingInclude;
}>;

export const findBookingByIdempotencyKeyTx = async (
  tx: Prisma.TransactionClient,
  idempotencyKey: string,
): Promise<PendingBookingWithDetails | null> => {
  const found = await tx.phieuDatVe.findUnique({
    where: { IdempotencyKey: idempotencyKey },
    select: { MaPhieuDat: true },
  });
  if (!found) {
    return null;
  }

  await lockBookingTransactionsAndHeaders(tx, [found.MaPhieuDat]);

  return tx.phieuDatVe.findUnique({
    where: { MaPhieuDat: found.MaPhieuDat },
    include: pendingBookingInclude,
  });
};

export const findActivePendingBookingsForCustomerTx = async (
  tx: Prisma.TransactionClient,
  maKhachHang: string,
  now: Date,
): Promise<PendingBookingWithDetails[]> => {
  const candidates = await tx.phieuDatVe.findMany({
    where: {
      MaKhachHang: maKhachHang,
      TrangThai: 'CHO_THANH_TOAN',
      KhaDung: true,
      OR: [{ HetHanLuc: { gt: now } }, { HetHanLuc: null }],
    },
    select: { MaPhieuDat: true },
  });

  if (candidates.length === 0) {
    return [];
  }

  const bookingIds = sortUniqueIds(candidates.map((c) => c.MaPhieuDat));
  await lockBookingTransactionsAndHeaders(tx, bookingIds);

  return tx.phieuDatVe.findMany({
    where: {
      MaPhieuDat: { in: bookingIds },
      TrangThai: 'CHO_THANH_TOAN',
      KhaDung: true,
      OR: [{ HetHanLuc: { gt: now } }, { HetHanLuc: null }],
    },
    include: pendingBookingInclude,
  });
};

const refreshHoldExpiryForPendingTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  seatIds: string[],
  maTaiKhoan: string,
  now: Date,
  paymentExpiresAt: Date,
): Promise<void> => {
  const updateResult = await tx.gheSuatChieu.updateMany({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: seatIds },
      TrangThai: 'DANG_GIU',
      MaTaiKhoanGiu: maTaiKhoan,
      ThoiGianGiuGhe: { gte: now },
    },
    data: { ThoiGianGiuGhe: paymentExpiresAt },
  });

  if (updateResult.count !== seatIds.length) {
    throw new BadRequestError('Một số ghế đã hết hạn giữ hoặc không còn thuộc quyền sở hữu của bạn.');
  }
};

export interface CreatePendingBookingParams {
  maKhachHang: string;
  maSuatChieu: string;
  seatIds: string[];
  phuongThuc: PhuongThucThanhToan;
  tongTien: Prisma.Decimal;
  seatPrices: { maGheSuatChieu: string; price: Prisma.Decimal }[];
  maTaiKhoan: string;
  paymentExpiresAt: Date;
  now: Date;
  idempotencyKey?: string;
}

export const createPendingBookingRecordsTx = async (
  tx: Prisma.TransactionClient,
  params: CreatePendingBookingParams,
) => {
  await refreshHoldExpiryForPendingTx(
    tx,
    params.maSuatChieu,
    params.seatIds,
    params.maTaiKhoan,
    params.now,
    params.paymentExpiresAt,
  );

  const phieuDatVe = await tx.phieuDatVe.create({
    data: {
      MaKhachHang: params.maKhachHang,
      TongTien: params.tongTien,
      TrangThai: 'CHO_THANH_TOAN',
      HetHanLuc: params.paymentExpiresAt,
      IdempotencyKey: params.idempotencyKey ?? null,
      KhaDung: true,
    },
  });

  await tx.chiTietDatVe.createMany({
    data: params.seatPrices.map((sp) => ({
      MaPhieuDat: phieuDatVe.MaPhieuDat,
      MaGheSuatChieu: sp.maGheSuatChieu,
      GiaVe: sp.price,
      KhaDung: true,
    })),
  });

  const giaoDich = await tx.giaoDich.create({
    data: {
      MaPhieuDat: phieuDatVe.MaPhieuDat,
      PhuongThuc: params.phuongThuc,
      SoTien: params.tongTien,
      TrangThai: 'CHO_XU_LY',
      MaGiaoDichNgoai: null,
      HetHanLuc: params.paymentExpiresAt,
      NgayGiaoDich: params.now,
      KhaDung: true,
    },
  });

  return { phieuDatVe, giaoDich };
};
