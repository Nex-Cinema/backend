import { Prisma, SuatChieu, TrangThaiGheSuatChieu } from '@prisma/client';
import prisma from '../../../config/prisma';
import {
  findSuatChieus,
  findSuatChieuById,
  findOverlappingShowtimes,
  lockRoomsForSchedulingTx,
  lockAllShowtimeSeatsTx,
  countTicketHistoryForShowtime,
  countActiveBookingsOrHoldsForShowtime,
  findGheSuatChieusByShowtime,
  findShowtimeForSeatMap,
} from './suatchieu.repository';
import { lockSeatsForUpdate, releaseExpiredHolds } from './ghesuatchieu.repository';
import {
  CreateSuatChieuInput,
  ToggleSeatMaintenanceInput,
  UpdateSuatChieuInput,
} from './suatchieu.validator';
import { BadRequestError, ConflictError, NotFoundError } from '../../../utils/errors';
import { combineShowtimeDateTime, formatCinemaDateTime } from '../../../utils/showtimeDateTime';
import { calculateSeatPrice, formatSeatLabel } from '../../../utils/seatPricing';
import { emitSeatStatusChanged } from '../../../realtime';
import { operationalSettings } from '../../operational-settings';

/**
 * Helper to combine NgayChieu (Date part) and GioChieu (Time part) in Vietnam cinema time (UTC+7)
 */
export const getCombinedDateTime = combineShowtimeDateTime;

const toUtcDateOnly = (date: Date): string => date.toISOString().slice(0, 10);

const assertDateWithinMovieReleaseWindow = (
  ngayChieu: Date,
  phim: { NgayKhoiChieu: Date; NgayKetThuc: Date | null },
): void => {
  const showDate = toUtcDateOnly(ngayChieu);
  const startDate = toUtcDateOnly(phim.NgayKhoiChieu);
  if (showDate < startDate) {
    throw new BadRequestError('Ngày chiếu không được trước ngày khởi chiếu của phim');
  }
  if (phim.NgayKetThuc && showDate > toUtcDateOnly(phim.NgayKetThuc)) {
    throw new BadRequestError('Ngày chiếu không được sau ngày kết thúc phát hành của phim');
  }
};

/**
 * Check if a showtime conflicts with other showtimes in the same room
 */
export const checkConflict = async (
  maPhong: string,
  ngayChieu: Date,
  gioChieu: Date,
  thoiLuongPhim: number,
  excludeMaSuatChieu?: string,
  tx?: Prisma.TransactionClient,
): Promise<void> => {
  const newStart = getCombinedDateTime(ngayChieu, gioChieu);
  const newEnd = new Date(newStart.getTime() + thoiLuongPhim * 60 * 1000);

  const existingShowtimes = await findOverlappingShowtimes(
    maPhong,
    ngayChieu,
    excludeMaSuatChieu,
    tx,
  );

  for (const esc of existingShowtimes) {
    const escStart = getCombinedDateTime(esc.NgayChieu, esc.GioChieu);
    const escEnd = new Date(escStart.getTime() + esc.Phim.ThoiLuong * 60 * 1000);

    if (newStart < escEnd && newEnd > escStart) {
      throw new BadRequestError(
        `Thời gian chiếu bị trùng lịch với suất chiếu khác trong phòng này (phim đang chiếu: ${esc.Phim.TenPhim} từ ${formatCinemaDateTime(escStart)} đến ${formatCinemaDateTime(escEnd)})`,
      );
    }
  }
};

/**
 * Retrieve all showtimes with filters
 */
export const getSuatChieus = async (filters: {
  maPhim?: string;
  maPhong?: string;
  ngayChieu?: Date;
  khaDung?: boolean;
  includeLockMetadata?: boolean;
}): Promise<any[]> => {
  return findSuatChieus(filters);
};

/**
 * Get showtime details by ID
 */
export const getSuatChieuById = async (maSuatChieu: string): Promise<any> => {
  const sc = await findSuatChieuById(maSuatChieu);
  if (!sc) {
    throw new NotFoundError('Không tìm thấy suất chiếu');
  }
  return sc;
};

/**
 * Create a new showtime and auto-generate seat layout with dynamic pricing
 */
export const createSuatChieuService = async (input: CreateSuatChieuInput): Promise<SuatChieu> => {
  // 1. Assert Phim exists and is active
  const phim = await prisma.phim.findUnique({
    where: { MaPhim: input.MaPhim },
  });
  if (!phim || !phim.KhaDung) {
    throw new NotFoundError('Không tìm thấy phim hoạt động');
  }

  // 2. Assert PhongChieu exists and is active
  const phong = await prisma.phongChieu.findUnique({
    where: { MaPhong: input.MaPhong },
    include: { LoaiPhong: true },
  });
  if (!phong || !phong.KhaDung) {
    throw new NotFoundError('Không tìm thấy phòng chiếu hoạt động');
  }

  // 3. Assert LoaiNgay exists and is active
  const loaiNgay = await prisma.loaiNgay.findUnique({
    where: { MaLoaiNgay: input.MaLoaiNgay },
  });
  if (!loaiNgay || !loaiNgay.KhaDung) {
    throw new NotFoundError('Không tìm thấy loại ngày hoạt động');
  }

  // 4. Assert time is not in the past and falls within movie release window
  const startDateTime = getCombinedDateTime(input.NgayChieu, input.GioChieu);
  if (startDateTime < new Date()) {
    throw new BadRequestError('Không thể lên lịch chiếu cho thời gian trong quá khứ');
  }
  assertDateWithinMovieReleaseWindow(input.NgayChieu, phim);

  const effectiveKhaDung = input.KhaDung ?? true;

  // 5. Lock room, check conflict, validate active seats, and create showtime in one transaction
  return prisma.$transaction(
    async (tx) => {
      await lockRoomsForSchedulingTx(tx, [input.MaPhong]);

      const lockedPhim = await tx.phim.findUnique({ where: { MaPhim: input.MaPhim } });
      if (!lockedPhim || !lockedPhim.KhaDung) {
        throw new NotFoundError('Không tìm thấy phim hoạt động');
      }
      const lockedPhong = await tx.phongChieu.findUnique({
        where: { MaPhong: input.MaPhong },
        include: { LoaiPhong: true },
      });
      if (!lockedPhong || !lockedPhong.KhaDung) {
        throw new NotFoundError('Không tìm thấy phòng chiếu hoạt động');
      }
      const lockedLoaiNgay = await tx.loaiNgay.findUnique({ where: { MaLoaiNgay: input.MaLoaiNgay } });
      if (!lockedLoaiNgay || !lockedLoaiNgay.KhaDung) {
        throw new NotFoundError('Không tìm thấy loại ngày hoạt động');
      }

      const txNow = new Date();
      if (getCombinedDateTime(input.NgayChieu, input.GioChieu) < txNow) {
        throw new BadRequestError('Không thể lên lịch chiếu cho thời gian trong quá khứ');
      }
      assertDateWithinMovieReleaseWindow(input.NgayChieu, lockedPhim);

      if (effectiveKhaDung) {
        await checkConflict(input.MaPhong, input.NgayChieu, input.GioChieu, lockedPhim.ThoiLuong, undefined, tx);
      }

      // Query active seats in the room (both seat and seat type must be active)
      const activeSeats = await tx.ghe.findMany({
        where: {
          MaPhong: input.MaPhong,
          KhaDung: true,
          LoaiGhe: { KhaDung: true },
        },
        include: {
          LoaiGhe: true,
        },
      });
      if (activeSeats.length === 0) {
        throw new BadRequestError('Phòng chiếu chưa có ghế hoạt động, không thể mở suất chiếu');
      }

      const newSc = await tx.suatChieu.create({
        data: {
          MaPhim: input.MaPhim,
          MaPhong: input.MaPhong,
          MaLoaiNgay: input.MaLoaiNgay,
          NgayChieu: input.NgayChieu,
          GioChieu: input.GioChieu,
          GiaVeGoc: input.GiaVeGoc,
          KhaDung: effectiveKhaDung,
        },
      });

      const basePrice = Number(input.GiaVeGoc);
      const phuThuPhong = Number(lockedPhong.LoaiPhong.PhuThu);
      const phuThuNgay = Number(lockedLoaiNgay.PhuThu);

      const gheSuatChieuData = activeSeats.map((seat) => {
        const phuThuGhe = Number(seat.LoaiGhe.PhuThu);
        const ticketPrice = calculateSeatPrice(basePrice, phuThuPhong, phuThuNgay, phuThuGhe, seat.SucChua);

        return {
          MaSuatChieu: newSc.MaSuatChieu,
          MaGhe: seat.MaGhe,
          TrangThai: 'TRONG' as any, // Default to TRONG
          GiaVe: ticketPrice,
          KhaDung: true,
        };
      });

      await tx.gheSuatChieu.createMany({
        data: gheSuatChieuData,
      });

      return newSc;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
};

/**
 * Update an existing showtime and handle updates to seat config or pricing
 */
export const updateSuatChieuService = async (
  maSuatChieu: string,
  input: UpdateSuatChieuInput,
): Promise<SuatChieu> => {
  // 1. Light pre-check to fail fast on 404 and determine rooms to lock
  const existingSc = await prisma.suatChieu.findUnique({
    where: { MaSuatChieu: maSuatChieu },
    select: { MaSuatChieu: true, MaPhong: true },
  });
  if (!existingSc) {
    throw new NotFoundError('Không tìm thấy suất chiếu');
  }

  const preTxTargetRoomId = input.MaPhong ?? existingSc.MaPhong;

  // Release expired holds outside the transaction to preserve global lock order.
  await releaseExpiredHolds(new Date(), maSuatChieu);

  // 2. Perform locked validation (ReadCommitted), fresh entity reads, update, and seat adjustments
  return prisma.$transaction(
    async (tx) => {
      await lockRoomsForSchedulingTx(tx, [existingSc.MaPhong, preTxTargetRoomId]);

      // Lock the showtime row BEFORE locking any ghe_suat_chieu rows so lock order is strictly
      // phong_chieu -> suat_chieu -> ghe_suat_chieu across Admin mutations and Customer giuGhe.
      await tx.$queryRaw<Array<{ MaSuatChieu: string }>>`
        SELECT MaSuatChieu
        FROM suat_chieu
        WHERE MaSuatChieu = ${maSuatChieu}
        FOR UPDATE
      `;

      // Re-read showtime under room + showtime locks so concurrent Admin updates are never evaluated on stale state
      const currentSc = await tx.suatChieu.findUnique({
        where: { MaSuatChieu: maSuatChieu },
      });
      if (!currentSc) {
        throw new NotFoundError('Không tìm thấy suất chiếu');
      }
      if (currentSc.MaPhong !== existingSc.MaPhong) {
        throw new ConflictError('Suất chiếu vừa thay đổi phòng chiếu bởi thao tác khác, vui lòng thử lại');
      }

      const lockedRoomChanged = Boolean(input.MaPhong && input.MaPhong !== currentSc.MaPhong);
      const lockedMovieChanged = Boolean(input.MaPhim && input.MaPhim !== currentSc.MaPhim);
      const lockedPriceChanged = input.GiaVeGoc !== undefined && Number(input.GiaVeGoc) !== Number(currentSc.GiaVeGoc);
      const lockedDayTypeChanged = Boolean(input.MaLoaiNgay && input.MaLoaiNgay !== currentSc.MaLoaiNgay);
      const lockedDateChanged = Boolean(input.NgayChieu && toUtcDateOnly(input.NgayChieu) !== toUtcDateOnly(currentSc.NgayChieu));
      const lockedTimeChanged = Boolean(
        input.GioChieu && input.GioChieu.toISOString().slice(11, 19) !== currentSc.GioChieu.toISOString().slice(11, 19),
      );
      const lockedDisabling = input.KhaDung === false && currentSc.KhaDung === true;
      const lockedEnabling = input.KhaDung === true && currentSc.KhaDung === false;
      const lockedEffectiveKhaDung = input.KhaDung ?? currentSc.KhaDung;
      const lockedNewMovieId = input.MaPhim ?? currentSc.MaPhim;
      const lockedNewRoomId = input.MaPhong ?? currentSc.MaPhong;
      const lockedNewDayTypeId = input.MaLoaiNgay ?? currentSc.MaLoaiNgay;
      const lockedNewNgay = input.NgayChieu ?? currentSc.NgayChieu;
      const lockedNewGio = input.GioChieu ?? currentSc.GioChieu;

      // Re-read related entities through tx so movie duration, release window, and surcharges are always fresh
      const effectivePhim = await tx.phim.findUnique({ where: { MaPhim: lockedNewMovieId } });
      if (!effectivePhim || (!effectivePhim.KhaDung && (lockedMovieChanged || lockedEffectiveKhaDung))) {
        throw new NotFoundError('Không tìm thấy phim hoạt động');
      }

      const effectivePhong = await tx.phongChieu.findUnique({
        where: { MaPhong: lockedNewRoomId },
        include: { LoaiPhong: true },
      });
      if (!effectivePhong || (!effectivePhong.KhaDung && (lockedRoomChanged || lockedEffectiveKhaDung))) {
        throw new NotFoundError('Không tìm thấy phòng chiếu hoạt động');
      }

      const effectiveLoaiNgay = await tx.loaiNgay.findUnique({ where: { MaLoaiNgay: lockedNewDayTypeId } });
      if (!effectiveLoaiNgay || (!effectiveLoaiNgay.KhaDung && (lockedDayTypeChanged || lockedEffectiveKhaDung))) {
        throw new NotFoundError('Không tìm thấy loại ngày hoạt động');
      }

      // Lock all showtime seats (room -> seats ordering) before reading counts under ReadCommitted
      await lockAllShowtimeSeatsTx(tx, maSuatChieu);
      const txNow = new Date();

      const { activeTicketCount, activeHoldCount } = await countActiveBookingsOrHoldsForShowtime(
        maSuatChieu,
        txNow,
        tx,
      );
      const historyCount = await countTicketHistoryForShowtime(maSuatChieu, tx);

      const hasActiveCommitments = activeTicketCount > 0 || activeHoldCount > 0;
      const modifiesCoreShowtime =
        lockedRoomChanged ||
        lockedMovieChanged ||
        lockedPriceChanged ||
        lockedDayTypeChanged ||
        lockedDateChanged ||
        lockedTimeChanged ||
        lockedDisabling;

      if (hasActiveCommitments && modifiesCoreShowtime) {
        throw new BadRequestError(
          'Không thể thay đổi thông tin hoặc tạm khóa suất chiếu khi đang có vé hợp lệ hoặc ghế đang được giữ',
        );
      }
      if (historyCount > 0 && lockedRoomChanged) {
        throw new BadRequestError('Không thể đổi phòng chiếu của suất chiếu đã có lịch sử đặt vé');
      }

      if (lockedDateChanged || lockedTimeChanged || lockedEnabling) {
        const startDateTime = getCombinedDateTime(lockedNewNgay, lockedNewGio);
        if (startDateTime < txNow) {
          throw new BadRequestError('Không thể lên lịch chiếu cho thời gian trong quá khứ');
        }
      }

      if (lockedMovieChanged || lockedDateChanged || lockedEnabling) {
        assertDateWithinMovieReleaseWindow(lockedNewNgay, effectivePhim);
      }

      if (
        lockedEffectiveKhaDung &&
        (lockedDateChanged || lockedTimeChanged || lockedRoomChanged || lockedMovieChanged || lockedEnabling)
      ) {
        await checkConflict(lockedNewRoomId, lockedNewNgay, lockedNewGio, effectivePhim.ThoiLuong, maSuatChieu, tx);
      }

      let replacementSeats: any[] | null = null;
      if (lockedRoomChanged) {
        replacementSeats = await tx.ghe.findMany({
          where: { MaPhong: lockedNewRoomId, KhaDung: true, LoaiGhe: { KhaDung: true } },
          include: { LoaiGhe: true },
        });
        if (replacementSeats.length === 0) {
          throw new BadRequestError('Phòng chiếu chưa có ghế hoạt động, không thể mở suất chiếu');
        }
      } else if (lockedEnabling) {
        const usableSeats = await tx.gheSuatChieu.count({
          where: {
            MaSuatChieu: maSuatChieu,
            KhaDung: true,
            Ghe: { KhaDung: true, LoaiGhe: { KhaDung: true } },
          },
        });
        if (usableSeats === 0) {
          throw new BadRequestError('Phòng chiếu chưa có ghế hoạt động, không thể mở suất chiếu');
        }
      }

      const updatedSc = await tx.suatChieu.update({
        where: { MaSuatChieu: maSuatChieu },
        data: {
          MaPhim: input.MaPhim,
          MaPhong: input.MaPhong,
          MaLoaiNgay: input.MaLoaiNgay,
          NgayChieu: input.NgayChieu,
          GioChieu: input.GioChieu,
          GiaVeGoc: input.GiaVeGoc,
          KhaDung: input.KhaDung,
        },
      });

      // If room changed, delete old seats and regenerate
      if (lockedRoomChanged && replacementSeats) {
        await tx.gheSuatChieu.deleteMany({
          where: { MaSuatChieu: maSuatChieu },
        });

        const basePrice = Number(updatedSc.GiaVeGoc);
        const phuThuPhong = Number(effectivePhong.LoaiPhong.PhuThu);
        const phuThuNgay = Number(effectiveLoaiNgay.PhuThu);

        const gheSuatChieuData = replacementSeats.map((seat) => {
          const phuThuGhe = Number(seat.LoaiGhe.PhuThu);
          const ticketPrice = calculateSeatPrice(basePrice, phuThuPhong, phuThuNgay, phuThuGhe, seat.SucChua);

          return {
            MaSuatChieu: maSuatChieu,
            MaGhe: seat.MaGhe,
            TrangThai: 'TRONG' as any,
            GiaVe: ticketPrice,
            KhaDung: true,
          };
        });

        await tx.gheSuatChieu.createMany({ data: gheSuatChieuData });
      }
      // If base price or day type changed but room did not change, recalculate prices
      else if (lockedPriceChanged || lockedDayTypeChanged) {
        const seats = await tx.gheSuatChieu.findMany({
          where: { MaSuatChieu: maSuatChieu },
          include: {
            Ghe: {
              include: {
                LoaiGhe: true,
              },
            },
          },
        });

        const basePrice = Number(updatedSc.GiaVeGoc);
        const phuThuPhong = Number(effectivePhong.LoaiPhong.PhuThu);
        const phuThuNgay = Number(effectiveLoaiNgay.PhuThu);

        for (const seat of seats) {
          const phuThuGhe = Number(seat.Ghe.LoaiGhe.PhuThu);
          const newPrice = calculateSeatPrice(basePrice, phuThuPhong, phuThuNgay, phuThuGhe, seat.Ghe.SucChua);

          await tx.gheSuatChieu.update({
            where: { MaGheSuatChieu: seat.MaGheSuatChieu },
            data: { GiaVe: newPrice },
          });
        }
      }

      return updatedSc;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
};

/**
 * Delete a showtime
 */
export const deleteSuatChieuService = async (maSuatChieu: string): Promise<SuatChieu> => {
  const existingSc = await prisma.suatChieu.findUnique({
    where: { MaSuatChieu: maSuatChieu },
    select: { MaSuatChieu: true, MaPhong: true },
  });
  if (!existingSc) {
    throw new NotFoundError('Không tìm thấy suất chiếu');
  }

  await releaseExpiredHolds(new Date(), maSuatChieu);

  return prisma.$transaction(
    async (tx) => {
      await lockRoomsForSchedulingTx(tx, [existingSc.MaPhong]);

      await tx.$queryRaw<Array<{ MaSuatChieu: string }>>`
        SELECT MaSuatChieu
        FROM suat_chieu
        WHERE MaSuatChieu = ${maSuatChieu}
        FOR UPDATE
      `;

      const currentSc = await tx.suatChieu.findUnique({
        where: { MaSuatChieu: maSuatChieu },
      });
      if (!currentSc) {
        throw new NotFoundError('Không tìm thấy suất chiếu');
      }
      if (currentSc.MaPhong !== existingSc.MaPhong) {
        throw new ConflictError('Suất chiếu vừa thay đổi phòng chiếu bởi thao tác khác, vui lòng thử lại');
      }

      await lockAllShowtimeSeatsTx(tx, maSuatChieu);
      const txNow = new Date();

      const { activeTicketCount, activeHoldCount } = await countActiveBookingsOrHoldsForShowtime(
        maSuatChieu,
        txNow,
        tx,
      );
      if (activeTicketCount > 0 || activeHoldCount > 0) {
        throw new BadRequestError('Không thể xóa suất chiếu đang có vé đặt hoặc ghế đang được giữ');
      }

      const historyCount = await countTicketHistoryForShowtime(maSuatChieu, tx);
      if (historyCount > 0) {
        throw new BadRequestError(
          'Không thể xóa suất chiếu đã có lịch sử đặt vé; vui lòng tạm khóa suất chiếu thay vì xóa',
        );
      }

      await tx.gheSuatChieu.deleteMany({
        where: { MaSuatChieu: maSuatChieu },
      });
      return tx.suatChieu.delete({
        where: { MaSuatChieu: maSuatChieu },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
};

/**
 * Retrieve the current seat layout of a showtime
 */
export const getSeatsOfShowtimeService = async (maSuatChieu: string): Promise<any[]> => {
  // Verify showtime exists
  const existingSc = await prisma.suatChieu.findUnique({
    where: { MaSuatChieu: maSuatChieu },
  });
  if (!existingSc) {
    throw new NotFoundError('Không tìm thấy suất chiếu');
  }

  return findGheSuatChieusByShowtime(maSuatChieu);
};

interface SeatMapRowData {
  MaGheSuatChieu: string | null;
  MaGhe: string;
  TenGhe: string;
  LoaiGhe: string;
  SoThuTu: number;
  DoRongCot: number;
  SucChua: number;
  TenLoaiGhe: string;
  GiaPhuThuLoaiGhe: number;
  TrangThai: TrangThaiGheSuatChieu;
  ThoiGianGiuGhe: Date | null;
  GiaVeTinhToan: number;
  _row: string;
}

export const resolveShowtimeSeatStatus = (
  gsc: {
    TrangThai: TrangThaiGheSuatChieu;
    KhaDung: boolean;
    ThoiGianGiuGhe: Date | null;
    Ghe: { KhaDung: boolean; LoaiGhe?: { KhaDung?: boolean } };
  },
  now: Date,
): { finalStatus: TrangThaiGheSuatChieu; finalExpiry: Date | null } => {
  const seatTypeActive = gsc.Ghe.LoaiGhe?.KhaDung ?? true;
  if (
    gsc.TrangThai === TrangThaiGheSuatChieu.BAO_TRI
    || !gsc.KhaDung
    || !gsc.Ghe.KhaDung
    || !seatTypeActive
  ) {
    return { finalStatus: TrangThaiGheSuatChieu.BAO_TRI, finalExpiry: null };
  }
  const isExpired =
    gsc.TrangThai === TrangThaiGheSuatChieu.DANG_GIU
    && Boolean(gsc.ThoiGianGiuGhe && new Date(gsc.ThoiGianGiuGhe) < now);
  return {
    finalStatus: isExpired ? TrangThaiGheSuatChieu.TRONG : gsc.TrangThai,
    finalExpiry: isExpired ? null : gsc.ThoiGianGiuGhe,
  };
};

type SeatMapShowtime = NonNullable<Awaited<ReturnType<typeof findShowtimeForSeatMap>>>;

const mapShowtimeSeatEntry = (
  gsc: SeatMapShowtime['GheSuatChieus'][number],
  now: Date,
): SeatMapRowData => {
  const seatSurcharge = Number(gsc.Ghe.LoaiGhe.PhuThu);
  const { finalStatus, finalExpiry } = resolveShowtimeSeatStatus(gsc, now);
  return {
    MaGheSuatChieu: gsc.MaGheSuatChieu,
    MaGhe: gsc.MaGhe,
    TenGhe: formatSeatLabel(gsc.Ghe.ViTriDay, gsc.Ghe.ViTriCot, gsc.Ghe.DoRongCot),
    LoaiGhe: gsc.Ghe.MaLoaiGhe,
    SoThuTu: gsc.Ghe.ViTriCot,
    DoRongCot: gsc.Ghe.DoRongCot,
    SucChua: gsc.Ghe.SucChua,
    TenLoaiGhe: gsc.Ghe.LoaiGhe.TenLoaiGhe,
    GiaPhuThuLoaiGhe: seatSurcharge,
    TrangThai: finalStatus,
    ThoiGianGiuGhe: finalExpiry,
    GiaVeTinhToan: Number(gsc.GiaVe),
    _row: gsc.Ghe.ViTriDay,
  };
};

const mapRoomMaintenanceSeatEntry = (
  ghe: SeatMapShowtime['PhongChieu']['Ghes'][number],
  basePrice: number,
  roomSurcharge: number,
  daySurcharge: number,
): SeatMapRowData => {
  const seatSurcharge = Number(ghe.LoaiGhe.PhuThu);
  return {
    MaGheSuatChieu: null,
    MaGhe: ghe.MaGhe,
    TenGhe: formatSeatLabel(ghe.ViTriDay, ghe.ViTriCot, ghe.DoRongCot),
    LoaiGhe: ghe.MaLoaiGhe,
    SoThuTu: ghe.ViTriCot,
    DoRongCot: ghe.DoRongCot,
    SucChua: ghe.SucChua,
    TenLoaiGhe: ghe.LoaiGhe.TenLoaiGhe,
    GiaPhuThuLoaiGhe: seatSurcharge,
    TrangThai: TrangThaiGheSuatChieu.BAO_TRI,
    ThoiGianGiuGhe: null,
    GiaVeTinhToan: calculateSeatPrice(basePrice, roomSurcharge, daySurcharge, seatSurcharge, ghe.SucChua),
    _row: ghe.ViTriDay,
  };
};

const buildSeatMapEntries = (
  sc: SeatMapShowtime,
  basePrice: number,
  roomSurcharge: number,
  daySurcharge: number,
  now: Date,
) => {
  const showtimeSeatIdsByGhe = new Set(sc.GheSuatChieus.map((gsc) => gsc.MaGhe));
  const entries = sc.GheSuatChieus.map((gsc) => mapShowtimeSeatEntry(gsc, now));

  for (const ghe of sc.PhongChieu.Ghes ?? []) {
    if (!ghe.KhaDung && !showtimeSeatIdsByGhe.has(ghe.MaGhe)) {
      entries.push(mapRoomMaintenanceSeatEntry(ghe, basePrice, roomSurcharge, daySurcharge));
    }
  }

  return entries
    .sort((a, b) => a._row.localeCompare(b._row) || a.SoThuTu - b.SoThuTu)
    .map(({ _row, ...seat }) => seat);
};

const computeShowtimeEndTime = (sc: SeatMapShowtime): Date => {
  const rawEnd = (sc as { GioKetThuc?: Date | string }).GioKetThuc;
  if (rawEnd) {
    return new Date(rawEnd);
  }
  const end = new Date(sc.GioChieu);
  end.setMinutes(end.getMinutes() + sc.Phim.ThoiLuong);
  return end;
};

/**
 * Service to get seat map and seat statuses for a showtime
 */
export const getSeatMap = async (maSuatChieu: string) => {
  const now = new Date();
  await releaseExpiredHolds(now, maSuatChieu);

  const sc = await findShowtimeForSeatMap(maSuatChieu);
  if (!sc) {
    throw new NotFoundError(`Không tìm thấy suất chiếu với mã: ${maSuatChieu}`);
  }

  const settings = await operationalSettings.get();
  const basePrice = Number(sc.GiaVeGoc);
  const roomSurcharge = Number(sc.PhongChieu.LoaiPhong.PhuThu);
  const daySurcharge = Number(sc.LoaiNgay.PhuThu);

  return {
    ThoiGianGiuGhePhut: settings.ThoiGianGiuGhePhut,
    SuatChieu: {
      MaSuatChieu: sc.MaSuatChieu,
      NgayChieu: sc.NgayChieu,
      GioChieu: sc.GioChieu,
      GioKetThuc: computeShowtimeEndTime(sc),
      GiaVeGoc: basePrice,
    },
    Phim: {
      MaPhim: sc.Phim.MaPhim,
      TenPhim: sc.Phim.TenPhim,
      ThoiLuong: sc.Phim.ThoiLuong,
      GioiHanTuoi: sc.Phim.GioiHanTuoi,
      Trailer: sc.Phim.Trailer,
      Trailer3D: sc.Phim.Trailer3D,
    },
    PhongChieu: { MaPhongChieu: sc.PhongChieu.MaPhong, TenPhong: sc.PhongChieu.TenPhong },
    LoaiPhong: {
      MaLoaiPhong: sc.PhongChieu.LoaiPhong.MaLoaiPhong,
      TenLoaiPhong: sc.PhongChieu.LoaiPhong.TenLoaiPhong,
      GiaPhuThu: roomSurcharge,
    },
    SoDoGhe: {
      MaSoDoGhe: sc.PhongChieu.SoDoGhe.MaSoDo,
      TongHang: sc.PhongChieu.SoDoGhe.SoHang,
      TongCot: sc.PhongChieu.SoDoGhe.SoCot,
      CauTruc: sc.PhongChieu.SoDoGhe.CauTruc,
    },
    Ghe: buildSeatMapEntries(sc, basePrice, roomSurcharge, daySurcharge, now),
  };
};

const lockSeatsForMaintenanceTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  sortedSeatIds: string[],
): Promise<void> => {
  const locked = await tx.gheSuatChieu.updateMany({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: sortedSeatIds },
      TrangThai: TrangThaiGheSuatChieu.TRONG,
      KhaDung: true,
      Ghe: { KhaDung: true, LoaiGhe: { KhaDung: true } },
    },
    data: {
      TrangThai: TrangThaiGheSuatChieu.BAO_TRI,
      ThoiGianGiuGhe: null,
      MaTaiKhoanGiu: null,
    },
  });
  if (locked.count !== sortedSeatIds.length) {
    throw new BadRequestError(
      'Chỉ có thể khóa bảo trì các ghế đang ở trạng thái trống (TRONG).',
    );
  }
};

const unlockSeatsFromMaintenanceTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  sortedSeatIds: string[],
): Promise<void> => {
  const roomLockedSeat = await tx.gheSuatChieu.findFirst({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: sortedSeatIds },
      Ghe: { OR: [{ KhaDung: false }, { LoaiGhe: { KhaDung: false } }] },
    },
    select: { MaGheSuatChieu: true },
  });
  if (roomLockedSeat) {
    throw new BadRequestError(
      'Ghế hoặc loại ghế đang bị khóa ở cấp phòng chiếu, vui lòng mở khóa tại cấu hình phòng chiếu trước.',
    );
  }

  const unlocked = await tx.gheSuatChieu.updateMany({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: sortedSeatIds },
      Ghe: { KhaDung: true, LoaiGhe: { KhaDung: true } },
      OR: [
        { TrangThai: TrangThaiGheSuatChieu.BAO_TRI },
        { TrangThai: TrangThaiGheSuatChieu.TRONG, KhaDung: false },
      ],
    },
    data: {
      TrangThai: TrangThaiGheSuatChieu.TRONG,
      KhaDung: true,
      ThoiGianGiuGhe: null,
      MaTaiKhoanGiu: null,
    },
  });
  if (unlocked.count !== sortedSeatIds.length) {
    throw new BadRequestError(
      'Chỉ có thể mở khóa các ghế đang ở trạng thái bảo trì (BAO_TRI).',
    );
  }
};

/**
 * Admin toggle maintenance lock (BAO_TRI) for specific showtime seats without overwriting DANG_GIU/DA_DAT.
 */
export const toggleSeatMaintenanceService = async (
  maSuatChieu: string,
  input: ToggleSeatMaintenanceInput,
) => {
  const showtime = await prisma.suatChieu.findFirst({
    where: { MaSuatChieu: maSuatChieu, KhaDung: true },
  });
  if (!showtime) {
    throw new NotFoundError('Không tìm thấy suất chiếu');
  }

  const now = new Date();
  if (combineShowtimeDateTime(showtime.NgayChieu, showtime.GioChieu) <= now) {
    throw new BadRequestError(
      'Suất chiếu đã bắt đầu hoặc đã diễn ra, không thể thay đổi trạng thái bảo trì ghế.',
    );
  }

  const sortedSeatIds = Array.from(new Set(input.DanhSachMaGheSuatChieu)).sort();

  // Release expired holds before locking target seats to avoid cross-set seat lock inversion.
  await releaseExpiredHolds(now, maSuatChieu);

  const updatedSeats = await prisma.$transaction(async (tx) => {
    const lockedIds = await lockSeatsForUpdate(tx, sortedSeatIds, maSuatChieu);
    if (lockedIds.length !== sortedSeatIds.length) {
      throw new NotFoundError('Một hoặc nhiều ghế không thuộc suất chiếu này.');
    }

    if (input.BaoTri) {
      await lockSeatsForMaintenanceTx(tx, maSuatChieu, sortedSeatIds);
    } else {
      await unlockSeatsFromMaintenanceTx(tx, maSuatChieu, sortedSeatIds);
    }

    return tx.gheSuatChieu.findMany({
      where: { MaSuatChieu: maSuatChieu, MaGheSuatChieu: { in: sortedSeatIds } },
      select: { MaGheSuatChieu: true, TrangThai: true },
    });
  });

  emitSeatStatusChanged(maSuatChieu, sortedSeatIds);

  return {
    MaSuatChieu: maSuatChieu,
    DanhSachGhe: updatedSeats,
  };
};
