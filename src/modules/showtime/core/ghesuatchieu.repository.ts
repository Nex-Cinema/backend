import prisma from '../../../config/prisma';
import { Prisma } from '@prisma/client';
import { emitSeatStatusChangedByIds } from '../../../realtime';
import { BadRequestError } from '../../../utils/errors';

type TxOrPrisma = Prisma.TransactionClient | typeof prisma;

const sortUniqueIds = (ids: string[]): string[] =>
  Array.from(new Set(ids)).sort();

const lockExactShowtimeSeatsOrThrow = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  seatIds: string[],
  errorMessage: string,
): Promise<string[]> => {
  const sortedSeatIds = sortUniqueIds(seatIds);
  if (sortedSeatIds.length === 0) {
    return [];
  }

  const lockedSeatIds = await lockSeatsForUpdate(tx, sortedSeatIds, maSuatChieu);
  if (lockedSeatIds.length !== sortedSeatIds.length) {
    throw new BadRequestError(errorMessage);
  }

  return sortedSeatIds;
};

/**
 * Acquire row-level FOR UPDATE locks on showtime seats in deterministic ascending order
 * to prevent cross-seat deadlocks across concurrent booking transactions.
 */
export const lockSeatsForUpdate = async (
  tx: Prisma.TransactionClient,
  seatIds: string[],
  maSuatChieu?: string,
): Promise<string[]> => {
  const sortedSeatIds = sortUniqueIds(seatIds);
  if (sortedSeatIds.length === 0) {
    return [];
  }

  const rows = maSuatChieu
    ? await tx.$queryRaw<Array<{ MaGheSuatChieu: string }>>`
        SELECT MaGheSuatChieu
        FROM ghe_suat_chieu
        WHERE MaSuatChieu = ${maSuatChieu}
          AND MaGheSuatChieu IN (${Prisma.join(sortedSeatIds)})
        ORDER BY MaGheSuatChieu ASC
        FOR UPDATE
      `
    : await tx.$queryRaw<Array<{ MaGheSuatChieu: string }>>`
        SELECT MaGheSuatChieu
        FROM ghe_suat_chieu
        WHERE MaGheSuatChieu IN (${Prisma.join(sortedSeatIds)})
        ORDER BY MaGheSuatChieu ASC
        FOR UPDATE
      `;

  return rows.map((row) => row.MaGheSuatChieu);
};

const lockBookingsAndTransactionsForUpdate = async (
  tx: Prisma.TransactionClient,
  bookingIds: string[],
): Promise<string[]> => {
  const sortedBookingIds = sortUniqueIds(bookingIds);
  if (sortedBookingIds.length === 0) {
    return [];
  }

  // Follow the global lock hierarchy (giao_dich -> phieu_dat_ve -> ghe_suat_chieu)
  // so expiry cleanup never deadlocks with payment confirmation/refund flows.
  await tx.$queryRaw<Array<{ MaGiaoDich: string }>>`
    SELECT MaGiaoDich
    FROM giao_dich
    WHERE MaPhieuDat IN (${Prisma.join(sortedBookingIds)})
    ORDER BY MaGiaoDich ASC
    FOR UPDATE
  `;

  const lockedBookings = await tx.$queryRaw<Array<{ MaPhieuDat: string }>>`
    SELECT MaPhieuDat
    FROM phieu_dat_ve
    WHERE MaPhieuDat IN (${Prisma.join(sortedBookingIds)})
    ORDER BY MaPhieuDat ASC
    FOR UPDATE
  `;

  return lockedBookings.map((row) => row.MaPhieuDat);
};

const findExpiryCandidates = async (
  tx: Prisma.TransactionClient,
  now: Date,
  maSuatChieu?: string,
): Promise<{ candidateBookingIds: string[]; candidateSeatIds: string[] }> => {
  const expiredSeats = await tx.gheSuatChieu.findMany({
    where: {
      TrangThai: 'DANG_GIU',
      ThoiGianGiuGhe: { lt: now },
      ...(maSuatChieu && { MaSuatChieu: maSuatChieu }),
    },
    select: { MaGheSuatChieu: true },
  });

  const expiredSeatIds = expiredSeats.map((s) => s.MaGheSuatChieu);
  const bookingOrFilters: Prisma.PhieuDatVeWhereInput[] = [{ HetHanLuc: { lt: now } }];
  if (expiredSeatIds.length > 0) {
    bookingOrFilters.push({
      ChiTietDatVes: { some: { MaGheSuatChieu: { in: expiredSeatIds } } },
    });
  }

  const expiredBookings = await tx.phieuDatVe.findMany({
    where: {
      TrangThai: 'CHO_THANH_TOAN',
      OR: bookingOrFilters,
      ...(maSuatChieu && {
        ChiTietDatVes: { some: { GheSuatChieu: { MaSuatChieu: maSuatChieu } } },
      }),
    },
    select: {
      MaPhieuDat: true,
      ChiTietDatVes: { select: { MaGheSuatChieu: true } },
    },
  });

  const candidateBookingIds = sortUniqueIds(expiredBookings.map((b) => b.MaPhieuDat));
  const candidateSeatIds = sortUniqueIds([
    ...expiredSeatIds,
    ...expiredBookings.flatMap((b) => b.ChiTietDatVes.map((d) => d.MaGheSuatChieu)),
  ]);

  return { candidateBookingIds, candidateSeatIds };
};

const expirePendingBookingsTx = async (
  tx: Prisma.TransactionClient,
  now: Date,
  lockedBookingIds: string[],
  lockedSeatIds: string[],
): Promise<void> => {
  if (lockedBookingIds.length === 0) {
    return;
  }

  const orFilters: Prisma.PhieuDatVeWhereInput[] = [{ HetHanLuc: { lt: now } }];
  if (lockedSeatIds.length > 0) {
    orFilters.push({
      ChiTietDatVes: {
        some: {
          MaGheSuatChieu: { in: lockedSeatIds },
          GheSuatChieu: { TrangThai: 'DANG_GIU', ThoiGianGiuGhe: { lt: now } },
        },
      },
    });
  }

  const bookingsToExpire = await tx.phieuDatVe.findMany({
    where: {
      MaPhieuDat: { in: lockedBookingIds },
      TrangThai: 'CHO_THANH_TOAN',
      OR: orFilters,
    },
    select: { MaPhieuDat: true },
  });

  if (bookingsToExpire.length === 0) {
    return;
  }

  const bookingIds = bookingsToExpire.map((b) => b.MaPhieuDat);
  await tx.phieuDatVe.updateMany({
    where: { MaPhieuDat: { in: bookingIds }, TrangThai: 'CHO_THANH_TOAN' },
    data: { TrangThai: 'HET_HAN' },
  });
  await tx.giaoDich.updateMany({
    where: { MaPhieuDat: { in: bookingIds }, TrangThai: 'CHO_XU_LY' },
    data: { TrangThai: 'THAT_BAI' },
  });
};

const releaseExpiredSeatRowsTx = async (
  tx: Prisma.TransactionClient,
  now: Date,
  lockedSeatIds: string[],
  maSuatChieu?: string,
): Promise<{ count: number; lockedSeatIds: string[] }> => {
  if (lockedSeatIds.length === 0) {
    return { count: 0, lockedSeatIds: [] };
  }

  const updated = await tx.gheSuatChieu.updateMany({
    where: {
      MaGheSuatChieu: { in: lockedSeatIds },
      ...(maSuatChieu && { MaSuatChieu: maSuatChieu }),
      TrangThai: 'DANG_GIU',
      ThoiGianGiuGhe: { lt: now },
    },
    data: {
      TrangThai: 'TRONG',
      ThoiGianGiuGhe: null,
      MaTaiKhoanGiu: null,
    },
  });

  return { count: updated.count, lockedSeatIds };
};

const runReleaseExpiredHoldsTx = async (
  tx: Prisma.TransactionClient,
  now: Date,
  maSuatChieu?: string,
): Promise<{ count: number; lockedSeatIds: string[] }> => {
  const { candidateBookingIds, candidateSeatIds } = await findExpiryCandidates(
    tx,
    now,
    maSuatChieu,
  );
  if (candidateBookingIds.length === 0 && candidateSeatIds.length === 0) {
    return { count: 0, lockedSeatIds: [] };
  }

  const lockedBookingIds = await lockBookingsAndTransactionsForUpdate(
    tx,
    candidateBookingIds,
  );
  const lockedSeatIds = await lockSeatsForUpdate(tx, candidateSeatIds, maSuatChieu);
  if (lockedBookingIds.length === 0 && lockedSeatIds.length === 0) {
    return { count: 0, lockedSeatIds: [] };
  }

  await expirePendingBookingsTx(tx, now, lockedBookingIds, lockedSeatIds);
  return releaseExpiredSeatRowsTx(tx, now, lockedSeatIds, maSuatChieu);
};

/**
 * Release expired holds and expire overdue pending bookings atomically.
 * Wraps execution in a transaction automatically when no transaction client is provided.
 */
export const releaseExpiredHolds = async (
  now: Date,
  maSuatChieu?: string,
  tx?: TxOrPrisma,
): Promise<{ count: number }> => {
  if (tx && tx !== prisma) {
    const res = await runReleaseExpiredHoldsTx(tx as Prisma.TransactionClient, now, maSuatChieu);
    return { count: res.count };
  }

  const res = await prisma.$transaction((innerTx) =>
    runReleaseExpiredHoldsTx(innerTx, now, maSuatChieu),
  );
  if (res.count > 0 && res.lockedSeatIds?.length) {
    void emitSeatStatusChangedByIds(res.lockedSeatIds);
  }
  return { count: res.count };
};

/**
 * Hold seats transactionally with deterministic FOR UPDATE row locking.
 */
export const holdSeats = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  maTaiKhoan: string,
  seatIds: string[],
  expireAt: Date,
  now: Date,
): Promise<void> => {
  const sortedSeatIds = await lockExactShowtimeSeatsOrThrow(
    tx,
    maSuatChieu,
    seatIds,
    'Một hoặc nhiều ghế đã được đặt hoặc đang được giữ bởi người khác.',
  );
  if (sortedSeatIds.length === 0) {
    return;
  }

  const result = await tx.gheSuatChieu.updateMany({
    where: {
      MaGheSuatChieu: { in: sortedSeatIds },
      MaSuatChieu: maSuatChieu,
      KhaDung: true,
      SuatChieu: { KhaDung: true },
      Ghe: { KhaDung: true, LoaiGhe: { KhaDung: true } },
      OR: [
        { TrangThai: 'TRONG' },
        { TrangThai: 'DANG_GIU', ThoiGianGiuGhe: { lt: now } },
        { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: maTaiKhoan },
      ],
    },
    data: {
      TrangThai: 'DANG_GIU',
      ThoiGianGiuGhe: expireAt,
      MaTaiKhoanGiu: maTaiKhoan,
    },
  });

  if (result.count !== sortedSeatIds.length) {
    throw new BadRequestError('Một hoặc nhiều ghế đã được đặt hoặc đang được giữ bởi người khác.');
  }
};

/**
 * Cancel held seats transactionally with deterministic FOR UPDATE row locking
 * (must be owned by the caller).
 */
export const cancelHeldSeats = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  maTaiKhoan: string,
  seatIds: string[],
): Promise<void> => {
  const sortedSeatIds = await lockExactShowtimeSeatsOrThrow(
    tx,
    maSuatChieu,
    seatIds,
    'Một hoặc nhiều ghế không thuộc trạng thái đang giữ của bạn để hủy.',
  );
  if (sortedSeatIds.length === 0) {
    return;
  }

  const result = await tx.gheSuatChieu.updateMany({
    where: {
      MaGheSuatChieu: { in: sortedSeatIds },
      MaSuatChieu: maSuatChieu,
      TrangThai: 'DANG_GIU',
      MaTaiKhoanGiu: maTaiKhoan,
    },
    data: {
      TrangThai: 'TRONG',
      ThoiGianGiuGhe: null,
      MaTaiKhoanGiu: null,
    },
  });

  if (result.count !== sortedSeatIds.length) {
    throw new BadRequestError('Một hoặc nhiều ghế không thuộc trạng thái đang giữ của bạn để hủy.');
  }
};
