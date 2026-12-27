import type { ThuBienNhan, ThuMoiLich } from '@prisma/client';
import { calendarUid } from '../calendar/calendarEvent';
import { identityQueries } from '../../identity';
import {
  findBookingHistoryByCustomer,
  countBookingHistoryByCustomer,
  findBookingDetailByCustomer,
} from './lichsu.repository';
import { BadRequestError, NotFoundError } from '../../../utils/errors';
import { BookingHistoryQueryInput } from './lichsu.validator';
import { REFUND_CUTOFF_MINUTES } from '../../../shared/booking.constants';
import { milliseconds } from '../../../shared/time';
import { combineShowtimeDateTime } from '../../../utils/showtimeDateTime';
import { formatSeatLabel } from '../../../utils/seatPricing';

const { findCustomerByAccountId } = identityQueries;

// Only the calendar identity and delivery status belong in the customer's ticket.
function ticketInvitation(row: Pick<ThuMoiLich, 'MaLoiMoi' | 'NguoiGui' | 'DaMoiLuc' | 'ThuLaiLuc' | 'HuyLuc'> | null) {
  if (!row || row.HuyLuc) return null;
  return {
    UID: calendarUid(row.MaLoiMoi, row.NguoiGui),
    TrangThai: row.DaMoiLuc ? 'DA_GUI' : row.ThuLaiLuc ? 'CHO_GUI' : 'KHONG_GUI',
  };
}

function receiptMailStatus(row: Pick<ThuBienNhan, 'DaGuiLuc' | 'ThuLaiLuc'> | null) {
  if (!row) return null;
  return row.DaGuiLuc ? 'DA_GUI' : row.ThuLaiLuc ? 'CHO_GUI' : 'KHONG_GUI';
}

const refundDeadline = (show?: { NgayChieu: Date; GioChieu: Date }) => show
  ? new Date(combineShowtimeDateTime(show.NgayChieu, show.GioChieu).getTime() - milliseconds.minutes(REFUND_CUTOFF_MINUTES))
  : null;

// Only the development simulator issues cash references with this shape.
// This label is for presentation and never determines payment or admission.
const simulated = (transactions: { PhuongThuc: string; MaGiaoDichNgoai: string | null }[]) =>
  transactions.some(tx => tx.PhuongThuc === 'TIEN_MAT' && /^REF_\d{13}_\d{4}$/.test(tx.MaGiaoDichNgoai ?? ''));

/**
 * Retrieve transaction/booking history list for the customer
 */
export const getLichSuGiaoDich = async (
  maTaiKhoan: string,
  query: BookingHistoryQueryInput,
) => {
  const customer = await findCustomerByAccountId(maTaiKhoan);
  if (!customer) {
    throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');
  }

  const { page, limit, trangThai, tuNgay, denNgay } = query;
  const skip = (page - 1) * limit;

  const [items, total] = await Promise.all([
    findBookingHistoryByCustomer(customer.MaKhachHang, { trangThai, tuNgay, denNgay }, skip, limit),
    countBookingHistoryByCustomer(customer.MaKhachHang, { trangThai, tuNgay, denNgay }),
  ]);

  const formattedItems = items.map((p) => {
    const firstDetail = p.ChiTietDatVes[0];
    const suatChieu = firstDetail?.GheSuatChieu?.SuatChieu;
    const phimInfo = suatChieu
      ? {
          MaPhim: suatChieu.Phim.MaPhim,
          TenPhim: suatChieu.Phim.TenPhim,
          ThoiLuong: suatChieu.Phim.ThoiLuong,
          HinhAnh: suatChieu.Phim.HinhAnh,
          MaSuatChieu: suatChieu.MaSuatChieu,
          KhaDung: suatChieu.KhaDung,
          NgayChieu: suatChieu.NgayChieu,
          GioChieu: suatChieu.GioChieu,
          TenPhong: suatChieu.PhongChieu.TenPhong,
        }
      : null;

    return {
      MaPhieuDat: p.MaPhieuDat,
      TongTien: Number(p.TongTien),
      TrangThai: p.TrangThai,
      HetHanLuc: p.HetHanLuc ?? null,
      NgayTao: p.NgayTao,
      DaCheckIn: p.DaCheckIn,
      GiaLap: simulated(p.GiaoDichs),
      LoiMoiLich: ticketInvitation(p.ThuMoiLich),
      TrangThaiGuiBienNhan: receiptMailStatus(p.ThuBienNhan),
      HanHuyVe: refundDeadline(suatChieu),
      SoLuongVe: p.ChiTietDatVes.length,
      SoLuongKhach: p.ChiTietDatVes.reduce((sum, ct) => sum + ct.GheSuatChieu.Ghe.SucChua, 0),
      DanhSachGhe: p.ChiTietDatVes.map(({ GheSuatChieu: { Ghe: seat } }) =>
        formatSeatLabel(seat.ViTriDay, seat.ViTriCot, seat.DoRongCot),
      ),
      Phim: phimInfo,
      GiaoDichs: p.GiaoDichs.map((gd) => ({
        MaGiaoDich: gd.MaGiaoDich,
        PhuongThuc: gd.PhuongThuc,
        SoTien: Number(gd.SoTien),
        TrangThai: gd.TrangThai,
        MaGiaoDichNgoai: gd.MaGiaoDichNgoai,
        NgayGiaoDich: gd.NgayGiaoDich,
      })),
    };
  });

  return {
    items: formattedItems,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

/**
 * Get detailed ticket information for electronic ticket display
 */
export const getChiTietLichSu = async (maPhieuDat: string, maTaiKhoan: string) => {
  const customer = await findCustomerByAccountId(maTaiKhoan);
  if (!customer) {
    throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');
  }

  const booking = await findBookingDetailByCustomer(maPhieuDat, customer.MaKhachHang);
  if (!booking) {
    throw new NotFoundError(`Không tìm thấy chi tiết phiếu đặt vé với mã: ${maPhieuDat}`);
  }

  return {
    MaPhieuDat: booking.MaPhieuDat,
    QRPayload:
      booking.TrangThai === 'DA_THANH_TOAN'
        ? `QR_${booking.MaPhieuDat}`
        : null,
    DaCheckIn: booking.DaCheckIn,
    GiaLap: simulated(booking.GiaoDichs),
    LoiMoiLich: ticketInvitation(booking.ThuMoiLich),
    TrangThaiGuiBienNhan: receiptMailStatus(booking.ThuBienNhan),
    HanHuyVe: refundDeadline(booking.ChiTietDatVes[0]?.GheSuatChieu?.SuatChieu),
    ThoiGianCheckIn: booking.ThoiGianCheckIn,
    TongTien: Number(booking.TongTien),
    TrangThai: booking.TrangThai,
    HetHanLuc: booking.HetHanLuc ?? null,
    NgayTao: booking.NgayTao,
    ChiTietDatVes: booking.ChiTietDatVes.map((ct) => {
      const gsc = ct.GheSuatChieu;
      return {
        MaChiTietDat: ct.MaChiTietDat,
        GiaVe: Number(ct.GiaVe),
        Ghe: {
          MaGheSuatChieu: gsc.MaGheSuatChieu,
          ViTriDay: gsc.Ghe.ViTriDay,
          ViTriCot: gsc.Ghe.ViTriCot,
          TenGhe: formatSeatLabel(gsc.Ghe.ViTriDay, gsc.Ghe.ViTriCot, gsc.Ghe.DoRongCot),
          DoRongCot: gsc.Ghe.DoRongCot,
          SucChua: gsc.Ghe.SucChua,
          TenLoaiGhe: gsc.Ghe.LoaiGhe.TenLoaiGhe,
        },
        SuatChieu: {
          MaSuatChieu: gsc.SuatChieu.MaSuatChieu,
          KhaDung: gsc.SuatChieu.KhaDung,
          NgayChieu: gsc.SuatChieu.NgayChieu,
          GioChieu: gsc.SuatChieu.GioChieu,
          Phim: {
            MaPhim: gsc.SuatChieu.Phim.MaPhim,
            TenPhim: gsc.SuatChieu.Phim.TenPhim,
            ThoiLuong: gsc.SuatChieu.Phim.ThoiLuong,
            HinhAnh: gsc.SuatChieu.Phim.HinhAnh,
            GioiHanTuoi: gsc.SuatChieu.Phim.GioiHanTuoi,
          },
          PhongChieu: {
            MaPhong: gsc.SuatChieu.PhongChieu.MaPhong,
            TenPhong: gsc.SuatChieu.PhongChieu.TenPhong,
            TenLoaiPhong: gsc.SuatChieu.PhongChieu.LoaiPhong.TenLoaiPhong,
          },
          LoaiNgay: {
            TenLoaiNgay: gsc.SuatChieu.LoaiNgay.TenLoaiNgay,
          },
        },
      };
    }),
    GiaoDichs: booking.GiaoDichs.map((gd) => ({
      MaGiaoDich: gd.MaGiaoDich,
      PhuongThuc: gd.PhuongThuc,
      SoTien: Number(gd.SoTien),
      TrangThai: gd.TrangThai,
      MaGiaoDichNgoai: gd.MaGiaoDichNgoai,
      NgayGiaoDich: gd.NgayGiaoDich,
      LichSuHoanTiens: gd.LichSuHoanTiens.map((lh) => ({
        MaHoanTien: lh.MaHoanTien,
        SoTienHoan: Number(lh.SoTienHoan),
        LyDo: lh.LyDo,
        TrangThai: lh.TrangThai,
        NgayHoanTien: lh.NgayHoanTien,
        NgayTao: lh.NgayTao,
      })),
    })),
  };
};
