import {
  PhuongThucThanhToan,
  Prisma,
  TrangThaiGheSuatChieu,
  TrangThaiGiaoDich,
  TrangThaiPhieuDatVe,
} from '@prisma/client';
import prisma from '../../../config/prisma';
import { milliseconds } from '../../../shared/time';
import { BadRequestError, NotFoundError } from '../../../utils/errors';
import { formatSeatLabel } from '../../../utils/seatPricing';
import { combineShowtimeDateTime } from '../../../utils/showtimeDateTime';
import { operationalSettings } from '../../operational-settings';
import { seatHoldOperations } from '../../showtime';
import { emitSeatStatusChanged } from '../bookingDomain.service';

export interface CounterSaleInput {
  MaSuatChieu: string;
  DanhSachMaGheSuatChieu: string[];
  PhuongThucThanhToan: 'TIEN_MAT' | 'PAYOS';
  TenKhachHang?: string;
  SoDienThoai?: string;
}

interface PricedCounterSeat {
  maGheSuatChieu: string;
  tenGhe: string;
  priceDecimal: Prisma.Decimal;
  price: number;
}

const validateAndSortCounterSeatIds = (rawSeatIds: string[]): string[] => {
  const uniqueSeatIds = Array.from(new Set(rawSeatIds));
  if (uniqueSeatIds.length === 0) {
    throw new BadRequestError('Phải chọn ít nhất một ghế.');
  }
  if (uniqueSeatIds.length !== rawSeatIds.length) {
    throw new BadRequestError('Danh sách ghế không được chứa mã trùng nhau.');
  }
  return [...uniqueSeatIds].sort();
};

const resolveCounterExpiry = async (
  maSuatChieu: string,
  paymentMethod: 'TIEN_MAT' | 'PAYOS',
  now: Date,
): Promise<Date | null> => {
  const showtime = await prisma.suatChieu.findFirst({
    where: { MaSuatChieu: maSuatChieu, KhaDung: true },
  });
  if (!showtime) throw new NotFoundError('Không tìm thấy suất chiếu.');
  if (combineShowtimeDateTime(showtime.NgayChieu, showtime.GioChieu) <= now) {
    throw new BadRequestError('Suất chiếu đã bắt đầu, không thể bán vé.');
  }

  if (paymentMethod !== 'PAYOS') {
    return null;
  }

  const settings = await operationalSettings.get();
  return new Date(now.getTime() + milliseconds.minutes(settings.ThoiGianGiuGhePhut));
};

const lockAndPriceCounterSeats = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  seatIds: string[],
): Promise<{ seatPrices: PricedCounterSeat[]; totalAmountDecimal: Prisma.Decimal }> => {
  const lockedSeatIds = await seatHoldOperations.lockSeatsForUpdate(tx, seatIds, maSuatChieu);
  if (lockedSeatIds.length !== seatIds.length) {
    throw new BadRequestError('Một hoặc nhiều ghế không còn trống. Vui lòng tải lại sơ đồ ghế.');
  }

  const seats = await tx.gheSuatChieu.findMany({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: seatIds },
      KhaDung: true,
      Ghe: { KhaDung: true, LoaiGhe: { KhaDung: true } },
    },
    include: { Ghe: true },
    orderBy: [{ Ghe: { ViTriDay: 'asc' } }, { Ghe: { ViTriCot: 'asc' } }],
  });
  if (seats.length !== seatIds.length || seats.some((seat) => seat.TrangThai !== TrangThaiGheSuatChieu.TRONG)) {
    throw new BadRequestError('Một hoặc nhiều ghế không còn trống. Vui lòng tải lại sơ đồ ghế.');
  }

  let totalAmountDecimal = new Prisma.Decimal(0);
  const seatPrices = seats.map((seat) => {
    const priceDecimal = new Prisma.Decimal(seat.GiaVe);
    totalAmountDecimal = totalAmountDecimal.add(priceDecimal);
    return {
      maGheSuatChieu: seat.MaGheSuatChieu,
      tenGhe: formatSeatLabel(seat.Ghe.ViTriDay, seat.Ghe.ViTriCot, seat.Ghe.DoRongCot),
      priceDecimal,
      price: priceDecimal.toNumber(),
    };
  });

  return { seatPrices, totalAmountDecimal };
};

const claimCounterSeats = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  seatIds: string[],
  adminAccountId: string,
  pending: boolean,
  expiresAt: Date | null,
): Promise<void> => {
  const updateResult = await tx.gheSuatChieu.updateMany({
    where: {
      MaSuatChieu: maSuatChieu,
      MaGheSuatChieu: { in: seatIds },
      TrangThai: TrangThaiGheSuatChieu.TRONG,
      KhaDung: true,
      Ghe: { KhaDung: true, LoaiGhe: { KhaDung: true } },
    },
    data: pending
      ? { TrangThai: TrangThaiGheSuatChieu.DANG_GIU, MaTaiKhoanGiu: adminAccountId, ThoiGianGiuGhe: expiresAt }
      : { TrangThai: TrangThaiGheSuatChieu.DA_DAT, MaTaiKhoanGiu: null, ThoiGianGiuGhe: null },
  });
  if (updateResult.count !== seatIds.length) {
    throw new BadRequestError('Một hoặc nhiều ghế vừa được người khác chọn. Vui lòng tải lại sơ đồ ghế.');
  }
};

const persistCounterSaleOrder = async (
  tx: Prisma.TransactionClient,
  params: {
    input: CounterSaleInput;
    adminAccountId: string;
    seatIds: string[];
    seatPrices: PricedCounterSeat[];
    totalAmountDecimal: Prisma.Decimal;
    expiresAt: Date | null;
    now: Date;
  },
) => {
  const { input, adminAccountId, seatIds, seatPrices, totalAmountDecimal, expiresAt, now } = params;
  const pending = input.PhuongThucThanhToan === 'PAYOS';

  await claimCounterSeats(tx, input.MaSuatChieu, seatIds, adminAccountId, pending, expiresAt);

  const booking = await tx.phieuDatVe.create({
    data: {
      MaKhachHang: null,
      KenhDat: 'TAI_QUAY',
      TenKhachHangTaiQuay: input.TenKhachHang || null,
      SoDienThoaiTaiQuay: input.SoDienThoai || null,
      TongTien: totalAmountDecimal,
      TrangThai: pending ? TrangThaiPhieuDatVe.CHO_THANH_TOAN : TrangThaiPhieuDatVe.DA_THANH_TOAN,
      HetHanLuc: expiresAt,
      KhaDung: true,
    },
  });

  await tx.chiTietDatVe.createMany({
    data: seatPrices.map((seat) => ({
      MaPhieuDat: booking.MaPhieuDat,
      MaGheSuatChieu: seat.maGheSuatChieu,
      GiaVe: seat.priceDecimal,
      KhaDung: true,
    })),
  });

  const transaction = await tx.giaoDich.create({
    data: {
      MaPhieuDat: booking.MaPhieuDat,
      PhuongThuc: input.PhuongThucThanhToan as PhuongThucThanhToan,
      SoTien: totalAmountDecimal,
      TrangThai: pending ? TrangThaiGiaoDich.CHO_XU_LY : TrangThaiGiaoDich.THANH_CONG,
      HetHanLuc: expiresAt,
      NgayGiaoDich: now,
      KhaDung: true,
    },
  });

  return {
    MaPhieuDat: booking.MaPhieuDat,
    MaGiaoDich: transaction.MaGiaoDich,
    TongTien: totalAmountDecimal.toNumber(),
    TrangThai: booking.TrangThai,
    PhuongThucThanhToan: transaction.PhuongThuc,
    QRPayload: pending ? null : `QR_${booking.MaPhieuDat}`,
    ThoiGianHetHan: expiresAt,
    DanhSachGhe: seatPrices.map((seat) => ({ TenGhe: seat.tenGhe, GiaVe: seat.price })),
  };
};

export const createCounterSale = async (input: CounterSaleInput, adminAccountId: string) => {
  const seatIds = validateAndSortCounterSeatIds(input.DanhSachMaGheSuatChieu);
  const now = new Date();
  const expiresAt = await resolveCounterExpiry(
    input.MaSuatChieu,
    input.PhuongThucThanhToan,
    now,
  );

  const result = await prisma.$transaction(async (tx) => {
    await seatHoldOperations.releaseExpiredHolds(now, input.MaSuatChieu, tx);
    const { seatPrices, totalAmountDecimal } = await lockAndPriceCounterSeats(
      tx,
      input.MaSuatChieu,
      seatIds,
    );

    return persistCounterSaleOrder(tx, {
      input,
      adminAccountId,
      seatIds,
      seatPrices,
      totalAmountDecimal,
      expiresAt,
      now,
    });
  });

  emitSeatStatusChanged(input.MaSuatChieu, seatIds);
  return result;
};
