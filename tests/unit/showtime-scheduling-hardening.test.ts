import { Prisma } from '@prisma/client';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';

const mockTx = {
  $queryRaw: jest.fn(),
  phim: {
    findUnique: jest.fn(),
  },
  phongChieu: {
    findUnique: jest.fn(),
  },
  loaiNgay: {
    findUnique: jest.fn(),
  },
  suatChieu: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    findMany: jest.fn(),
  },
  ghe: {
    findMany: jest.fn(),
  },
  gheSuatChieu: {
    createMany: jest.fn(),
    deleteMany: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    count: jest.fn(),
  },
  chiTietDatVe: {
    count: jest.fn(),
  },
};

const mockPrisma = {
  $transaction: jest.fn(),
  phim: { findUnique: jest.fn() },
  phongChieu: { findUnique: jest.fn() },
  loaiNgay: { findUnique: jest.fn() },
  suatChieu: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
  },
  $queryRaw: jest.fn(),
  gheSuatChieu: {
    findMany: jest.fn(),
    count: jest.fn(),
  },
  chiTietDatVe: {
    count: jest.fn(),
  },
};

const mockReleaseExpiredHolds = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/modules/showtime/core/ghesuatchieu.repository', () => ({
  lockSeatsForUpdate: jest.fn(),
  releaseExpiredHolds: mockReleaseExpiredHolds,
}));

jest.mock('../../src/realtime', () => ({
  emitSeatStatusChanged: jest.fn(),
}));

import { BadRequestError, ConflictError } from '../../src/utils/errors';
import {
  createSuatChieuService,
  deleteSuatChieuService,
  getSuatChieus,
  updateSuatChieuService,
} from '../../src/modules/showtime/core/suatchieu.service';

const makeDate = (dateStr: string) => new Date(`${dateStr}T00:00:00.000Z`);
const makeTime = (timeStr: string) => new Date(`1970-01-01T${timeStr}:00.000Z`);

describe('Showtime scheduling hardening (NC-02, NC-03, NC-05, NC-07)', () => {
  const futureWall = toCinemaWallClockDate(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));
  const futureDateStr = futureWall.toISOString().slice(0, 10);
  const futureDate = makeDate(futureDateStr);
  const futureTime = makeTime('19:00');
  const prevDay = makeDate(new Date(futureDate.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
  const nextDay = makeDate(new Date(futureDate.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10));

  const activeMovie = {
    MaPhim: 'movie-1',
    TenPhim: 'Dune',
    ThoiLuong: 120,
    NgayKhoiChieu: prevDay,
    NgayKetThuc: nextDay,
    KhaDung: true,
  };

  const activeRoom = {
    MaPhong: 'room-b',
    TenPhong: 'Phòng B',
    KhaDung: true,
    LoaiPhong: { PhuThu: new Prisma.Decimal(0) },
  };

  const activeDayType = {
    MaLoaiNgay: 'day-1',
    TenLoaiNgay: 'Ngày thường',
    PhuThu: new Prisma.Decimal(0),
    KhaDung: true,
  };

  const activeSeats = [
    {
      MaGhe: 'ghe-1',
      SucChua: 1,
      KhaDung: true,
      LoaiGhe: { PhuThu: new Prisma.Decimal(0), KhaDung: true },
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx));
    mockReleaseExpiredHolds.mockResolvedValue({ count: 0 });
    mockPrisma.phim.findUnique.mockResolvedValue(activeMovie);
    mockPrisma.phongChieu.findUnique.mockResolvedValue(activeRoom);
    mockPrisma.loaiNgay.findUnique.mockResolvedValue(activeDayType);
    mockTx.phim.findUnique.mockImplementation(async (...args: unknown[]) => mockPrisma.phim.findUnique(...args));
    mockTx.phongChieu.findUnique.mockImplementation(async (...args: unknown[]) => mockPrisma.phongChieu.findUnique(...args));
    mockTx.loaiNgay.findUnique.mockImplementation(async (...args: unknown[]) => mockPrisma.loaiNgay.findUnique(...args));
    mockTx.$queryRaw.mockResolvedValue([{ MaPhong: 'room-b' }]);
    mockTx.suatChieu.findUnique.mockImplementation(async () => mockPrisma.suatChieu.findUnique());
    mockTx.suatChieu.findMany.mockResolvedValue([]);
    mockPrisma.suatChieu.findMany.mockResolvedValue([]);
    mockTx.ghe.findMany.mockResolvedValue(activeSeats);
    mockTx.gheSuatChieu.createMany.mockResolvedValue({ count: 1 });
    mockTx.gheSuatChieu.deleteMany.mockResolvedValue({ count: 1 });
    mockTx.gheSuatChieu.findMany.mockResolvedValue([]);
    mockTx.gheSuatChieu.count.mockResolvedValue(0);
    mockTx.chiTietDatVe.count.mockResolvedValue(0);
    mockTx.suatChieu.create.mockImplementation(async ({ data }) => ({ MaSuatChieu: 'sc-new', ...data }));
    mockTx.suatChieu.update.mockImplementation(async ({ data }) => ({
      MaSuatChieu: 'sc-1',
      MaPhim: activeMovie.MaPhim,
      MaPhong: activeRoom.MaPhong,
      MaLoaiNgay: activeDayType.MaLoaiNgay,
      NgayChieu: futureDate,
      GioChieu: futureTime,
      GiaVeGoc: new Prisma.Decimal(80000),
      KhaDung: true,
      ...data,
    }));
  });

  it('locks phong_chieu FOR UPDATE inside transaction before conflict check on create (NC-03)', async () => {
    const callOrder: string[] = [];
    mockTx.$queryRaw.mockImplementation(async () => {
      callOrder.push('lockRoom');
      return [{ MaPhong: 'room-b' }];
    });
    mockTx.suatChieu.findMany.mockImplementation(async () => {
      callOrder.push('checkConflictTx');
      return [];
    });
    mockTx.suatChieu.create.mockImplementation(async ({ data }) => {
      callOrder.push('create');
      return { MaSuatChieu: 'sc-new', ...data };
    });

    await createSuatChieuService({
      MaPhim: 'movie-1',
      MaPhong: 'room-b',
      MaLoaiNgay: 'day-1',
      NgayChieu: futureDate,
      GioChieu: futureTime,
      GiaVeGoc: 80000,
      KhaDung: true,
    });

    expect(callOrder).toEqual(['lockRoom', 'checkConflictTx', 'create']);
    expect(mockPrisma.suatChieu.findMany).not.toHaveBeenCalled();
  });

  it('rejects create when NgayChieu is outside [NgayKhoiChieu, NgayKetThuc] or room has no active seats (NC-05)', async () => {
    const tooEarly = makeDate(new Date(prevDay.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
    await expect(
      createSuatChieuService({
        MaPhim: 'movie-1',
        MaPhong: 'room-b',
        MaLoaiNgay: 'day-1',
        NgayChieu: tooEarly,
        GioChieu: futureTime,
        GiaVeGoc: 80000,
        KhaDung: true,
      }),
    ).rejects.toThrow(BadRequestError);

    mockPrisma.phim.findUnique.mockResolvedValue({ ...activeMovie, NgayKetThuc: prevDay });
    await expect(
      createSuatChieuService({
        MaPhim: 'movie-1',
        MaPhong: 'room-b',
        MaLoaiNgay: 'day-1',
        NgayChieu: futureDate,
        GioChieu: futureTime,
        GiaVeGoc: 80000,
        KhaDung: true,
      }),
    ).rejects.toThrow(BadRequestError);

    mockPrisma.phim.findUnique.mockResolvedValue({ ...activeMovie, NgayKetThuc: null });
    mockTx.ghe.findMany.mockResolvedValueOnce([]);
    await expect(
      createSuatChieuService({
        MaPhim: 'movie-1',
        MaPhong: 'room-b',
        MaLoaiNgay: 'day-1',
        NgayChieu: futureDate,
        GioChieu: futureTime,
        GiaVeGoc: 80000,
        KhaDung: true,
      }),
    ).rejects.toThrow('chưa có ghế hoạt động');
  });

  it('locks both rooms sorted ascending on room swap and checks conflicts on re-enable (NC-03)', async () => {
    const existingSc = {
      MaSuatChieu: 'sc-1',
      MaPhim: 'movie-1',
      MaPhong: 'room-b',
      MaLoaiNgay: 'day-1',
      NgayChieu: futureDate,
      GioChieu: futureTime,
      GiaVeGoc: new Prisma.Decimal(80000),
      KhaDung: false,
      Phim: activeMovie,
      PhongChieu: activeRoom,
      LoaiNgay: activeDayType,
    };
    mockPrisma.suatChieu.findUnique.mockResolvedValue(existingSc);
    mockPrisma.phongChieu.findUnique.mockResolvedValue({ ...activeRoom, MaPhong: 'room-a' });

    await updateSuatChieuService('sc-1', { MaPhong: 'room-a', KhaDung: true });

    const lockCall = mockTx.$queryRaw.mock.calls[0];
    expect(lockCall).toBeDefined();
    const rawSql = lockCall[0].join(' ');
    expect(rawSql).toContain('FOR UPDATE');
    expect(mockTx.suatChieu.findMany).toHaveBeenCalledTimes(1);
    const values = lockCall.slice(1).flatMap((v: any) => (Array.isArray(v?.values) ? v.values : [v]));
    expect(values).toEqual(['room-a', 'room-b']);

    // Also verify re-enable without room swap rejects when zero usable seats exist
    mockTx.gheSuatChieu.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    await expect(updateSuatChieuService('sc-1', { KhaDung: true })).rejects.toThrow('chưa có ghế hoạt động');
  });

  it('blocks schedule/status changes when active tickets or holds exist (NC-02)', async () => {
    const existingSc = {
      MaSuatChieu: 'sc-1',
      MaPhim: 'movie-1',
      MaPhong: 'room-b',
      MaLoaiNgay: 'day-1',
      NgayChieu: futureDate,
      GioChieu: futureTime,
      GiaVeGoc: new Prisma.Decimal(80000),
      KhaDung: true,
      Phim: activeMovie,
      PhongChieu: activeRoom,
      LoaiNgay: activeDayType,
    };
    mockPrisma.suatChieu.findUnique.mockResolvedValue(existingSc);

    // Active ticket blocks time change and disabling
    mockTx.chiTietDatVe.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    await expect(updateSuatChieuService('sc-1', { GioChieu: makeTime('21:00') })).rejects.toThrow(BadRequestError);

    mockTx.chiTietDatVe.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    await expect(updateSuatChieuService('sc-1', { KhaDung: false })).rejects.toThrow(BadRequestError);

    // Active hold blocks price change
    mockTx.chiTietDatVe.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    mockTx.gheSuatChieu.count.mockResolvedValueOnce(1);
    await expect(updateSuatChieuService('sc-1', { GiaVeGoc: 95000 })).rejects.toThrow(BadRequestError);
  });

  it('allows price/disable when only cancelled/expired history exists, but blocks room swap and delete (NC-02, NC-07)', async () => {
    const existingSc = {
      MaSuatChieu: 'sc-1',
      MaPhim: 'movie-1',
      MaPhong: 'room-b',
      MaLoaiNgay: 'day-1',
      NgayChieu: futureDate,
      GioChieu: futureTime,
      GiaVeGoc: new Prisma.Decimal(80000),
      KhaDung: true,
      Phim: activeMovie,
      PhongChieu: activeRoom,
      LoaiNgay: activeDayType,
    };
    mockPrisma.suatChieu.findUnique.mockResolvedValue(existingSc);
    mockPrisma.phongChieu.findUnique.mockResolvedValue({ ...activeRoom, MaPhong: 'room-a' });

    // activeTicketCount = 0, historyCount = 2, activeHoldCount = 0
    mockTx.chiTietDatVe.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(2);
    await expect(updateSuatChieuService('sc-1', { GiaVeGoc: 90000, KhaDung: false })).resolves.toBeDefined();

    mockTx.chiTietDatVe.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(2);
    await expect(updateSuatChieuService('sc-1', { MaPhong: 'room-a' })).rejects.toThrow('lịch sử đặt vé');

    // delete messages distinguish history-only vs active bookings
    mockTx.chiTietDatVe.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(2);
    await expect(deleteSuatChieuService('sc-1')).rejects.toThrow('tạm khóa');

    mockTx.chiTietDatVe.count
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1);
    await expect(deleteSuatChieuService('sc-1')).rejects.toThrow('đang có vé đặt hoặc ghế đang được giữ');
  });

  it('locks ghe_suat_chieu inside update/delete, detects stale MaPhong drift, and skips lock metadata on public list (NC-02, NC-03, NC-07)', async () => {
    const existingSc = {
      MaSuatChieu: 'sc-1',
      MaPhim: 'movie-1',
      MaPhong: 'room-b',
      MaLoaiNgay: 'day-1',
      NgayChieu: futureDate,
      GioChieu: futureTime,
      GiaVeGoc: new Prisma.Decimal(80000),
      KhaDung: true,
      Phim: activeMovie,
      PhongChieu: activeRoom,
      LoaiNgay: activeDayType,
    };
    mockPrisma.suatChieu.findUnique.mockResolvedValueOnce(existingSc);
    mockTx.suatChieu.findUnique.mockResolvedValueOnce({ ...existingSc, MaPhong: 'room-c' });
    await expect(updateSuatChieuService('sc-1', { GiaVeGoc: 90000 })).rejects.toThrow(ConflictError);

    const callOrder: string[] = [];
    mockPrisma.suatChieu.findUnique.mockResolvedValueOnce(existingSc);
    mockTx.suatChieu.findUnique.mockResolvedValueOnce(existingSc);
    mockTx.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join(' ');
      if (sql.includes('phong_chieu')) callOrder.push('lockRoom');
      if (sql.includes('ghe_suat_chieu')) callOrder.push('lockSeats');
      return [];
    });
    mockTx.chiTietDatVe.count.mockImplementation(async () => {
      callOrder.push('countTickets');
      return 0;
    });
    mockTx.gheSuatChieu.deleteMany.mockResolvedValueOnce({ count: 1 });
    mockTx.suatChieu.delete.mockResolvedValueOnce(existingSc);
    await deleteSuatChieuService('sc-1');
    expect(callOrder.slice(0, 3)).toEqual(['lockRoom', 'lockSeats', 'countTickets']);

    mockPrisma.suatChieu.findMany.mockResolvedValueOnce([existingSc]);
    mockPrisma.$queryRaw.mockClear();
    const publicList = await getSuatChieus({});
    expect(publicList).toHaveLength(1);
    expect(publicList[0].SoVeHieuLuc).toBeUndefined();
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('uses ReadCommitted and re-reads movie/room/dayType via tx during update (REV-01, REV-03)', async () => {
    const existingSc = {
      MaSuatChieu: 'sc-1',
      MaPhim: 'movie-1',
      MaPhong: 'room-b',
      MaLoaiNgay: 'day-1',
      NgayChieu: futureDate,
      GioChieu: futureTime,
      GiaVeGoc: new Prisma.Decimal(80000),
      KhaDung: true,
    };
    mockPrisma.suatChieu.findUnique.mockResolvedValueOnce(existingSc);
    mockTx.suatChieu.findUnique.mockResolvedValueOnce(existingSc);
    mockTx.phim.findUnique.mockResolvedValueOnce({ ...activeMovie, ThoiLuong: 150 });
    mockTx.phongChieu.findUnique.mockResolvedValueOnce({
      ...activeRoom,
      LoaiPhong: { PhuThu: new Prisma.Decimal(15000) },
    });
    mockTx.loaiNgay.findUnique.mockResolvedValueOnce({
      ...activeDayType,
      PhuThu: new Prisma.Decimal(10000),
    });
    mockTx.gheSuatChieu.findMany.mockResolvedValueOnce([
      {
        MaGheSuatChieu: 'gsc-1',
        Ghe: { SucChua: 1, LoaiGhe: { PhuThu: new Prisma.Decimal(5000) } },
      },
    ]);

    await updateSuatChieuService('sc-1', { GiaVeGoc: 80000, MaLoaiNgay: 'day-2' });
    expect(mockPrisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }),
    );
    expect(mockTx.phim.findUnique).toHaveBeenCalledWith({ where: { MaPhim: 'movie-1' } });
    expect(mockTx.gheSuatChieu.update).toHaveBeenCalledWith({
      where: { MaGheSuatChieu: 'gsc-1' },
      data: { GiaVe: 110000 }, // 80k base + 15k room + 10k day + 5k seat
    });
  });
});
