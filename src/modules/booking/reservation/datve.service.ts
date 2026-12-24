import { Prisma } from '@prisma/client';
import prisma from '../../../config/prisma';
import { MAX_SEATS_PER_BOOKING } from '../../../shared/booking.constants';
import { milliseconds } from '../../../shared/time';
import { BadRequestError, ConflictError, NotFoundError } from '../../../utils/errors';
import { formatSeatLabel } from '../../../utils/seatPricing';
import { combineShowtimeDateTime } from '../../../utils/showtimeDateTime';
import { identityQueries } from '../../identity';
import { operationalSettings } from '../../operational-settings';
import { seatHoldOperations } from '../../showtime';
import { bookingDomainService, emitSeatStatusChanged } from '../bookingDomain.service';
import {
  cancelBooking,
  cancelPendingBookingsForReleasedSeatsTx,
  createPaidBookingTransaction,
  createPendingBookingRecordsTx,
  createRefundRequest,
  findActivePendingBookingsForCustomerTx,
  findAffectedRowSnapshotsTx,
  findBookingByIdempotencyKeyTx,
  findBookingForCustomer,
  findHeldSeatsForPayment,
  findPendingRefundRequest,
  findSuccessfulTransactionByBooking,
  lockCustomerForCheckoutTx,
  type PendingBookingWithDetails,
  releaseHeldSeats,
} from './datve.repository';
import { type RowSeatSnapshot, validateNoSingleSeatGap } from './seatGap';

const { holdSeats, cancelHeldSeats, releaseExpiredHolds } = seatHoldOperations;
const { findCustomerByAccountId } = identityQueries;
const MAX_IDEMPOTENCY_KEY_LENGTH = 100;

const sortUniqueIds = (ids: string[]): string[] =>
  Array.from(new Set(ids)).sort();

const arraysEqual = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const normalizeIdempotencyKey = (key?: string): string | undefined => {
  const trimmed = key?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new BadRequestError(`Idempotency-Key không được vượt quá ${MAX_IDEMPOTENCY_KEY_LENGTH} ký tự.`);
  }
  return trimmed;
};

const isSeatHoldableByAccount = (
  seat: RowSeatSnapshot,
  maTaiKhoan: string,
  now: Date,
): boolean => {
  if (!seat.khaDung) return false;
  if (seat.trangThai === 'TRONG') return true;
  if (seat.trangThai !== 'DANG_GIU') return false;
  return (
    seat.maTaiKhoanGiu === maTaiKhoan
    || !seat.thoiGianGiuGhe
    || seat.thoiGianGiuGhe < now
  );
};

const computeSeatPricesFromGheSuatChieu = (
  heldSeats: Array<{
    MaGheSuatChieu: string;
    GiaVe: Prisma.Decimal;
    Ghe: { ViTriDay: string; ViTriCot: number; DoRongCot: number };
  }>,
) => {
  let totalAmountDecimal = new Prisma.Decimal(0);
  const seatPrices = heldSeats.map((seat) => {
    const priceDecimal = new Prisma.Decimal(seat.GiaVe);
    totalAmountDecimal = totalAmountDecimal.add(priceDecimal);
    return {
      maGheSuatChieu: seat.MaGheSuatChieu,
      priceDecimal,
      price: priceDecimal.toNumber(),
      tenGhe: formatSeatLabel(seat.Ghe.ViTriDay, seat.Ghe.ViTriCot, seat.Ghe.DoRongCot),
    };
  });

  return { seatPrices, totalAmountDecimal, totalAmount: totalAmountDecimal.toNumber() };
};

const buildPendingCheckoutPayload = (params: {
  maPhieuDat: string;
  maGiaoDich: string | null;
  tongTien: number;
  trangThai: string;
  hetHanLuc: Date | null;
  ngayTao: Date;
  seats: Array<{ maGheSuatChieu: string; tenGhe: string; price: number }>;
}) => ({
  success: true,
  message: 'Tạo phiếu đặt vé thành công, vui lòng thanh toán.',
  data: {
    MaPhieuDat: params.maPhieuDat,
    MaGiaoDich: params.maGiaoDich,
    TongTien: params.tongTien,
    TrangThai: params.trangThai,
    HetHanLuc: params.hetHanLuc,
    NgayTao: params.ngayTao,
    DanhSachGhe: params.seats.map((s) => ({
      MaGheSuatChieu: s.maGheSuatChieu,
      TenGhe: s.tenGhe,
      GiaVe: s.price,
    })),
  },
});

const formatPendingBookingResponse = (booking: PendingBookingWithDetails) => {
  const pendingTx = booking.GiaoDichs.find((g) => g.TrangThai === 'CHO_XU_LY') ?? booking.GiaoDichs[0];
  return buildPendingCheckoutPayload({
    maPhieuDat: booking.MaPhieuDat,
    maGiaoDich: pendingTx?.MaGiaoDich ?? null,
    tongTien: Number(booking.TongTien),
    trangThai: booking.TrangThai,
    hetHanLuc: booking.HetHanLuc,
    ngayTao: booking.NgayTao,
    seats: booking.ChiTietDatVes.map((detail) => ({
      maGheSuatChieu: detail.MaGheSuatChieu,
      tenGhe: formatSeatLabel(
        detail.GheSuatChieu.Ghe.ViTriDay,
        detail.GheSuatChieu.Ghe.ViTriCot,
        detail.GheSuatChieu.Ghe.DoRongCot,
      ),
      price: Number(detail.GiaVe),
    })),
  });
};

const assertReusableIdempotentBooking = (
  booking: PendingBookingWithDetails,
  params: {
    maKhachHang: string;
    maSuatChieu: string;
    sortedSeatIds: string[];
    phuongThuc: 'VNPAY' | 'PAYOS';
    now: Date;
  },
): void => {
  const { maKhachHang, maSuatChieu, sortedSeatIds, phuongThuc, now } = params;
  if (booking.MaKhachHang !== maKhachHang) {
    throw new ConflictError('Idempotency-Key đã được sử dụng.');
  }

  const bookingSeatIds = sortUniqueIds(booking.ChiTietDatVes.map((d) => d.MaGheSuatChieu));
  const sameShowtime = booking.ChiTietDatVes.every(
    (d) => d.GheSuatChieu.MaSuatChieu === maSuatChieu,
  );
  const pendingTx = booking.GiaoDichs.find((g) => g.TrangThai === 'CHO_XU_LY') ?? booking.GiaoDichs[0];
  const sameMethod = !pendingTx || pendingTx.PhuongThuc === phuongThuc;
  const stillActive =
    booking.TrangThai === 'CHO_THANH_TOAN'
    && Boolean(booking.HetHanLuc && booking.HetHanLuc > now);

  if (!sameShowtime || !arraysEqual(bookingSeatIds, sortedSeatIds) || !sameMethod || !stillActive) {
    throw new ConflictError('Idempotency-Key đã được sử dụng cho yêu cầu khác hoặc đơn đã hết hiệu lực.');
  }
};

const findMatchingOrConflictingPendingBooking = (
  activeBookings: PendingBookingWithDetails[],
  params: {
    maSuatChieu: string;
    sortedSeatIds: string[];
    phuongThuc: 'VNPAY' | 'PAYOS';
    now: Date;
  },
): PendingBookingWithDetails | null => {
  const { maSuatChieu, sortedSeatIds, phuongThuc, now } = params;
  const requestedSet = new Set(sortedSeatIds);

  for (const booking of activeBookings) {
    const bookingSeatIds = sortUniqueIds(booking.ChiTietDatVes.map((d) => d.MaGheSuatChieu));
    if (!bookingSeatIds.some((id) => requestedSet.has(id))) continue;

    const sameShowtime = booking.ChiTietDatVes.every(
      (d) => d.GheSuatChieu.MaSuatChieu === maSuatChieu,
    );
    const exactMatch = sameShowtime && arraysEqual(bookingSeatIds, sortedSeatIds);
    if (!exactMatch || !booking.HetHanLuc || booking.HetHanLuc <= now) {
      throw new ConflictError('Một hoặc nhiều ghế đang nằm trong đơn chờ thanh toán khác của bạn.');
    }

    const pendingTx = booking.GiaoDichs.find((g) => g.TrangThai === 'CHO_XU_LY') ?? booking.GiaoDichs[0];
    if (pendingTx && pendingTx.PhuongThuc !== phuongThuc) {
      throw new ConflictError('Đơn chờ thanh toán hiện tại đang dùng phương thức thanh toán khác.');
    }

    return booking;
  }

  return null;
};

const validateShowtimeOpenForBookingTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  now: Date,
  action: 'hold' | 'payment',
): Promise<void> => {
  const sc = await tx.suatChieu.findUnique({
    where: { MaSuatChieu: maSuatChieu },
    select: { MaSuatChieu: true, KhaDung: true, NgayChieu: true, GioChieu: true },
  });
  if (!sc) {
    throw new NotFoundError(`Không tìm thấy suất chiếu với mã: ${maSuatChieu}`);
  }
  if (!sc.KhaDung) {
    throw new BadRequestError(
      action === 'hold'
        ? 'Suất chiếu đã bị tạm khóa, không thể giữ ghế.'
        : 'Suất chiếu đã bị tạm khóa, không thể thực hiện thanh toán.',
    );
  }
  if (combineShowtimeDateTime(sc.NgayChieu, sc.GioChieu) <= now) {
    throw new BadRequestError(
      action === 'hold'
        ? 'Suất chiếu đã bắt đầu, không thể giữ ghế.'
        : 'Suất chiếu đã bắt đầu, không thể thực hiện thanh toán.',
    );
  }
};

const validateShowtimeOpenForHold = async (maSuatChieu: string, now: Date): Promise<void> => {
  const sc = await prisma.suatChieu.findFirst({
    where: { MaSuatChieu: maSuatChieu, KhaDung: true },
  });
  if (!sc) {
    throw new NotFoundError(`Không tìm thấy suất chiếu với mã: ${maSuatChieu}`);
  }
  if (combineShowtimeDateTime(sc.NgayChieu, sc.GioChieu) <= now) {
    throw new BadRequestError('Suất chiếu đã bắt đầu, không thể giữ ghế.');
  }
};

const assertWithinBookingCapacity = (capacities: Array<number | undefined>): void => {
  const totalCapacity = capacities.reduce<number>(
    (total, value) => total + Math.max(1, Number(value) || 1),
    0,
  );
  if (totalCapacity > MAX_SEATS_PER_BOOKING) {
    throw new BadRequestError(
      `Mỗi lần đặt chỉ được chọn tối đa ${MAX_SEATS_PER_BOOKING} chỗ ngồi (ghế đôi tính 2 chỗ).`,
    );
  }
};

const holdSeatsWithGapCheckTx = async (
  tx: Prisma.TransactionClient,
  params: {
    maSuatChieu: string;
    sortedSeatIds: string[];
    maTaiKhoan: string;
    expireAt: Date;
    expectedTotal?: number;
    now: Date;
  },
) => {
  const { maSuatChieu, sortedSeatIds, maTaiKhoan, expireAt } = params;

  // Lock suat_chieu FIRST before locking ghe_suat_chieu rows to match Admin's
  // phong_chieu -> suat_chieu -> ghe_suat_chieu hierarchy and prevent InnoDB deadlocks.
  const txNow = new Date();
  const lockedShowtimes = await tx.$queryRaw<
    Array<{ MaSuatChieu: string; KhaDung: boolean | number; NgayChieu: Date; GioChieu: Date }>
  >`
    SELECT MaSuatChieu, KhaDung, NgayChieu, GioChieu
    FROM suat_chieu
    WHERE MaSuatChieu = ${maSuatChieu}
    FOR UPDATE
  `;
  const lockedShowtime = lockedShowtimes[0];
  if (!lockedShowtime) {
    throw new NotFoundError(`Không tìm thấy suất chiếu với mã: ${maSuatChieu}`);
  }
  if (!Boolean(lockedShowtime.KhaDung)) {
    throw new BadRequestError('Suất chiếu đã bị tạm khóa, không thể giữ ghế.');
  }
  if (combineShowtimeDateTime(lockedShowtime.NgayChieu, lockedShowtime.GioChieu) <= txNow) {
    throw new BadRequestError('Suất chiếu đã bắt đầu, không thể giữ ghế.');
  }

  const rowSeats = await findAffectedRowSnapshotsTx(tx, maSuatChieu, sortedSeatIds, 'neighborhood');

  const rowSeatMap = new Map(rowSeats.map((s) => [s.maGheSuatChieu, s]));
  const allHoldable = sortedSeatIds.every((id) => {
    const seat = rowSeatMap.get(id);
    return seat !== undefined && isSeatHoldableByAccount(seat, maTaiKhoan, txNow);
  });
  if (!allHoldable) {
    throw new BadRequestError('Một hoặc nhiều ghế đã được đặt hoặc đang được giữ bởi người khác.');
  }

  assertWithinBookingCapacity(sortedSeatIds.map((id) => rowSeatMap.get(id)?.sucChua));
  validateNoSingleSeatGap(rowSeats, { selectedSeatIds: sortedSeatIds, maTaiKhoan, now: txNow });
  await holdSeats(tx, maSuatChieu, maTaiKhoan, sortedSeatIds, expireAt, txNow);

  const held = await tx.gheSuatChieu.findMany({
    where: { MaGheSuatChieu: { in: sortedSeatIds }, MaSuatChieu: maSuatChieu },
    select: { MaGheSuatChieu: true, TrangThai: true, ThoiGianGiuGhe: true, GiaVe: true },
  });
  if (params.expectedTotal !== undefined) {
    const total = held.reduce((sum, seat) => sum.plus(seat.GiaVe), new Prisma.Decimal(0));
    if (held.length !== sortedSeatIds.length || !total.equals(params.expectedTotal)) {
      throw new ConflictError('Giá vé đã thay đổi. Vui lòng chọn lại ghế và kiểm tra tổng tiền.');
    }
  }
  return held;
};

/**
 * Hold seats according to the current operational policy and Seat Gap Rule.
 */
export const giuGhe = async (
  maSuatChieu: string,
  seatIds: string[],
  maTaiKhoan: string,
  expectedTotal?: number,
) => {
  const settings = await operationalSettings.get();
  const now = new Date();
  await validateShowtimeOpenForHold(maSuatChieu, now);

  const sortedSeatIds = sortUniqueIds(seatIds);
  const expireAt = new Date(now.getTime() + milliseconds.minutes(settings.ThoiGianGiuGhePhut));

  await releaseExpiredHolds(now, maSuatChieu);
  const updatedSeats = await prisma.$transaction(
    (tx) => holdSeatsWithGapCheckTx(tx, { maSuatChieu, sortedSeatIds, maTaiKhoan, expireAt, now, expectedTotal }),
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
  emitSeatStatusChanged(maSuatChieu, sortedSeatIds);

  return {
    MaSuatChieu: maSuatChieu,
    ThoiGianHetHan: expireAt,
    DanhSachGhe: updatedSeats.map((s) => ({
      MaGheSuatChieu: s.MaGheSuatChieu,
      TrangThai: s.TrangThai,
      ThoiGianGiuGhe: s.ThoiGianGiuGhe,
    })),
  };
};

/**
 * Cancel held seats manually and cancel any linked pending bookings synchronously.
 */
export const huyGiuGhe = async (
  maSuatChieu: string,
  seatIds: string[],
  maTaiKhoan: string,
) => {
  const now = new Date();
  const sortedSeatIds = sortUniqueIds(seatIds);
  const customer = await findCustomerByAccountId(maTaiKhoan);

  // Release expired holds outside the main transaction so the global lock order
  // (giao_dich -> phieu_dat_ve -> ghe_suat_chieu) is never inverted.
  await releaseExpiredHolds(now, maSuatChieu);

  const result = await prisma.$transaction(async (tx) => {
    if (customer) {
      await cancelPendingBookingsForReleasedSeatsTx(tx, customer.MaKhachHang, sortedSeatIds);
    }

    await cancelHeldSeats(tx, maSuatChieu, maTaiKhoan, sortedSeatIds);

    const updatedSeats = await tx.gheSuatChieu.findMany({
      where: { MaGheSuatChieu: { in: sortedSeatIds }, MaSuatChieu: maSuatChieu },
      select: { MaGheSuatChieu: true, TrangThai: true },
    });

    return {
      MaSuatChieu: maSuatChieu,
      DanhSachGhe: updatedSeats.map((s) => ({
        MaGheSuatChieu: s.MaGheSuatChieu,
        TrangThai: s.TrangThai,
      })),
    };
  });
  emitSeatStatusChanged(maSuatChieu, sortedSeatIds);
  return result;
};

// ==================================================
// 1. POST /api/v1/dat-ve/thanh-toan-gia-lap
// ==================================================

const loadValidatedHeldSeatsForSimulation = async (
  maSuatChieu: string,
  sortedSeatIds: string[],
  maTaiKhoan: string,
  now: Date,
) => {
  const customer = await findCustomerByAccountId(maTaiKhoan);
  if (!customer) {
    throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');
  }

  const heldSeats = await findHeldSeatsForPayment(maSuatChieu, sortedSeatIds, maTaiKhoan, now);
  if (heldSeats.length !== sortedSeatIds.length) {
    throw new BadRequestError('Một hoặc nhiều ghế đã hết hạn giữ hoặc không thuộc quyền sở hữu của bạn.');
  }

  assertWithinBookingCapacity(heldSeats.map((seat) => seat.Ghe.SucChua));

  const sc = heldSeats[0].SuatChieu;
  if (!sc.KhaDung) {
    throw new BadRequestError('Suất chiếu đã bị tạm khóa, không thể thực hiện thanh toán.');
  }
  if (combineShowtimeDateTime(sc.NgayChieu, sc.GioChieu) <= now) {
    throw new BadRequestError('Suất chiếu đã bắt đầu, không thể thực hiện thanh toán.');
  }

  return { customer, heldSeats };
};

// Quotes only veto a changed amount. Stored seat prices or an existing
// pending booking always determine the charge.
const checkCheckoutTotal = (actual: number, expected?: number) => {
  if (expected !== undefined && expected !== actual) {
    throw new ConflictError('Giá vé đã thay đổi. Vui lòng chọn lại ghế và kiểm tra tổng tiền.');
  }
};

export const thanhToanGiaLap = async (
  maSuatChieu: string,
  seatIds: string[],
  phuongThuc: 'TIEN_MAT',
  ketQua: 'THANH_CONG' | 'THAT_BAI',
  maTaiKhoan: string,
  expectedTotal?: number,
) => {
  const now = new Date();
  const sortedSeatIds = sortUniqueIds(seatIds);
  const { customer, heldSeats } = await loadValidatedHeldSeatsForSimulation(
    maSuatChieu,
    sortedSeatIds,
    maTaiKhoan,
    now,
  );
  const { seatPrices, totalAmountDecimal, totalAmount } = computeSeatPricesFromGheSuatChieu(heldSeats);

  if (ketQua === 'THAT_BAI') {
    await prisma.$transaction((tx) => releaseHeldSeats(tx, maSuatChieu, sortedSeatIds, maTaiKhoan));
    emitSeatStatusChanged(maSuatChieu, sortedSeatIds);
    return {
      success: false,
      message: 'Thanh toán giả lập thất bại. Ghế giữ đã được giải phóng.',
    };
  }

  checkCheckoutTotal(totalAmount, expectedTotal);
  const maThamChieuDoiTac = `REF_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;
  const result = await createPaidBookingTransaction(
    customer.MaKhachHang,
    maSuatChieu,
    sortedSeatIds,
    phuongThuc,
    maThamChieuDoiTac,
    totalAmountDecimal,
    seatPrices.map((sp) => ({ maGheSuatChieu: sp.maGheSuatChieu, price: sp.priceDecimal })),
    maTaiKhoan,
  );
  emitSeatStatusChanged(maSuatChieu, sortedSeatIds);

  return {
    success: true,
    message: 'Thanh toán thành công',
    data: {
      MaPhieuDat: result.phieuDatVe.MaPhieuDat,
      TongTien: totalAmount,
      TrangThai: result.phieuDatVe.TrangThai,
      NgayTao: result.phieuDatVe.NgayTao,
      QRPayload: `QR_${result.phieuDatVe.MaPhieuDat}`,
      DanhSachGhe: seatPrices.map((sp) => ({
        MaGheSuatChieu: sp.maGheSuatChieu,
        TenGhe: sp.tenGhe,
        GiaVe: sp.price,
      })),
    },
  };
};

// ==================================================
// 2. POST /api/v1/dat-ve/thanh-toan
// ==================================================

const tryReuseExistingPendingBookingTx = async (
  tx: Prisma.TransactionClient,
  params: {
    maKhachHang: string;
    maSuatChieu: string;
    sortedSeatIds: string[];
    phuongThuc: 'VNPAY' | 'PAYOS';
    now: Date;
    idempotencyKey?: string;
  },
) => {
  const { maKhachHang, maSuatChieu, sortedSeatIds, phuongThuc, now, idempotencyKey } = params;
  if (idempotencyKey) {
    const existingByKey = await findBookingByIdempotencyKeyTx(tx, idempotencyKey);
    if (existingByKey) {
      assertReusableIdempotentBooking(existingByKey, {
        maKhachHang,
        maSuatChieu,
        sortedSeatIds,
        phuongThuc,
        now,
      });
      return formatPendingBookingResponse(existingByKey);
    }
  }

  const activeBookings = await findActivePendingBookingsForCustomerTx(tx, maKhachHang, now);
  const matched = findMatchingOrConflictingPendingBooking(activeBookings, {
    maSuatChieu,
    sortedSeatIds,
    phuongThuc,
    now,
  });
  return matched ? formatPendingBookingResponse(matched) : null;
};

const validateSeatsAndPriceForPendingTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
  sortedSeatIds: string[],
  maTaiKhoan: string,
  now: Date,
) => {
  const rowSeats = await findAffectedRowSnapshotsTx(tx, maSuatChieu, sortedSeatIds, 'selectedOnly');

  // Re-validate showtime status & start time AFTER locking seats (ReadCommitted)
  const txNow = new Date();
  await validateShowtimeOpenForBookingTx(tx, maSuatChieu, txNow, 'payment');

  const heldSeats = await findHeldSeatsForPayment(maSuatChieu, sortedSeatIds, maTaiKhoan, txNow, tx);
  if (heldSeats.length !== sortedSeatIds.length) {
    throw new BadRequestError('Một hoặc nhiều ghế đã hết hạn giữ hoặc không thuộc quyền sở hữu của bạn.');
  }

  assertWithinBookingCapacity(heldSeats.map((seat) => seat.Ghe.SucChua));

  const sc = heldSeats[0].SuatChieu;
  if (!sc.KhaDung) {
    throw new BadRequestError('Suất chiếu đã bị tạm khóa, không thể thực hiện thanh toán.');
  }
  if (combineShowtimeDateTime(sc.NgayChieu, sc.GioChieu) <= txNow) {
    throw new BadRequestError('Suất chiếu đã bắt đầu, không thể thực hiện thanh toán.');
  }

  validateNoSingleSeatGap(rowSeats, {
    selectedSeatIds: sortedSeatIds,
    maTaiKhoan,
    now: now > txNow ? now : txNow,
    treatOtherOwnHoldsAsAvailable: true,
  });

  return computeSeatPricesFromGheSuatChieu(heldSeats);
};

const createNewPendingBookingTx = async (
  tx: Prisma.TransactionClient,
  params: {
    maKhachHang: string;
    maSuatChieu: string;
    sortedSeatIds: string[];
    phuongThuc: 'VNPAY' | 'PAYOS';
    maTaiKhoan: string;
    paymentExpiresAt: Date;
    now: Date;
    idempotencyKey?: string;
  },
) => {
  const { seatPrices, totalAmountDecimal, totalAmount } = await validateSeatsAndPriceForPendingTx(
    tx,
    params.maSuatChieu,
    params.sortedSeatIds,
    params.maTaiKhoan,
    params.now,
  );

  const { phieuDatVe, giaoDich } = await createPendingBookingRecordsTx(tx, {
    maKhachHang: params.maKhachHang,
    maSuatChieu: params.maSuatChieu,
    seatIds: params.sortedSeatIds,
    phuongThuc: params.phuongThuc,
    tongTien: totalAmountDecimal,
    seatPrices: seatPrices.map((sp) => ({
      maGheSuatChieu: sp.maGheSuatChieu,
      price: sp.priceDecimal,
    })),
    maTaiKhoan: params.maTaiKhoan,
    paymentExpiresAt: params.paymentExpiresAt,
    now: params.now,
    idempotencyKey: params.idempotencyKey,
  });

  return buildPendingCheckoutPayload({
    maPhieuDat: phieuDatVe.MaPhieuDat,
    maGiaoDich: giaoDich.MaGiaoDich,
    tongTien: totalAmount,
    trangThai: phieuDatVe.TrangThai,
    hetHanLuc: phieuDatVe.HetHanLuc,
    ngayTao: phieuDatVe.NgayTao,
    seats: seatPrices,
  });
};

const recoverConcurrentIdempotencyBooking = async (params: {
  idempotencyKey: string;
  maKhachHang: string;
  maSuatChieu: string;
  sortedSeatIds: string[];
  phuongThuc: 'VNPAY' | 'PAYOS';
  now: Date;
}) => {
  return prisma.$transaction(async (tx) => {
    const winner = await findBookingByIdempotencyKeyTx(tx, params.idempotencyKey);
    if (!winner) return null;
    assertReusableIdempotentBooking(winner, {
      maKhachHang: params.maKhachHang,
      maSuatChieu: params.maSuatChieu,
      sortedSeatIds: params.sortedSeatIds,
      phuongThuc: params.phuongThuc,
      now: params.now,
    });
    return formatPendingBookingResponse(winner);
  });
};

const runCheckoutTransaction = async (params: {
  maKhachHang: string;
  maSuatChieu: string;
  sortedSeatIds: string[];
  phuongThuc: 'VNPAY' | 'PAYOS';
  maTaiKhoan: string;
  paymentExpiresAt: Date;
  now: Date;
  normalizedKey?: string;
  expectedTotal?: number;
}) =>
  prisma.$transaction(
    async (tx) => {
      await lockCustomerForCheckoutTx(tx, params.maKhachHang);

      const reused = await tryReuseExistingPendingBookingTx(tx, {
        maKhachHang: params.maKhachHang,
        maSuatChieu: params.maSuatChieu,
        sortedSeatIds: params.sortedSeatIds,
        phuongThuc: params.phuongThuc,
        now: params.now,
        idempotencyKey: params.normalizedKey,
      });
      if (reused) {
        await validateShowtimeOpenForBookingTx(tx, params.maSuatChieu, new Date(), 'payment');
        checkCheckoutTotal(reused.data.TongTien, params.expectedTotal);
        return { response: reused, createdNew: false };
      }

      const created = await createNewPendingBookingTx(tx, {
        maKhachHang: params.maKhachHang,
        maSuatChieu: params.maSuatChieu,
        sortedSeatIds: params.sortedSeatIds,
        phuongThuc: params.phuongThuc,
        maTaiKhoan: params.maTaiKhoan,
        paymentExpiresAt: params.paymentExpiresAt,
        now: params.now,
        idempotencyKey: params.normalizedKey,
      });
      checkCheckoutTotal(created.data.TongTien, params.expectedTotal);
      return { response: created, createdNew: true };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );

export const thanhToan = async (
  maSuatChieu: string,
  seatIds: string[],
  phuongThuc: 'VNPAY' | 'PAYOS',
  maTaiKhoan: string,
  idempotencyKey?: string,
  expectedTotal?: number,
) => {
  const now = new Date();
  const sortedSeatIds = sortUniqueIds(seatIds);
  const normalizedKey = normalizeIdempotencyKey(idempotencyKey);

  const customer = await findCustomerByAccountId(maTaiKhoan);
  if (!customer) {
    throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');
  }

  const settings = await operationalSettings.get();
  const paymentExpiresAt = new Date(
    now.getTime() + milliseconds.minutes(settings.ThoiGianGiuGhePhut),
  );

  // Release expired holds before starting the checkout transaction so we never
  // acquire ghe_suat_chieu locks before khach_hang -> giao_dich -> phieu_dat_ve.
  await releaseExpiredHolds(now, maSuatChieu);

  try {
    const { response, createdNew } = await runCheckoutTransaction({
      maKhachHang: customer.MaKhachHang,
      maSuatChieu,
      sortedSeatIds,
      phuongThuc,
      maTaiKhoan,
      paymentExpiresAt,
      now,
      normalizedKey,
      expectedTotal,
    });
    if (createdNew) {
      emitSeatStatusChanged(maSuatChieu, sortedSeatIds);
    }
    return response;
  } catch (error) {
    if (
      normalizedKey
      && error instanceof Prisma.PrismaClientKnownRequestError
      && error.code === 'P2002'
    ) {
      const recovered = await recoverConcurrentIdempotencyBooking({
        idempotencyKey: normalizedKey,
        maKhachHang: customer.MaKhachHang,
        maSuatChieu,
        sortedSeatIds,
        phuongThuc,
        now,
      });
      if (recovered) {
        checkCheckoutTotal(recovered.data.TongTien, expectedTotal);
        return recovered;
      }
    }
    throw error;
  }
};

// ==================================================
// 3. POST /api/v1/dat-ve/:maPhieuDat/huy
// ==================================================

const cancelPaidBookingWithRefundRequest = async (
  maPhieuDat: string,
  maKhachHang: string,
  lyDoHoan: string | undefined,
  bankInfo?: { TenNganHang: string; SoTaiKhoan: string; TenChuTaiKhoan: string },
) => {
  if (!bankInfo || !bankInfo.TenNganHang || !bankInfo.SoTaiKhoan || !bankInfo.TenChuTaiKhoan) {
    throw new BadRequestError('Thông tin tài khoản ngân hàng để hoàn tiền không được để trống.');
  }

  const lyDo = lyDoHoan || 'Khách hàng hủy vé';
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const { tongTien } = await bookingDomainService.markBookingPendingRefund(tx, {
      maPhieuDat,
      maKhachHang,
      now,
    });

    const pendingRefund = await findPendingRefundRequest(maPhieuDat, tx);
    if (pendingRefund) {
      throw new BadRequestError('Yêu cầu hoàn tiền cho phiếu đặt vé này đang được xử lý.');
    }

    const successfulTx = await findSuccessfulTransactionByBooking(maPhieuDat, tx);
    if (!successfulTx) {
      throw new BadRequestError('Không tìm thấy giao dịch thanh toán thành công cho phiếu đặt vé này.');
    }

    await createRefundRequest(tx, successfulTx.MaGiaoDich, tongTien, lyDo, bankInfo);
  });

  return {
    success: true,
    message: 'Hủy vé thành công, yêu cầu hoàn tiền đang chờ duyệt',
  };
};

const loadCancellableCustomerBooking = async (maPhieuDat: string, maTaiKhoan: string) => {
  const customer = await findCustomerByAccountId(maTaiKhoan);
  if (!customer) {
    throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');
  }

  const booking = await findBookingForCustomer(maPhieuDat, customer.MaKhachHang);
  if (!booking) {
    throw new NotFoundError(`Không tìm thấy phiếu đặt vé với mã: ${maPhieuDat}`);
  }
  if (booking.TrangThai === 'DA_HUY') {
    throw new BadRequestError('Phiếu đặt vé này đã được hủy trước đó.');
  }
  if (booking.TrangThai === 'CHO_HOAN_TIEN') {
    throw new BadRequestError('Phiếu đặt vé này đang chờ duyệt hoàn tiền.');
  }
  if (booking.DaCheckIn) {
    throw new BadRequestError('Vé đã check-in nên không thể hủy.');
  }

  const showtime = booking.ChiTietDatVes[0]?.GheSuatChieu?.SuatChieu;
  if (!showtime) {
    throw new BadRequestError('Phiếu đặt vé không chứa thông tin suất chiếu hợp lệ.');
  }
  if (combineShowtimeDateTime(showtime.NgayChieu, showtime.GioChieu) <= new Date()) {
    throw new BadRequestError('Suất chiếu của vé này đã bắt đầu hoặc đã diễn ra, không thể hủy.');
  }

  return { booking, maKhachHang: customer.MaKhachHang };
};

export const huyPhieuDatVe = async (
  maPhieuDat: string,
  lyDoHoan: string | undefined,
  maTaiKhoan: string,
  bankInfo?: { TenNganHang: string; SoTaiKhoan: string; TenChuTaiKhoan: string },
) => {
  const { booking, maKhachHang } = await loadCancellableCustomerBooking(maPhieuDat, maTaiKhoan);
  const seatIds = booking.ChiTietDatVes.map((ct) => ct.MaGheSuatChieu);
  const maSuatChieu = booking.ChiTietDatVes[0]?.GheSuatChieu?.MaSuatChieu;

  if (booking.TrangThai === 'CHO_THANH_TOAN') {
    await cancelBooking(maPhieuDat, seatIds, maTaiKhoan);
    if (maSuatChieu) {
      emitSeatStatusChanged(maSuatChieu, seatIds);
    }
    return { success: true, message: 'Hủy vé thành công' };
  }

  if (booking.TrangThai === 'DA_THANH_TOAN') {
    return cancelPaidBookingWithRefundRequest(maPhieuDat, maKhachHang, lyDoHoan, bankInfo);
  }

  throw new BadRequestError('Trạng thái phiếu đặt vé không hợp lệ để thực hiện hủy.');
};
