import { Prisma, TrangThaiGheSuatChieu } from '@prisma/client';

const mockTx = {
  $queryRaw: jest.fn(),
  gheSuatChieu: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  phieuDatVe: {
    findMany: jest.fn(),
    updateMany: jest.fn(),
  },
  giaoDich: {
    updateMany: jest.fn(),
  },
};

const mockPrisma = {
  $transaction: jest.fn(),
  suatChieu: {
    findFirst: jest.fn(),
  },
};

const mockFindShowtimeForSeatMap = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/modules/showtime/core/suatchieu.repository', () => ({
  findSuatChieus: jest.fn(),
  findSuatChieuById: jest.fn(),
  findOverlappingShowtimes: jest.fn(),
  lockRoomsForSchedulingTx: jest.fn(),
  countTicketHistoryForShowtime: jest.fn(),
  countActiveBookingsOrHoldsForShowtime: jest.fn(),
  countSoldTickets: jest.fn(),
  findGheSuatChieusByShowtime: jest.fn(),
  findShowtimeForSeatMap: mockFindShowtimeForSeatMap,
}));

jest.mock('../../src/modules/operational-settings', () => ({
  operationalSettings: {
    get: jest.fn(),
  },
}));

import type { NextFunction, Request, Response } from 'express';
import { BadRequestError } from '../../src/utils/errors';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';
import { operationalSettings } from '../../src/modules/operational-settings';
import { toggleSeatMaintenanceSchema } from '../../src/modules/showtime/core/suatchieu.validator';
import showtimeAdminRouter from '../../src/modules/showtime/core/suatchieu.admin.routes';
import * as showtimeController from '../../src/modules/showtime/core/suatchieu.controller';
import {
  getSeatMap,
  toggleSeatMaintenanceService,
} from '../../src/modules/showtime/core/suatchieu.service';
import { holdSeats } from '../../src/modules/showtime/core/ghesuatchieu.repository';
import { validateNoSingleSeatGap } from '../../src/modules/booking/reservation/seatGap';
import { createCounterSale } from '../../src/modules/booking/counter-sale/counterSale.service';

describe('Seat Maintenance (BAO_TRI / Blocked) unit tests', () => {
  const futureShowtime = toCinemaWallClockDate(new Date(Date.now() + 3 * 60 * 60 * 1000));

  beforeEach(() => {
    jest.clearAllMocks();
    (operationalSettings.get as jest.Mock).mockResolvedValue({ ThoiGianGiuGhePhut: 10 });
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockTx) => Promise<unknown>) =>
      cb(mockTx),
    );
    mockTx.gheSuatChieu.findMany.mockResolvedValue([]);
    mockTx.phieuDatVe.findMany.mockResolvedValue([]);
    mockTx.$queryRaw.mockResolvedValue([]);
  });

  describe('toggleSeatMaintenanceSchema', () => {
    it('rejects duplicate seat IDs or missing BaoTri boolean', () => {
      const id = '11111111-1111-4111-8111-111111111111';
      expect(
        toggleSeatMaintenanceSchema.safeParse({ DanhSachMaGheSuatChieu: [id, id], BaoTri: true })
          .success,
      ).toBe(false);
      expect(
        toggleSeatMaintenanceSchema.safeParse({ DanhSachMaGheSuatChieu: [id] }).success,
      ).toBe(false);
      expect(
        toggleSeatMaintenanceSchema.safeParse({ DanhSachMaGheSuatChieu: [id], BaoTri: true })
          .success,
      ).toBe(true);
    });
  });

  describe('getSeatMap BAO_TRI mapping', () => {
    it('returns BAO_TRI for showtime-locked/room-disabled/seat-type-disabled seats and uses gsc.GiaVe as Single Source of Truth', async () => {
      const loaiGhe = { MaLoaiGhe: 'lg-1', TenLoaiGhe: 'Thường', PhuThu: new Prisma.Decimal(0), KhaDung: true };
      const disabledLoaiGhe = { MaLoaiGhe: 'lg-2', TenLoaiGhe: 'VIP cũ', PhuThu: new Prisma.Decimal(10000), KhaDung: false };
      mockFindShowtimeForSeatMap.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: new Date('2026-12-25T00:00:00Z'),
        GioChieu: new Date('1970-01-01T10:00:00Z'),
        GiaVeGoc: new Prisma.Decimal(50000),
        Phim: { MaPhim: 'm-1', TenPhim: 'Film', ThoiLuong: 120, GioiHanTuoi: 'P' },
        LoaiNgay: { PhuThu: new Prisma.Decimal(0) },
        PhongChieu: {
          MaPhong: 'room-1',
          TenPhong: 'Room 1',
          LoaiPhong: { MaLoaiPhong: 'lp-1', TenLoaiPhong: '2D', PhuThu: new Prisma.Decimal(0) },
          SoDoGhe: { MaSoDo: 'sd-1', SoHang: 1, SoCot: 4, CauTruc: null },
          Ghes: [
            {
              MaGhe: 'g-1',
              ViTriDay: 'A',
              ViTriCot: 1,
              DoRongCot: 1,
              SucChua: 1,
              MaLoaiGhe: 'lg-1',
              KhaDung: true,
              LoaiGhe: loaiGhe,
            },
            {
              MaGhe: 'g-2',
              ViTriDay: 'A',
              ViTriCot: 2,
              DoRongCot: 1,
              SucChua: 1,
              MaLoaiGhe: 'lg-1',
              KhaDung: true,
              LoaiGhe: loaiGhe,
            },
            {
              MaGhe: 'g-3',
              ViTriDay: 'A',
              ViTriCot: 3,
              DoRongCot: 1,
              SucChua: 1,
              MaLoaiGhe: 'lg-1',
              KhaDung: false,
              LoaiGhe: loaiGhe,
            },
            {
              MaGhe: 'g-4',
              ViTriDay: 'A',
              ViTriCot: 4,
              DoRongCot: 1,
              SucChua: 1,
              MaLoaiGhe: 'lg-2',
              KhaDung: true,
              LoaiGhe: disabledLoaiGhe,
            },
          ],
        },
        GheSuatChieus: [
          {
            MaGheSuatChieu: 'gsc-1',
            MaGhe: 'g-1',
            TrangThai: TrangThaiGheSuatChieu.TRONG,
            GiaVe: new Prisma.Decimal(75000),
            KhaDung: true,
            ThoiGianGiuGhe: null,
            Ghe: {
              ViTriDay: 'A',
              ViTriCot: 1,
              DoRongCot: 1,
              SucChua: 1,
              MaLoaiGhe: 'lg-1',
              KhaDung: true,
              LoaiGhe: loaiGhe,
            },
          },
          {
            MaGheSuatChieu: 'gsc-2',
            MaGhe: 'g-2',
            TrangThai: TrangThaiGheSuatChieu.BAO_TRI,
            GiaVe: new Prisma.Decimal(75000),
            KhaDung: true,
            ThoiGianGiuGhe: null,
            Ghe: {
              ViTriDay: 'A',
              ViTriCot: 2,
              DoRongCot: 1,
              SucChua: 1,
              MaLoaiGhe: 'lg-1',
              KhaDung: true,
              LoaiGhe: loaiGhe,
            },
          },
          {
            MaGheSuatChieu: 'gsc-4',
            MaGhe: 'g-4',
            TrangThai: TrangThaiGheSuatChieu.TRONG,
            GiaVe: new Prisma.Decimal(85000),
            KhaDung: true,
            ThoiGianGiuGhe: null,
            Ghe: {
              ViTriDay: 'A',
              ViTriCot: 4,
              DoRongCot: 1,
              SucChua: 1,
              MaLoaiGhe: 'lg-2',
              KhaDung: true,
              LoaiGhe: disabledLoaiGhe,
            },
          },
        ],
      });

      const seatMap = await getSeatMap('show-1');

      expect(seatMap.ThoiGianGiuGhePhut).toBe(10);
      expect(
        seatMap.Ghe.map((s) => ({
          TenGhe: s.TenGhe,
          TrangThai: s.TrangThai,
          id: s.MaGheSuatChieu,
          Gia: s.GiaVeTinhToan,
        })),
      ).toEqual([
        { TenGhe: 'A1', TrangThai: 'TRONG', id: 'gsc-1', Gia: 75000 },
        { TenGhe: 'A2', TrangThai: 'BAO_TRI', id: 'gsc-2', Gia: 75000 },
        { TenGhe: 'A3', TrangThai: 'BAO_TRI', id: null, Gia: 50000 },
        { TenGhe: 'A4', TrangThai: 'BAO_TRI', id: 'gsc-4', Gia: 85000 },
      ]);
    });
  });

  describe('toggleSeatMaintenanceService', () => {
    it('locks TRONG seats to BAO_TRI and rejects locking DANG_GIU/DA_DAT or started showtimes', async () => {
      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: futureShowtime,
        GioChieu: futureShowtime,
        KhaDung: true,
      });
      mockTx.$queryRaw.mockResolvedValue([{ MaGheSuatChieu: 'gsc-1' }]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ MaGheSuatChieu: 'gsc-1', TrangThai: 'BAO_TRI' }]);

      const locked = await toggleSeatMaintenanceService('show-1', {
        DanhSachMaGheSuatChieu: ['gsc-1'],
        BaoTri: true,
      });
      expect(locked.DanhSachGhe).toEqual([{ MaGheSuatChieu: 'gsc-1', TrangThai: 'BAO_TRI' }]);

      mockTx.gheSuatChieu.findMany.mockResolvedValueOnce([]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        toggleSeatMaintenanceService('show-1', {
          DanhSachMaGheSuatChieu: ['gsc-1'],
          BaoTri: true,
        }),
      ).rejects.toThrow(BadRequestError);

      const pastShowtime = toCinemaWallClockDate(new Date(Date.now() - 60 * 60 * 1000));
      mockPrisma.suatChieu.findFirst.mockResolvedValueOnce({
        MaSuatChieu: 'show-past',
        NgayChieu: pastShowtime,
        GioChieu: pastShowtime,
        KhaDung: true,
      });
      await expect(
        toggleSeatMaintenanceService('show-past', {
          DanhSachMaGheSuatChieu: ['gsc-1'],
          BaoTri: true,
        }),
      ).rejects.toThrow(BadRequestError);
    });

    it('unlocks BAO_TRI back to TRONG and blocks unlocking when room-level Ghe.KhaDung is false', async () => {
      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: futureShowtime,
        GioChieu: futureShowtime,
        KhaDung: true,
      });
      mockTx.$queryRaw.mockResolvedValue([{ MaGheSuatChieu: 'gsc-1' }]);
      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ MaGheSuatChieu: 'gsc-1', TrangThai: 'TRONG' }]);
      mockTx.gheSuatChieu.findFirst.mockResolvedValueOnce(null);
      mockTx.gheSuatChieu.updateMany.mockResolvedValueOnce({ count: 1 });

      const unlocked = await toggleSeatMaintenanceService('show-1', {
        DanhSachMaGheSuatChieu: ['gsc-1'],
        BaoTri: false,
      });
      expect(unlocked.DanhSachGhe).toEqual([{ MaGheSuatChieu: 'gsc-1', TrangThai: 'TRONG' }]);

      mockTx.gheSuatChieu.findMany.mockResolvedValueOnce([]);
      mockTx.gheSuatChieu.findFirst.mockResolvedValueOnce({ MaGheSuatChieu: 'gsc-1' });

      await expect(
        toggleSeatMaintenanceService('show-1', {
          DanhSachMaGheSuatChieu: ['gsc-1'],
          BaoTri: false,
        }),
      ).rejects.toThrow(BadRequestError);
    });
  });

  describe('booking & Seat Gap safety with BAO_TRI', () => {
    it('prevents holdSeats from claiming BAO_TRI or room-disabled seats and splits Seat Gap segments at BAO_TRI', async () => {
      mockTx.$queryRaw.mockResolvedValue([{ MaGheSuatChieu: 'gsc-bao-tri' }]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        holdSeats(
          mockTx as unknown as Prisma.TransactionClient,
          'show-1',
          'acc-1',
          ['gsc-bao-tri'],
          new Date(Date.now() + 60_000),
          new Date(),
        ),
      ).rejects.toThrow(BadRequestError);

      const now = new Date('2026-12-22T10:00:00.000Z');
      const rowWithMaintenance = [
        {
          maGheSuatChieu: 'B1',
          viTriDay: 'B',
          viTriCot: 1,
          doRongCot: 1,
          khaDung: true,
          trangThai: TrangThaiGheSuatChieu.TRONG,
          maTaiKhoanGiu: null,
          thoiGianGiuGhe: null,
        },
        {
          maGheSuatChieu: 'B2',
          viTriDay: 'B',
          viTriCot: 2,
          doRongCot: 1,
          khaDung: true,
          trangThai: TrangThaiGheSuatChieu.BAO_TRI,
          maTaiKhoanGiu: null,
          thoiGianGiuGhe: null,
        },
        {
          maGheSuatChieu: 'B3',
          viTriDay: 'B',
          viTriCot: 3,
          doRongCot: 1,
          khaDung: true,
          trangThai: TrangThaiGheSuatChieu.TRONG,
          maTaiKhoanGiu: null,
          thoiGianGiuGhe: null,
        },
        {
          maGheSuatChieu: 'B4',
          viTriDay: 'B',
          viTriCot: 4,
          doRongCot: 1,
          khaDung: true,
          trangThai: TrangThaiGheSuatChieu.TRONG,
          maTaiKhoanGiu: null,
          thoiGianGiuGhe: null,
        },
      ];

      expect(() =>
        validateNoSingleSeatGap(rowWithMaintenance, {
          selectedSeatIds: ['B1'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();

      expect(() =>
        validateNoSingleSeatGap(rowWithMaintenance, {
          selectedSeatIds: ['B3', 'B4'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();

      expect(() =>
        validateNoSingleSeatGap(rowWithMaintenance, {
          selectedSeatIds: ['B3'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();

      const rowWithThreeAfterMaintenance = [
        ...rowWithMaintenance,
        {
          maGheSuatChieu: 'B5',
          viTriDay: 'B',
          viTriCot: 5,
          doRongCot: 1,
          khaDung: true,
          trangThai: TrangThaiGheSuatChieu.TRONG,
          maTaiKhoanGiu: null,
          thoiGianGiuGhe: null,
        },
      ];

      expect(() =>
        validateNoSingleSeatGap(rowWithThreeAfterMaintenance, {
          selectedSeatIds: ['B4'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).toThrow('B3');
    });

    it('rejects BAO_TRI or room-disabled seats in createCounterSale', async () => {
      const futureDate = toCinemaWallClockDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: futureDate,
        GioChieu: futureDate,
        KhaDung: true,
      });
      mockTx.$queryRaw.mockResolvedValue([{ MaGheSuatChieu: 'gsc-bao-tri' }]);
      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([]) // releaseExpiredHolds candidate seats
        .mockResolvedValueOnce([
          {
            MaGheSuatChieu: 'gsc-bao-tri',
            TrangThai: TrangThaiGheSuatChieu.BAO_TRI,
            GiaVe: new Prisma.Decimal(80000),
            Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 },
          },
        ]);

      await expect(
        createCounterSale(
          {
            MaSuatChieu: 'show-1',
            DanhSachMaGheSuatChieu: ['gsc-bao-tri'],
            PhuongThucThanhToan: 'TIEN_MAT',
          },
          'admin-1',
        ),
      ).rejects.toThrow(BadRequestError);
    });
  });

  describe('existing GheSuatChieu with room-disabled Ghe, legacy unlock, and admin route/controller', () => {
    it('maps an existing GheSuatChieu with Ghe.KhaDung=false to BAO_TRI in getSeatMap', async () => {
      const loaiGhe = { MaLoaiGhe: 'lg-1', TenLoaiGhe: 'Thường', PhuThu: new Prisma.Decimal(0), KhaDung: true };
      mockFindShowtimeForSeatMap.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: new Date('2026-12-25T00:00:00Z'),
        GioChieu: new Date('1970-01-01T10:00:00Z'),
        GiaVeGoc: new Prisma.Decimal(50000),
        Phim: { MaPhim: 'm-1', TenPhim: 'Film', ThoiLuong: 120, GioiHanTuoi: 'P' },
        LoaiNgay: { PhuThu: new Prisma.Decimal(0) },
        PhongChieu: {
          MaPhong: 'room-1',
          TenPhong: 'Room 1',
          LoaiPhong: { MaLoaiPhong: 'lp-1', TenLoaiPhong: '2D', PhuThu: new Prisma.Decimal(0) },
          SoDoGhe: { MaSoDo: 'sd-1', SoHang: 1, SoCot: 1, CauTruc: null },
          Ghes: [],
        },
        GheSuatChieus: [
          {
            MaGheSuatChieu: 'gsc-1',
            MaGhe: 'g-1',
            TrangThai: TrangThaiGheSuatChieu.TRONG,
            GiaVe: new Prisma.Decimal(50000),
            KhaDung: true,
            ThoiGianGiuGhe: null,
            Ghe: {
              ViTriDay: 'A',
              ViTriCot: 1,
              DoRongCot: 1,
              SucChua: 1,
              MaLoaiGhe: 'lg-1',
              KhaDung: false,
              LoaiGhe: loaiGhe,
            },
          },
        ],
      });

      const seatMap = await getSeatMap('show-1');
      expect(seatMap.Ghe[0].TrangThai).toBe('BAO_TRI');
    });

    it('unlocks legacy TRONG seats with KhaDung=false when BaoTri=false', async () => {
      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: futureShowtime,
        GioChieu: futureShowtime,
        KhaDung: true,
      });
      mockTx.$queryRaw.mockResolvedValue([{ MaGheSuatChieu: 'gsc-legacy' }]);
      mockTx.gheSuatChieu.findFirst.mockResolvedValueOnce(null);
      mockTx.gheSuatChieu.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ MaGheSuatChieu: 'gsc-legacy', TrangThai: 'TRONG' }]);

      const unlocked = await toggleSeatMaintenanceService('show-1', {
        DanhSachMaGheSuatChieu: ['gsc-legacy'],
        BaoTri: false,
      });

      expect(unlocked.DanhSachGhe).toEqual([{ MaGheSuatChieu: 'gsc-legacy', TrangThai: 'TRONG' }]);
      expect(mockTx.gheSuatChieu.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [
              { TrangThai: TrangThaiGheSuatChieu.BAO_TRI },
              { TrangThai: TrangThaiGheSuatChieu.TRONG, KhaDung: false },
            ],
          }),
        }),
      );
    });

    it('registers PATCH /:maSuatChieu/ghe/bao-tri route and responds via capNhatBaoTriGheSuatChieu', async () => {
      const routeLayer = (showtimeAdminRouter.stack as Array<{ route?: { path: string; methods: Record<string, boolean> } }>)
        .find((layer) => layer.route?.path === '/:maSuatChieu/ghe/bao-tri');
      expect(routeLayer?.route?.methods.patch).toBe(true);

      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: futureShowtime,
        GioChieu: futureShowtime,
        KhaDung: true,
      });
      mockTx.$queryRaw.mockResolvedValue([{ MaGheSuatChieu: 'gsc-1' }]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ MaGheSuatChieu: 'gsc-1', TrangThai: 'BAO_TRI' }]);

      const status = jest.fn().mockReturnThis();
      const json = jest.fn();
      const next = jest.fn() as jest.MockedFunction<NextFunction>;
      const req = {
        params: { maSuatChieu: 'show-1' },
        body: { DanhSachMaGheSuatChieu: ['gsc-1'], BaoTri: true },
      } as unknown as Request;
      const res = { status, json } as unknown as Response;

      showtimeController.capNhatBaoTriGheSuatChieu(req, res, next);
      await new Promise((resolve) => setImmediate(resolve));

      expect(next).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: {
            MaSuatChieu: 'show-1',
            DanhSachGhe: [{ MaGheSuatChieu: 'gsc-1', TrangThai: 'BAO_TRI' }],
          },
        }),
      );
    });
  });
});
