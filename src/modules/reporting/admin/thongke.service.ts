import prisma from '../../../config/prisma';
import { StatsQueryInput } from './thongke.validator';

export interface DoanhThuResponse {
  TongDoanhThu: number;
  TongTienDaThu: number;
  TongTienDaHoan: number;
  TongTienChoHoan: number;
  DoanhThuTheoPhim: {
    MaPhim: string;
    TenPhim: string;
    DoanhThu: number;
    SoVeBanRa: number;
  }[];
  DoanhThuTheoPhuongThuc: {
    PhuongThuc: string;
    DoanhThu: number;
  }[];
}

export interface TiLeGheResponse {
  MaSuatChieu: string;
  NgayChieu: Date;
  GioChieu: Date;
  TenPhim: string;
  TenPhong: string;
  TongSoGhe: number;
  SoGheDaDat: number;
  TiLeLapDay: number;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Converts YYYY-MM-DD calendar bounds in Vietnam time (Asia/Ho_Chi_Minh, UTC+7)
 * into a half-open UTC instant interval `[gte, lt)`.
 */
export const getVietnamDateRange = (
  tuNgay?: string,
  denNgay?: string,
): { gte?: Date; lt?: Date } => {
  const range: { gte?: Date; lt?: Date } = {};
  if (tuNgay) {
    range.gte = new Date(`${tuNgay}T00:00:00.000+07:00`);
  }
  if (denNgay) {
    const startOfEndDay = new Date(`${denNgay}T00:00:00.000+07:00`);
    range.lt = new Date(startOfEndDay.getTime() + ONE_DAY_MS);
  }
  return range;
};

const hasActiveOrCompletedRefund = (
  refunds?: Array<{ KhaDung?: boolean; TrangThai: string }>,
): boolean =>
  Boolean(
    refunds?.some(
      (r) => r.KhaDung !== false && (r.TrangThai === 'CHO_XU_LY' || r.TrangThai === 'DA_HOAN'),
    ),
  );

export const getDoanhThuStats = async (query: StatsQueryInput): Promise<DoanhThuResponse> => {
  const { tuNgay, denNgay, maPhim } = query;
  const vnRange = getVietnamDateRange(tuNgay, denNgay);
  const hasDateFilter = Boolean(vnRange.gte || vnRange.lt);

  const movieFilter = maPhim
    ? {
        ChiTietDatVes: {
          some: {
            GheSuatChieu: {
              SuatChieu: {
                MaPhim: maPhim,
              },
            },
          },
        },
      }
    : {};

  const txWhereClause: any = {
    KhaDung: true,
    TrangThai: { in: ['THANH_CONG', 'DA_HOAN_TIEN'] },
    PhieuDatVe: {
      KhaDung: true,
      ...movieFilter,
    },
    ...(hasDateFilter && { NgayGiaoDich: vnRange }),
  };

  // Query refund records directly by period so refunds processed/requested in this window
  // are attributed accurately even when the original payment occurred on an earlier day.
  const refundWhereClause: any = {
    KhaDung: true,
    TrangThai: { in: ['DA_HOAN', 'CHO_XU_LY'] },
    GiaoDich: {
      KhaDung: true,
      PhieuDatVe: {
        KhaDung: true,
        ...movieFilter,
      },
    },
    ...(hasDateFilter && {
      OR: [
        { TrangThai: 'DA_HOAN', NgayCapNhat: vnRange },
        { TrangThai: 'DA_HOAN', NgayCapNhat: null, NgayTao: vnRange },
        { TrangThai: 'CHO_XU_LY', NgayTao: vnRange },
      ],
    }),
  };

  const [transactions, refundRecords] = await Promise.all([
    prisma.giaoDich.findMany({
      where: txWhereClause,
      orderBy: { NgayGiaoDich: 'asc' },
      include: {
        LichSuHoanTiens: {
          where: { KhaDung: true },
          select: { KhaDung: true, TrangThai: true, SoTienHoan: true },
        },
        PhieuDatVe: {
          include: {
            ChiTietDatVes: {
              where: { KhaDung: true },
              include: {
                GheSuatChieu: {
                  include: {
                    SuatChieu: {
                      include: {
                        Phim: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }),
    prisma.lichSuHoanTien.findMany({
      where: refundWhereClause,
      select: { TrangThai: true, SoTienHoan: true },
    }),
  ]);

  let TongDoanhThu = 0;
  let TongTienDaThu = 0;
  let TongTienDaHoan = 0;
  let TongTienChoHoan = 0;
  const countedBookingIds = new Set<string>();
  const phimMap = new Map<string, { TenPhim: string; DoanhThu: number; SoVeBanRa: number }>();
  const phuongThucMap = new Map<string, number>();

  for (const tx of transactions) {
    const amount = Number(tx.SoTien);
    TongTienDaThu += amount;

    const booking = tx.PhieuDatVe;
    const isCleanValidBookingPayment =
      tx.TrangThai === 'THANH_CONG'
      && Boolean(booking && booking.KhaDung && booking.TrangThai === 'DA_THANH_TOAN')
      && !hasActiveOrCompletedRefund(tx.LichSuHoanTiens)
      && !countedBookingIds.has(tx.MaPhieuDat);

    if (!isCleanValidBookingPayment || !booking) {
      continue;
    }

    countedBookingIds.add(tx.MaPhieuDat);
    const validAmount = Number(booking.TongTien ?? tx.SoTien);
    TongDoanhThu += validAmount;

    const pt = tx.PhuongThuc;
    phuongThucMap.set(pt, (phuongThucMap.get(pt) || 0) + validAmount);

    if (booking.ChiTietDatVes) {
      for (const ct of booking.ChiTietDatVes) {
        const sc = ct.GheSuatChieu?.SuatChieu;
        if (sc && sc.Phim) {
          const movie = sc.Phim;
          const movieKey = movie.MaPhim;
          const ticketPrice = Number(ct.GiaVe);

          const existing = phimMap.get(movieKey) || {
            TenPhim: movie.TenPhim,
            DoanhThu: 0,
            SoVeBanRa: 0,
          };

          existing.DoanhThu += ticketPrice;
          existing.SoVeBanRa += 1;
          phimMap.set(movieKey, existing);
        }
      }
    }
  }

  for (const refund of refundRecords) {
    const amount = Number(refund.SoTienHoan);
    if (refund.TrangThai === 'DA_HOAN') {
      TongTienDaHoan += amount;
    } else if (refund.TrangThai === 'CHO_XU_LY') {
      TongTienChoHoan += amount;
    }
  }

  const DoanhThuTheoPhim = Array.from(phimMap.entries()).map(([MaPhim, val]) => ({
    MaPhim,
    TenPhim: val.TenPhim,
    DoanhThu: Number(val.DoanhThu.toFixed(2)),
    SoVeBanRa: val.SoVeBanRa,
  }));

  const DoanhThuTheoPhuongThuc = Array.from(phuongThucMap.entries()).map(([PhuongThuc, val]) => ({
    PhuongThuc,
    DoanhThu: Number(val.toFixed(2)),
  }));

  return {
    TongDoanhThu: Number(TongDoanhThu.toFixed(2)),
    TongTienDaThu: Number(TongTienDaThu.toFixed(2)),
    TongTienDaHoan: Number(TongTienDaHoan.toFixed(2)),
    TongTienChoHoan: Number(TongTienChoHoan.toFixed(2)),
    DoanhThuTheoPhim,
    DoanhThuTheoPhuongThuc,
  };
};

export const getFillRateStats = async (query: Omit<StatsQueryInput, 'maPhim'>): Promise<TiLeGheResponse[]> => {
  const { tuNgay, denNgay } = query;

  const whereClause: any = {
    KhaDung: true,
  };

  if (tuNgay || denNgay) {
    whereClause.NgayChieu = {};
    if (tuNgay) {
      whereClause.NgayChieu.gte = new Date(`${tuNgay}T00:00:00.000Z`);
    }
    if (denNgay) {
      whereClause.NgayChieu.lte = new Date(`${denNgay}T23:59:59.999Z`);
    }
  }

  const suatChieus = await prisma.suatChieu.findMany({
    where: whereClause,
    include: {
      Phim: {
        select: { TenPhim: true },
      },
      PhongChieu: {
        select: { TenPhong: true },
      },
      GheSuatChieus: {
        where: { KhaDung: true },
        select: { TrangThai: true },
      },
    },
  });

  return suatChieus.map((sc) => {
    const TongSoGhe = sc.GheSuatChieus.length;
    const SoGheDaDat = sc.GheSuatChieus.filter((g) => g.TrangThai === 'DA_DAT').length;
    const TiLeLapDay = TongSoGhe > 0 ? Number(((SoGheDaDat / TongSoGhe) * 100).toFixed(2)) : 0;

    return {
      MaSuatChieu: sc.MaSuatChieu,
      NgayChieu: sc.NgayChieu,
      GioChieu: sc.GioChieu,
      TenPhim: sc.Phim.TenPhim,
      TenPhong: sc.PhongChieu.TenPhong,
      TongSoGhe,
      SoGheDaDat,
      TiLeLapDay,
    };
  });
};
