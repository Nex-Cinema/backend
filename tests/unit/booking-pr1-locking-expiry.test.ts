import { Prisma } from '@prisma/client';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';

const mockTx = {
  $queryRaw: jest.fn(),
  gheSuatChieu: {
    findMany: jest.fn(),
    updateMany: jest.fn(),
  },
  phieuDatVe: {
    findMany: jest.fn(),
    updateMany: jest.fn(),
    create: jest.fn(),
  },
  giaoDich: {
    updateMany: jest.fn(),
    create: jest.fn(),
  },
  chiTietDatVe: {
    createMany: jest.fn(),
  },
};

const mockPrisma = {
  $transaction: jest.fn(),
  suatChieu: {
    findFirst: jest.fn(),
  },
  gheSuatChieu: mockTx.gheSuatChieu,
  phieuDatVe: mockTx.phieuDatVe,
  giaoDich: mockTx.giaoDich,
};

const mockOperationalSettingsGet = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/modules/operational-settings', () => ({
  operationalSettings: {
    get: mockOperationalSettingsGet,
  },
}));

import {
  cancelHeldSeats,
  holdSeats,
  releaseExpiredHolds,
} from '../../src/modules/showtime/core/ghesuatchieu.repository';
import {
  runReleaseExpiredSeatHolds,
  stopReleaseExpiredSeatHoldsJob,
} from '../../src/jobs/releaseExpiredSeatHolds.job';
import { createCounterSale } from '../../src/modules/booking/counter-sale/counterSale.service';

describe('PR B1 unit tests: locking, expiry cleanup, job guard, and counterSale', () => {
  beforeEach(() => {
    mockPrisma.$transaction.mockImplementation(async (callback: (tx: typeof mockTx) => Promise<unknown>) =>
      callback(mockTx),
    );
  });

  describe('holdSeats & cancelHeldSeats', () => {
    it('deduplicates and locks seats in ascending order via FOR UPDATE before holding', async () => {
      const now = new Date('2026-12-22T10:00:00.000Z');
      const expireAt = new Date('2026-12-22T10:15:00.000Z');

      mockTx.$queryRaw.mockResolvedValue([
        { MaGheSuatChieu: 'seat-a' },
        { MaGheSuatChieu: 'seat-b' },
      ]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 2 });

      await holdSeats(
        mockTx as unknown as Prisma.TransactionClient,
        'showtime-1',
        'account-1',
        ['seat-b', 'seat-a', 'seat-b'],
        expireAt,
        now,
      );

      expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1);
      const rawQuery = mockTx.$queryRaw.mock.calls[0][0] as TemplateStringsArray;
      expect(rawQuery.join('?')).toContain('ORDER BY MaGheSuatChieu ASC');
      expect(rawQuery.join('?')).toContain('FOR UPDATE');

      expect(mockTx.gheSuatChieu.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            MaGheSuatChieu: { in: ['seat-a', 'seat-b'] },
            MaSuatChieu: 'showtime-1',
          }),
        }),
      );
    });

    it('deduplicates and locks seats in ascending order via FOR UPDATE before cancelling', async () => {
      mockTx.$queryRaw.mockResolvedValue([
        { MaGheSuatChieu: 'seat-1' },
        { MaGheSuatChieu: 'seat-2' },
      ]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 2 });

      await cancelHeldSeats(
        mockTx as unknown as Prisma.TransactionClient,
        'showtime-1',
        'account-1',
        ['seat-2', 'seat-1'],
      );

      expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(mockTx.gheSuatChieu.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            MaGheSuatChieu: { in: ['seat-1', 'seat-2'] },
            TrangThai: 'DANG_GIU',
            MaTaiKhoanGiu: 'account-1',
          }),
        }),
      );
    });
  });

  describe('releaseExpiredHolds', () => {
    it('wraps execution in $transaction when tx is omitted and locks in global order giao_dich -> phieu_dat_ve -> ghe_suat_chieu', async () => {
      const now = new Date('2026-12-22T10:00:00.000Z');
      const lockTablesOrder: string[] = [];

      mockTx.gheSuatChieu.findMany.mockResolvedValue([{ MaGheSuatChieu: 'seat-2' }]);
      mockTx.phieuDatVe.findMany
        .mockResolvedValueOnce([
          {
            MaPhieuDat: 'booking-1',
            ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
          },
        ])
        .mockResolvedValueOnce([{ MaPhieuDat: 'booking-1' }]);

      mockTx.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('FROM giao_dich')) {
          lockTablesOrder.push('giao_dich');
          return [{ MaGiaoDich: 'tx-1' }];
        }
        if (sql.includes('FROM phieu_dat_ve')) {
          lockTablesOrder.push('phieu_dat_ve');
          return [{ MaPhieuDat: 'booking-1' }];
        }
        if (sql.includes('FROM ghe_suat_chieu')) {
          lockTablesOrder.push('ghe_suat_chieu');
          return [{ MaGheSuatChieu: 'seat-1' }, { MaGheSuatChieu: 'seat-2' }];
        }
        return [];
      });

      mockTx.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });
      mockTx.giaoDich.updateMany.mockResolvedValue({ count: 1 });
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 2 });

      const result = await releaseExpiredHolds(now, 'showtime-1');

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(lockTablesOrder).toEqual(['giao_dich', 'phieu_dat_ve', 'ghe_suat_chieu']);
      expect(mockTx.phieuDatVe.updateMany).toHaveBeenCalledWith({
        where: { MaPhieuDat: { in: ['booking-1'] }, TrangThai: 'CHO_THANH_TOAN' },
        data: { TrangThai: 'HET_HAN' },
      });
      expect(mockTx.giaoDich.updateMany).toHaveBeenCalledWith({
        where: { MaPhieuDat: { in: ['booking-1'] }, TrangThai: 'CHO_XU_LY' },
        data: { TrangThai: 'THAT_BAI' },
      });
      expect(mockTx.gheSuatChieu.updateMany).toHaveBeenCalledWith({
        where: {
          MaGheSuatChieu: { in: ['seat-1', 'seat-2'] },
          MaSuatChieu: 'showtime-1',
          TrangThai: 'DANG_GIU',
          ThoiGianGiuGhe: { lt: now },
        },
        data: {
          TrangThai: 'TRONG',
          ThoiGianGiuGhe: null,
          MaTaiKhoanGiu: null,
        },
      });
      expect(result).toEqual({ count: 2 });
    });

    it('skips booking re-evaluation when candidate seats disappear before locking and no expired bookings exist', async () => {
      const now = new Date('2026-12-22T10:00:00.000Z');

      mockTx.gheSuatChieu.findMany.mockResolvedValue([{ MaGheSuatChieu: 'seat-gone' }]);
      mockTx.phieuDatVe.findMany.mockResolvedValueOnce([]);
      mockTx.$queryRaw.mockResolvedValue([]);

      const result = await releaseExpiredHolds(now);

      expect(mockTx.phieuDatVe.findMany).toHaveBeenCalledTimes(1);
      expect(mockTx.gheSuatChieu.updateMany).not.toHaveBeenCalled();
      expect(result).toEqual({ count: 0 });
    });
  });

  describe('releaseExpiredSeatHolds job guard & graceful drain', () => {
    it('prevents overlapping runs and waits for active run during stopReleaseExpiredSeatHoldsJob', async () => {
      let releaseFirstRun!: () => void;
      const firstRunGate = new Promise<void>((resolve) => {
        releaseFirstRun = resolve;
      });

      mockPrisma.$transaction.mockImplementationOnce(async () => {
        await firstRunGate;
        return { count: 3 };
      });

      const firstRun = runReleaseExpiredSeatHolds();
      const overlappingRun = await runReleaseExpiredSeatHolds();

      expect(overlappingRun).toBe(0);
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);

      let stopped = false;
      const stopPromise = stopReleaseExpiredSeatHoldsJob().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);

      releaseFirstRun();
      await expect(firstRun).resolves.toBe(3);
      await stopPromise;
      expect(stopped).toBe(true);
    });
  });

  describe('createCounterSale', () => {
    it('uses releaseExpiredHolds, locks seats, computes total from GheSuatChieu.GiaVe, and saves HetHanLuc for PAYOS', async () => {
      const futureDate = toCinemaWallClockDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'showtime-1',
        NgayChieu: futureDate,
        GioChieu: futureDate,
        KhaDung: true,
      });
      mockOperationalSettingsGet.mockResolvedValue({ ThoiGianGiuGhePhut: 10 });

      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([]) // releaseExpiredHolds candidate seats
        .mockResolvedValueOnce([
          {
            MaGheSuatChieu: 'seat-a',
            TrangThai: 'TRONG',
            GiaVe: new Prisma.Decimal(75000),
            Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 },
          },
          {
            MaGheSuatChieu: 'seat-b',
            TrangThai: 'TRONG',
            GiaVe: new Prisma.Decimal(150000),
            Ghe: { ViTriDay: 'A', ViTriCot: 2, DoRongCot: 2 },
          },
        ]);
      mockTx.phieuDatVe.findMany.mockResolvedValueOnce([]);
      mockTx.$queryRaw.mockResolvedValue([
        { MaGheSuatChieu: 'seat-a' },
        { MaGheSuatChieu: 'seat-b' },
      ]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 2 });
      mockTx.phieuDatVe.create.mockResolvedValue({
        MaPhieuDat: 'booking-1',
        TrangThai: 'CHO_THANH_TOAN',
      });
      mockTx.chiTietDatVe.createMany.mockResolvedValue({ count: 2 });
      mockTx.giaoDich.create.mockResolvedValue({
        MaGiaoDich: 'tx-1',
        PhuongThuc: 'PAYOS',
      });

      const result = await createCounterSale(
        {
          MaSuatChieu: 'showtime-1',
          DanhSachMaGheSuatChieu: ['seat-b', 'seat-a'],
          PhuongThucThanhToan: 'PAYOS',
          TenKhachHang: 'Nguyen Van A',
        },
        'admin-1',
      );

      expect(result.TongTien).toBe(225000);
      expect(result.ThoiGianHetHan).toBeInstanceOf(Date);
      expect(result.QRPayload).toBeNull();
      expect(result.DanhSachGhe).toEqual([
        { TenGhe: 'A1', GiaVe: 75000 },
        { TenGhe: 'A2–A3', GiaVe: 150000 },
      ]);

      expect(mockTx.phieuDatVe.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          TongTien: new Prisma.Decimal(225000),
          TrangThai: 'CHO_THANH_TOAN',
          HetHanLuc: result.ThoiGianHetHan,
        }),
      });
      expect(mockTx.giaoDich.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          SoTien: new Prisma.Decimal(225000),
          TrangThai: 'CHO_XU_LY',
          HetHanLuc: result.ThoiGianHetHan,
        }),
      });
    });

    it('keeps HetHanLuc null and generates QRPayload for TIEN_MAT counter sales', async () => {
      const futureDate = toCinemaWallClockDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'showtime-1',
        NgayChieu: futureDate,
        GioChieu: futureDate,
        KhaDung: true,
      });

      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            MaGheSuatChieu: 'seat-a',
            TrangThai: 'TRONG',
            GiaVe: new Prisma.Decimal(70000),
            Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 },
          },
        ]);
      mockTx.phieuDatVe.findMany.mockResolvedValueOnce([]);
      mockTx.$queryRaw.mockResolvedValue([{ MaGheSuatChieu: 'seat-a' }]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 1 });
      mockTx.phieuDatVe.create.mockResolvedValue({
        MaPhieuDat: 'booking-cash',
        TrangThai: 'DA_THANH_TOAN',
      });
      mockTx.chiTietDatVe.createMany.mockResolvedValue({ count: 1 });
      mockTx.giaoDich.create.mockResolvedValue({
        MaGiaoDich: 'tx-cash',
        PhuongThuc: 'TIEN_MAT',
      });

      const result = await createCounterSale(
        {
          MaSuatChieu: 'showtime-1',
          DanhSachMaGheSuatChieu: ['seat-a'],
          PhuongThucThanhToan: 'TIEN_MAT',
        },
        'admin-1',
      );

      expect(result.TongTien).toBe(70000);
      expect(result.ThoiGianHetHan).toBeNull();
      expect(result.QRPayload).toBe('QR_booking-cash');
      expect(mockOperationalSettingsGet).not.toHaveBeenCalled();
      expect(mockTx.phieuDatVe.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          TrangThai: 'DA_THANH_TOAN',
          HetHanLuc: null,
        }),
      });
      expect(mockTx.giaoDich.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          TrangThai: 'THANH_CONG',
          HetHanLuc: null,
        }),
      });
    });
  });
});
