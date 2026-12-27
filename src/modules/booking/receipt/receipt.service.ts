import { Prisma, type PhuongThucThanhToan } from '@prisma/client';
import prisma from '../../../config/prisma';
import { milliseconds } from '../../../shared/time';
import { formatSeatLabel } from '../../../utils/seatPricing';
import { combineShowtimeDateTime } from '../../../utils/showtimeDateTime';

export type ReceiptScope =
  | { kind: 'customer'; accountId: string }
  | { kind: 'counter' }
  | { kind: 'delivery'; email: string; paymentId: string };

export interface Receipt {
  paymentId: string;
  paidAt: Date;
  channel: 'TRUC_TUYEN' | 'TAI_QUAY';
  method: string;
  title: string;
  start: Date;
  room: string;
  seats: { label: string; guests: number; amount: number }[];
  amount: number;
  admission: 'valid' | 'used' | 'ended' | 'unavailable';
  qr: string | null;
}

const methodNames: Record<PhuongThucThanhToan, string> = {
  TIEN_MAT: 'Tiền mặt', PAYOS: 'PayOS', VNPAY: 'VNPay', MOMO: 'MoMo', CHUYEN_KHOAN: 'Chuyển khoản',
};

const scopeFilter = (scope: ReceiptScope): Prisma.PhieuDatVeWhereInput => {
  if (scope.kind === 'counter') return { KenhDat: 'TAI_QUAY' };
  return {
    KenhDat: 'TRUC_TUYEN',
    KhachHang: {
      KhaDung: true,
      TaiKhoan: {
        KhaDung: true,
        ...(scope.kind === 'customer' ? { MaTaiKhoan: scope.accountId } : { Email: scope.email }),
      },
    },
  };
};

// All prices come from the order and the captured payment, never today's seat prices.
export async function loadReceipt(
  bookingId: string, scope: ReceiptScope, now = new Date(),
): Promise<Receipt | 'defer' | null> {
  const booking = await prisma.phieuDatVe.findFirst({
    where: { MaPhieuDat: bookingId, KhaDung: true, ...scopeFilter(scope) },
    select: {
      MaPhieuDat: true, TrangThai: true, KenhDat: true, TongTien: true, DaCheckIn: true,
      KhachHang: { select: { TaiKhoan: { select: { Email: true } } } },
      GiaoDichs: {
        where: {
          KhaDung: true, TrangThai: 'THANH_CONG',
          ...(scope.kind === 'delivery' && { MaGiaoDich: scope.paymentId }),
          LichSuHoanTiens: { none: { KhaDung: true, TrangThai: { in: ['CHO_XU_LY', 'DA_HOAN'] } } },
        },
        orderBy: [{ NgayGiaoDich: 'asc' }, { MaGiaoDich: 'asc' }],
        take: 1,
        select: {
          MaGiaoDich: true, NgayGiaoDich: true, PhuongThuc: true, SoTien: true, MaGiaoDichNgoai: true,
        },
      },
      ChiTietDatVes: {
        where: { KhaDung: true },
        select: {
          GiaVe: true,
          GheSuatChieu: { select: {
            Ghe: { select: { ViTriDay: true, ViTriCot: true, DoRongCot: true, SucChua: true } },
            SuatChieu: { select: {
              MaSuatChieu: true, KhaDung: true, NgayChieu: true, GioChieu: true,
              PhongChieu: { select: { TenPhong: true } },
              Phim: { select: { TenPhim: true, ThoiLuong: true } },
            } },
          } },
        },
      },
    },
  });

  if (!booking) return null;
  if (scope.kind === 'delivery' && booking.KhachHang?.TaiKhoan.Email !== scope.email) return null;
  const details = booking.ChiTietDatVes;
  const show = details[0]?.GheSuatChieu.SuatChieu;
  if (!show || details.some(d => d.GheSuatChieu.SuatChieu.MaSuatChieu !== show.MaSuatChieu)) return null;

  const start = combineShowtimeDateTime(show.NgayChieu, show.GioChieu);
  const ended = start.getTime() + milliseconds.minutes(show.Phim.ThoiLuong) <= now.getTime();
  if (booking.TrangThai === 'CHO_HOAN_TIEN' && !ended) return 'defer';
  const payment = booking.GiaoDichs[0];
  if (booking.TrangThai !== 'DA_THANH_TOAN' || !payment ||
      /^REF_\d{13}_\d{4}$/.test(payment.MaGiaoDichNgoai ?? '') ||
      (booking.KenhDat === 'TRUC_TUYEN' && payment.PhuongThuc === 'TIEN_MAT')) return null;

  const total = details.reduce((sum, d) => sum.plus(d.GiaVe), new Prisma.Decimal(0));
  if (!total.equals(booking.TongTien) || !total.equals(payment.SoTien)) return null;
  const seats = details.map(({ GiaVe, GheSuatChieu: { Ghe } }) => ({
    label: formatSeatLabel(Ghe.ViTriDay, Ghe.ViTriCot, Ghe.DoRongCot),
    guests: Ghe.SucChua,
    amount: GiaVe.toNumber(),
  })).sort((a, b) => a.label.localeCompare(b.label, 'vi', { numeric: true }));

  const admission = booking.DaCheckIn ? 'used' : ended ? 'ended' : !show.KhaDung ? 'unavailable' : 'valid';
  return {
    paymentId: payment.MaGiaoDich,
    paidAt: payment.NgayGiaoDich,
    channel: booking.KenhDat,
    method: methodNames[payment.PhuongThuc],
    title: show.Phim.TenPhim,
    start,
    room: show.PhongChieu.TenPhong,
    seats,
    amount: total.toNumber(),
    admission,
    qr: admission === 'valid' ? `QR_${booking.MaPhieuDat}` : null,
  };
}

const vnd = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });
export const money = (amount: number) => `${vnd.format(amount)} ₫`;
export const receiptCode = (receipt: Receipt) => receipt.paymentId.slice(0, 8).toUpperCase();
export const receiptFilename = (receipt: Receipt) => `NexCinema-Bien-nhan-${receiptCode(receipt)}.pdf`;
