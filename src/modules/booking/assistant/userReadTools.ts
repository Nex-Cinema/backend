import prisma from '../../../config/prisma';
import { getLichSuGiaoDich } from '../history/lichsu.service';
import { clockAtCinema, normalize } from './contract';
import { sanitizeUntrustedText, type BookingCard } from './chatbotTools';

/**
 * Strictly READ-ONLY, user-scoped personal data tools for Nex AI.
 *
 * Security invariants enforced here (and verified by tests/architecture/assistant-readonly.test.ts):
 * - Zero Prisma write/mutation operations and zero imports of mutation services.
 * - `verifiedMaTaiKhoan` comes exclusively from a verified CUSTOMER JWT.
 * - Zero PII, booking IDs, QR payloads, emails, phones, names, or bank details
 *   are ever included in `llmData` returned to OpenAI Text Chat or WebRTC Voice.
 */

export type BookingFilter =
  | 'latest_paid'
  | 'upcoming'
  | 'pending'
  | 'completed'
  | 'cancelled'
  | 'refunds'
  | 'all';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const bookingStatusLabel: Record<string, string> = {
  CHO_THANH_TOAN: 'Chờ thanh toán',
  DA_THANH_TOAN: 'Đã thanh toán',
  CHO_HOAN_TIEN: 'Đang chờ hoàn tiền',
  DA_HUY: 'Đã hủy',
  HET_HAN: 'Hết hạn',
};

const refundStatusMap: Record<string, string> = {
  CHO_XU_LY: 'Chờ duyệt hoàn tiền',
  DA_HOAN: 'Đã hoàn tiền',
  TU_CHOI: 'Từ chối hoàn tiền',
};

const paymentMethodLabel: Record<string, string> = {
  PAYOS: 'PayOS',
  VNPAY: 'VNPay',
  TIEN_MAT: 'Tiền mặt',
  CHUYEN_KHOAN: 'Chuyển khoản',
  MOMO: 'MoMo',
};

const formatVietnamDateTime = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const formatted = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour12: false,
  }).format(date);
  return formatted;
};

const findVerifiedCustomer = async (verifiedMaTaiKhoan: string) => {
  if (!verifiedMaTaiKhoan || !UUID_RE.test(verifiedMaTaiKhoan)) return null;
  return prisma.khachHang.findFirst({
    where: {
      MaTaiKhoan: verifiedMaTaiKhoan,
      KhaDung: true,
      TaiKhoan: { KhaDung: true, VaiTro: 'CUSTOMER' },
    },
    select: { MaKhachHang: true, NgayTao: true },
  });
};

export const getMyBookingsReadOnly = async (
  verifiedMaTaiKhoan: string,
  filter: BookingFilter = 'all',
  movieTitle?: string,
  now = new Date(),
) => {
  const customer = await findVerifiedCustomer(verifiedMaTaiKhoan);
  if (!customer) {
    return {
      llmData: {
        filter,
        movieTitleFilter: null,
        totalMatching: 0,
        totalPaidCount: 0,
        count: 0,
        bookings: [],
      },
      cards: [] as BookingCard[],
    };
  }

  const [{ items }, refunds] = await Promise.all([
    getLichSuGiaoDich(verifiedMaTaiKhoan, { page: 1, limit: 25 }),
    prisma.lichSuHoanTien.findMany({
      where: {
        KhaDung: true,
        GiaoDich: {
          PhieuDatVe: {
            KhachHang: { MaTaiKhoan: verifiedMaTaiKhoan },
          },
        },
      },
      select: {
        TrangThai: true,
        SoTienHoan: true,
        LyDoTuChoi: true,
        NgayTao: true,
        GiaoDich: {
          select: {
            PhieuDatVe: { select: { MaPhieuDat: true } },
          },
        },
      },
      orderBy: { NgayTao: 'desc' },
      take: 10,
    }),
  ]);

  const refundByBooking = new Map<string, (typeof refunds)[number]>();
  for (const r of refunds) {
    const id = r.GiaoDich.PhieuDatVe.MaPhieuDat;
    if (!refundByBooking.has(id)) refundByBooking.set(id, r);
  }

  const { today, time } = clockAtCinema(now);
  const titleNeedle = movieTitle?.trim() ? normalize(movieTitle.trim()) : '';

  const enriched = items.map((item) => {
    const date = item.Phim?.NgayChieu ? new Date(item.Phim.NgayChieu).toISOString().slice(0, 10) : null;
    const showTime = item.Phim?.GioChieu ? new Date(item.Phim.GioChieu).toISOString().slice(11, 16) : null;
    const refund = refundByBooking.get(item.MaPhieuDat);

    const tx = item.GiaoDichs.find((g) => g.TrangThai === 'THANH_CONG') || item.GiaoDichs[0];
    const paidAtDate = tx?.NgayGiaoDich ? new Date(tx.NgayGiaoDich) : item.NgayTao ? new Date(item.NgayTao) : null;
    const paidAtMs = paidAtDate && !Number.isNaN(paidAtDate.getTime()) ? paidAtDate.getTime() : 0;
    const paymentMethod = tx ? (paymentMethodLabel[tx.PhuongThuc] || tx.PhuongThuc) : null;
    const paidAt = tx?.TrangThai === 'THANH_CONG' ? formatVietnamDateTime(paidAtDate) : null;

    const isFutureShow = Boolean(date && showTime && (date > today || (date === today && showTime >= time)));
    const isUpcoming = item.TrangThai === 'DA_THANH_TOAN' && !item.DaCheckIn && isFutureShow;
    const isCompleted = item.TrangThai === 'DA_THANH_TOAN' && (item.DaCheckIn || !isFutureShow);
    const isCancelled = item.TrangThai === 'DA_HUY' || item.TrangThai === 'HET_HAN';
    const cancelDeadlineDate = item.HanHuyVe ? new Date(item.HanHuyVe) : null;
    const canCancel = item.TrangThai === 'DA_THANH_TOAN'
      && !item.DaCheckIn
      && Boolean(cancelDeadlineDate && cancelDeadlineDate.getTime() > now.getTime());
    const cancelMinutesRemaining = canCancel && cancelDeadlineDate
      ? Math.max(0, Math.floor((cancelDeadlineDate.getTime() - now.getTime()) / 60_000))
      : null;
    const cancelDeadline = cancelDeadlineDate ? formatVietnamDateTime(cancelDeadlineDate) : null;
    const refundText = refund ? (refundStatusMap[refund.TrangThai] || refund.TrangThai) : null;

    const tab: BookingCard['tab'] = item.TrangThai === 'CHO_HOAN_TIEN' || refund
      ? 'refunds'
      : isUpcoming ? 'upcoming' : 'history';

    return {
      item,
      date,
      showTime,
      paymentMethod,
      paidAt,
      paidAtMs,
      isUpcoming,
      isCompleted,
      isCancelled,
      canCancel,
      cancelDeadline,
      cancelMinutesRemaining,
      refund,
      refundText,
      tab,
    };
  });

  const totalPaidCount = enriched.filter(({ item }) => item.TrangThai === 'DA_THANH_TOAN').length;

  let matching = enriched.filter(({ item }) => {
    if (!titleNeedle) return true;
    return normalize(item.Phim?.TenPhim || '').includes(titleNeedle);
  });

  if (filter === 'latest_paid') {
    matching = matching
      .filter(({ item }) => item.TrangThai === 'DA_THANH_TOAN')
      .sort((a, b) => b.paidAtMs - a.paidAtMs);
  } else if (filter === 'upcoming') {
    matching = matching.filter(({ isUpcoming }) => isUpcoming);
  } else if (filter === 'pending') {
    matching = matching.filter(({ item }) => item.TrangThai === 'CHO_THANH_TOAN');
  } else if (filter === 'completed') {
    matching = matching.filter(({ isCompleted }) => isCompleted);
  } else if (filter === 'cancelled') {
    matching = matching.filter(({ isCancelled }) => isCancelled);
  } else if (filter === 'refunds') {
    matching = matching.filter(({ item, refund }) => item.TrangThai === 'CHO_HOAN_TIEN' || Boolean(refund));
  }

  const limit = filter === 'latest_paid' ? 1 : 6;
  const selected = matching.slice(0, limit);

  return {
    // Strictly ZERO PII, zero booking/account IDs, zero QR payloads, zero bank fields.
    llmData: {
      filter,
      movieTitleFilter: titleNeedle ? sanitizeUntrustedText(movieTitle, 120) : null,
      totalMatching: matching.length,
      totalPaidCount,
      count: selected.length,
      bookings: selected.map(({
        item, date, showTime, paymentMethod, paidAt, canCancel,
        cancelDeadline, cancelMinutesRemaining, refund, refundText,
      }) => ({
        title: sanitizeUntrustedText(item.Phim?.TenPhim, 120) || 'Vé xem phim',
        date,
        time: showTime,
        room: sanitizeUntrustedText(item.Phim?.TenPhong, 60) || null,
        seats: item.DanhSachGhe,
        seatCount: item.SoLuongVe,
        totalVND: item.TongTien,
        status: bookingStatusLabel[item.TrangThai] || item.TrangThai,
        paymentMethod,
        paidAt,
        checkedIn: item.DaCheckIn,
        canCancel,
        cancelDeadline,
        cancelMinutesRemaining,
        ...(refund && {
          refundStatus: refundText,
          refundAmountVND: Number(refund.SoTienHoan),
          ...(refund.LyDoTuChoi && { rejectReason: sanitizeUntrustedText(refund.LyDoTuChoi, 140) }),
        }),
      })),
    },
    cards: selected.map<BookingCard>(({
      item, date, showTime, paymentMethod, paidAt, canCancel,
      cancelDeadline, refundText, tab,
    }) => ({
      type: 'booking',
      bookingId: item.MaPhieuDat,
      title: item.Phim?.TenPhim || 'Vé xem phim',
      image: item.Phim?.HinhAnh ?? null,
      date,
      time: showTime,
      room: item.Phim?.TenPhong ?? null,
      seats: item.DanhSachGhe,
      totalVND: item.TongTien,
      status: item.TrangThai,
      statusLabel: bookingStatusLabel[item.TrangThai] || item.TrangThai,
      paymentMethod,
      paidAt,
      checkedIn: item.DaCheckIn,
      canCancel,
      cancelDeadline,
      refundStatusLabel: refundText,
      tab,
    })),
  };
};

export const getMyAccountSummaryReadOnly = async (
  verifiedMaTaiKhoan: string,
  now = new Date(),
) => {
  const customer = await findVerifiedCustomer(verifiedMaTaiKhoan);
  if (!customer) {
    return {
      memberSince: null,
      totalBookings: 0,
      paidBookings: 0,
      upcomingBookings: 0,
      pendingPaymentBookings: 0,
      pendingRefundBookings: 0,
      cancelledBookings: 0,
      totalSpentVND: 0,
      favoriteGenres: [] as { genre: string; bookings: number }[],
      reviewCount: 0,
      recentReviews: [] as { movieTitle: string; stars: number; comment: string | null; date: string }[],
    };
  }

  const [bookings, reviews, reviewCount] = await Promise.all([
    prisma.phieuDatVe.findMany({
      where: { MaKhachHang: customer.MaKhachHang, KhaDung: true },
      select: {
        TrangThai: true,
        TongTien: true,
        DaCheckIn: true,
        ChiTietDatVes: {
          select: {
            GheSuatChieu: {
              select: {
                SuatChieu: {
                  select: {
                    NgayChieu: true,
                    GioChieu: true,
                    Phim: { select: { TheLoai: true } },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { NgayTao: 'desc' },
      take: 100,
    }),
    prisma.danhGia.findMany({
      where: { MaKhachHang: customer.MaKhachHang, KhaDung: true },
      select: {
        SoSao: true,
        BinhLuan: true,
        NgayTao: true,
        Phim: { select: { TenPhim: true } },
      },
      orderBy: { NgayTao: 'desc' },
      take: 5,
    }),
    prisma.danhGia.count({
      where: { MaKhachHang: customer.MaKhachHang, KhaDung: true },
    }),
  ]);

  const { today, time } = clockAtCinema(now);
  let paidBookings = 0;
  let upcomingBookings = 0;
  let pendingPaymentBookings = 0;
  let pendingRefundBookings = 0;
  let cancelledBookings = 0;
  let totalSpentVND = 0;
  const genreCounts = new Map<string, number>();

  for (const booking of bookings) {
    if (booking.TrangThai === 'DA_THANH_TOAN') {
      paidBookings += 1;
      totalSpentVND += Number(booking.TongTien);

      const firstShow = booking.ChiTietDatVes[0]?.GheSuatChieu?.SuatChieu;
      if (firstShow) {
        const showDate = firstShow.NgayChieu.toISOString().slice(0, 10);
        const showTime = firstShow.GioChieu.toISOString().slice(11, 16);
        if (!booking.DaCheckIn && (showDate > today || (showDate === today && showTime >= time))) {
          upcomingBookings += 1;
        }
        const rawGenres = firstShow.Phim?.TheLoai || '';
        for (const piece of rawGenres.split(/[,;/]/).map((g) => g.trim()).filter(Boolean)) {
          genreCounts.set(piece, (genreCounts.get(piece) || 0) + 1);
        }
      }
    } else if (booking.TrangThai === 'CHO_THANH_TOAN') {
      pendingPaymentBookings += 1;
    } else if (booking.TrangThai === 'CHO_HOAN_TIEN') {
      pendingRefundBookings += 1;
    } else if (booking.TrangThai === 'DA_HUY' || booking.TrangThai === 'HET_HAN') {
      cancelledBookings += 1;
    }
  }

  const favoriteGenres = [...genreCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([genre, count]) => ({ genre: sanitizeUntrustedText(genre, 40), bookings: count }));

  return {
    memberSince: customer.NgayTao.toISOString().slice(0, 7),
    totalBookings: bookings.length,
    paidBookings,
    upcomingBookings,
    pendingPaymentBookings,
    pendingRefundBookings,
    cancelledBookings,
    totalSpentVND,
    favoriteGenres,
    reviewCount,
    recentReviews: reviews.map((r) => ({
      movieTitle: sanitizeUntrustedText(r.Phim?.TenPhim, 120) || 'Phim',
      stars: r.SoSao,
      comment: sanitizeUntrustedText(r.BinhLuan, 140) || null,
      date: r.NgayTao.toISOString().slice(0, 10),
    })),
  };
};
