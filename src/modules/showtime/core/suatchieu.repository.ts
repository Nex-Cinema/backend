import { SuatChieu, GheSuatChieu, Prisma } from '@prisma/client';
import prisma from '../../../config/prisma';

export interface SuatChieuFilters {
  maPhim?: string;
  maPhong?: string;
  ngayChieu?: Date;
  khaDung?: boolean;
  includeLockMetadata?: boolean;
}

/**
 * Find all showtimes matching filters
 */
export const findSuatChieus = async (filters: SuatChieuFilters): Promise<any[]> => {
  const whereClause: Prisma.SuatChieuWhereInput = {};

  if (filters.maPhim) {
    whereClause.MaPhim = filters.maPhim;
  }
  if (filters.maPhong) {
    whereClause.MaPhong = filters.maPhong;
  }
  if (filters.ngayChieu) {
    // Exact date match (comparing midnight UTC dates)
    const startDate = new Date(filters.ngayChieu);
    startDate.setUTCHours(0, 0, 0, 0);
    const endDate = new Date(startDate);
    endDate.setUTCDate(startDate.getUTCDate() + 1);

    whereClause.NgayChieu = {
      gte: startDate,
      lt: endDate,
    };
  }
  if (filters.khaDung !== undefined) {
    whereClause.KhaDung = filters.khaDung;
  }

  const showtimes = await prisma.suatChieu.findMany({
    where: whereClause,
    include: {
      Phim: {
        select: {
          TenPhim: true,
          ThoiLuong: true,
          HinhAnh: true,
          GioiHanTuoi: true,
        },
      },
      PhongChieu: {
        select: {
          TenPhong: true,
          LoaiPhong: {
            select: {
              TenLoaiPhong: true,
            },
          },
        },
      },
      LoaiNgay: {
        select: {
          TenLoaiNgay: true,
          PhuThu: true,
        },
      },
    },
    orderBy: [
      { NgayChieu: 'asc' },
      { GioChieu: 'asc' },
    ],
  });

  if (showtimes.length === 0 || !filters.includeLockMetadata) {
    return showtimes;
  }

  const showtimeIds = showtimes.map((sc) => sc.MaSuatChieu);
  const now = new Date();
  const [activeTicketRows, historyRows, activeHoldGroups] = await Promise.all([
    prisma.$queryRaw<Array<{ MaSuatChieu: string; cnt: bigint | number }>>`
      SELECT gsc.MaSuatChieu, COUNT(*) AS cnt
      FROM chi_tiet_dat_ve ct
      INNER JOIN ghe_suat_chieu gsc ON gsc.MaGheSuatChieu = ct.MaGheSuatChieu
      INNER JOIN phieu_dat_ve p ON p.MaPhieuDat = ct.MaPhieuDat
      WHERE gsc.MaSuatChieu IN (${Prisma.join(showtimeIds)})
        AND p.KhaDung = true
        AND (
          p.TrangThai IN ('DA_THANH_TOAN', 'CHO_HOAN_TIEN')
          OR (p.TrangThai = 'CHO_THANH_TOAN' AND (p.HetHanLuc IS NULL OR p.HetHanLuc > ${now}))
        )
      GROUP BY gsc.MaSuatChieu
    `,
    prisma.$queryRaw<Array<{ MaSuatChieu: string }>>`
      SELECT DISTINCT gsc.MaSuatChieu
      FROM chi_tiet_dat_ve ct
      INNER JOIN ghe_suat_chieu gsc ON gsc.MaGheSuatChieu = ct.MaGheSuatChieu
      WHERE gsc.MaSuatChieu IN (${Prisma.join(showtimeIds)})
    `,
    prisma.gheSuatChieu.groupBy({
      by: ['MaSuatChieu'],
      where: {
        MaSuatChieu: { in: showtimeIds },
        TrangThai: 'DANG_GIU',
        ThoiGianGiuGhe: { gte: now },
      },
      _count: { MaGheSuatChieu: true },
    }),
  ]);

  const activeTicketMap = new Map<string, number>(
    activeTicketRows.map((row) => [row.MaSuatChieu, Number(row.cnt)]),
  );
  const historySet = new Set<string>(historyRows.map((row) => row.MaSuatChieu));
  const activeHoldMap = new Map<string, number>(
    activeHoldGroups.map((group) => [group.MaSuatChieu, group._count.MaGheSuatChieu]),
  );

  return showtimes.map((sc) => ({
    ...sc,
    SoVeHieuLuc: activeTicketMap.get(sc.MaSuatChieu) ?? 0,
    SoGheDangGiu: activeHoldMap.get(sc.MaSuatChieu) ?? 0,
    CoLichSuDatVe: historySet.has(sc.MaSuatChieu),
  }));
};

/**
 * Find a single showtime by ID
 */
export const findSuatChieuById = async (maSuatChieu: string): Promise<any | null> => {
  return prisma.suatChieu.findUnique({
    where: { MaSuatChieu: maSuatChieu },
    include: {
      Phim: true,
      PhongChieu: {
        include: {
          LoaiPhong: true,
        },
      },
      LoaiNgay: true,
    },
  });
};

/**
 * Lock one or more rooms in deterministic ascending order inside a transaction
 * to serialize concurrent showtime scheduling and prevent deadlocks on room swap.
 */
export const lockRoomsForSchedulingTx = async (
  tx: Prisma.TransactionClient,
  roomIds: string[],
): Promise<void> => {
  const sortedRoomIds = Array.from(new Set(roomIds)).sort();
  if (sortedRoomIds.length === 0) {
    return;
  }

  await tx.$queryRaw<Array<{ MaPhong: string }>>`
    SELECT MaPhong
    FROM phong_chieu
    WHERE MaPhong IN (${Prisma.join(sortedRoomIds)})
    ORDER BY MaPhong ASC
    FOR UPDATE
  `;
};

/**
 * Lock all showtime seat rows in ascending order inside a transaction so
 * admin updates/deletes serialize cleanly against concurrent customer seat holds.
 * Always call after `lockRoomsForSchedulingTx` to keep lock ordering acyclic.
 */
export const lockAllShowtimeSeatsTx = async (
  tx: Prisma.TransactionClient,
  maSuatChieu: string,
): Promise<void> => {
  await tx.$queryRaw<Array<{ MaGheSuatChieu: string }>>`
    SELECT MaGheSuatChieu
    FROM ghe_suat_chieu
    WHERE MaSuatChieu = ${maSuatChieu}
    ORDER BY MaGheSuatChieu ASC
    FOR UPDATE
  `;
};

/**
 * Find showtimes in the same room for checking time conflicts (over 3 days: NgayChieu - 1 to NgayChieu + 1)
 */
export const findOverlappingShowtimes = async (
  maPhong: string,
  ngayChieu: Date,
  excludeMaSuatChieu?: string,
  tx?: Prisma.TransactionClient,
): Promise<any[]> => {
  const client = tx || prisma;
  const targetDate = new Date(ngayChieu);

  const prevDate = new Date(targetDate);
  prevDate.setUTCDate(targetDate.getUTCDate() - 1);
  prevDate.setUTCHours(0, 0, 0, 0);

  const nextDate = new Date(targetDate);
  nextDate.setUTCDate(targetDate.getUTCDate() + 1);
  nextDate.setUTCHours(23, 59, 59, 999);

  return client.suatChieu.findMany({
    where: {
      MaPhong: maPhong,
      KhaDung: true,
      NgayChieu: {
        gte: prevDate,
        lte: nextDate,
      },
      ...(excludeMaSuatChieu && {
        MaSuatChieu: { not: excludeMaSuatChieu },
      }),
    },
    include: {
      Phim: {
        select: {
          TenPhim: true,
          ThoiLuong: true,
        },
      },
    },
  });
};

/**
 * Create a showtime record
 */
export const createSuatChieu = async (
  data: Prisma.SuatChieuUncheckedCreateInput,
  tx?: Prisma.TransactionClient,
): Promise<SuatChieu> => {
  const client = tx || prisma;
  return client.suatChieu.create({ data });
};

/**
 * Update a showtime record
 */
export const updateSuatChieu = async (
  maSuatChieu: string,
  data: Prisma.SuatChieuUncheckedUpdateInput,
  tx?: Prisma.TransactionClient,
): Promise<SuatChieu> => {
  const client = tx || prisma;
  return client.suatChieu.update({
    where: { MaSuatChieu: maSuatChieu },
    data,
  });
};

/**
 * Delete a showtime record
 */
export const deleteSuatChieu = async (
  maSuatChieu: string,
  tx?: Prisma.TransactionClient,
): Promise<SuatChieu> => {
  const client = tx || prisma;
  return client.suatChieu.delete({
    where: { MaSuatChieu: maSuatChieu },
  });
};

/**
 * Count all historical ticket detail rows referencing this showtime (including expired/cancelled).
 */
export const countTicketHistoryForShowtime = async (
  maSuatChieu: string,
  tx?: Prisma.TransactionClient,
): Promise<number> => {
  const client = tx || prisma;
  return client.chiTietDatVe.count({
    where: {
      GheSuatChieu: {
        MaSuatChieu: maSuatChieu,
      },
    },
  });
};

/**
 * Count active/valid ticket details and unexpired seat holds for this showtime.
 */
export const countActiveBookingsOrHoldsForShowtime = async (
  maSuatChieu: string,
  now: Date,
  tx?: Prisma.TransactionClient,
): Promise<{ activeTicketCount: number; activeHoldCount: number }> => {
  const client = tx || prisma;
  const activeTicketCount = await client.chiTietDatVe.count({
    where: {
      GheSuatChieu: {
        MaSuatChieu: maSuatChieu,
      },
      PhieuDatVe: {
        KhaDung: true,
        OR: [
          { TrangThai: { in: ['DA_THANH_TOAN', 'CHO_HOAN_TIEN'] } },
          {
            TrangThai: 'CHO_THANH_TOAN',
            OR: [{ HetHanLuc: null }, { HetHanLuc: { gt: now } }],
          },
        ],
      },
    },
  });

  const activeHoldCount = await client.gheSuatChieu.count({
    where: {
      MaSuatChieu: maSuatChieu,
      TrangThai: 'DANG_GIU',
      ThoiGianGiuGhe: { gte: now },
    },
  });

  return { activeTicketCount, activeHoldCount };
};

/**
 * Deprecated alias retained for backward compatibility.
 */
export const countSoldTickets = countTicketHistoryForShowtime;

// ==========================================
// Showtime Seats (GheSuatChieu) Queries
// ==========================================

/**
 * Find all seats for a specific showtime, ordered by row and column
 */
export const findGheSuatChieusByShowtime = async (maSuatChieu: string): Promise<any[]> => {
  return prisma.gheSuatChieu.findMany({
    where: { MaSuatChieu: maSuatChieu },
    include: {
      Ghe: {
        include: {
          LoaiGhe: true,
        },
      },
    },
    orderBy: [
      { Ghe: { ViTriDay: 'asc' } },
      { Ghe: { ViTriCot: 'asc' } },
    ],
  });
};

/**
 * Create multiple showtime seats
 */
export const createGheSuatChieus = async (
  data: Prisma.GheSuatChieuUncheckedCreateInput[],
  tx?: Prisma.TransactionClient,
): Promise<Prisma.BatchPayload> => {
  const client = tx || prisma;
  return client.gheSuatChieu.createMany({ data });
};

/**
 * Delete all showtime seats for a showtime
 */
export const deleteGheSuatChieusByShowtime = async (
  maSuatChieu: string,
  tx?: Prisma.TransactionClient,
): Promise<Prisma.BatchPayload> => {
  const client = tx || prisma;
  return client.gheSuatChieu.deleteMany({
    where: { MaSuatChieu: maSuatChieu },
  });
};

/**
 * Get showtime and all active related seat map models
 */
export const findShowtimeForSeatMap = async (maSuatChieu: string) => {
  return prisma.suatChieu.findFirst({
    where: {
      MaSuatChieu: maSuatChieu,
      KhaDung: true,
      PhongChieu: {
        KhaDung: true,
        LoaiPhong: {
          KhaDung: true,
        },
        SoDoGhe: {
          KhaDung: true,
        },
      },
    },
    include: {
      Phim: true,
      LoaiNgay: true,
      PhongChieu: {
        include: {
          LoaiPhong: true,
          SoDoGhe: true,
          Ghes: {
            include: {
              LoaiGhe: true,
            },
            orderBy: [
              { ViTriDay: 'asc' },
              { ViTriCot: 'asc' },
            ],
          },
        },
      },
      GheSuatChieus: {
        include: {
          Ghe: {
            include: {
              LoaiGhe: true,
            },
          },
        },
        orderBy: [
          { Ghe: { ViTriDay: 'asc' } },
          { Ghe: { ViTriCot: 'asc' } },
        ],
      },
    },
  });
};
