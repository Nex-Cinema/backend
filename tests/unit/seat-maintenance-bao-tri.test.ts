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
  countSoldTickets: jest.fn(),
  findGheSuatChieusByShowtime: jest.fn(),
  findShowtimeForSeatMap: mockFindShowtimeForSeatMap,
}));

import { BadRequestError } from '../../src/utils/errors';
import { toggleSeatMaintenanceSchema } from '../../src/modules/showtime/core/suatchieu.validator';
import {
  getSeatMap,
  toggleSeatMaintenanceService,
} from '../../src/modules/showtime/core/suatchieu.service';
import { holdSeats } from '../../src/modules/showtime/core/ghesuatchieu.repository';
import { validateNoSingleSeatGap } from '../../src/modules/booking/reservation/seatGap';

describe('Seat Maintenance (BAO_TRI / Blocked) unit tests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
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
    it('returns BAO_TRI for showtime-locked seats and room-level disabled seats without GheSuatChieu rows', async () => {
      const loaiGhe = { MaLoaiGhe: 'lg-1', TenLoaiGhe: 'Thường', PhuThu: new Prisma.Decimal(0) };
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
          SoDoGhe: { MaSoDo: 'sd-1', SoHang: 1, SoCot: 3, CauTruc: null },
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
          ],
        },
        GheSuatChieus: [
          {
            MaGheSuatChieu: 'gsc-1',
            MaGhe: 'g-1',
            TrangThai: TrangThaiGheSuatChieu.TRONG,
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
        ],
      });

      const seatMap = await getSeatMap('show-1');

      expect(seatMap.Ghe.map((s) => ({ TenGhe: s.TenGhe, TrangThai: s.TrangThai, id: s.MaGheSuatChieu }))).toEqual([
        { TenGhe: 'A1', TrangThai: 'TRONG', id: 'gsc-1' },
        { TenGhe: 'A2', TrangThai: 'BAO_TRI', id: 'gsc-2' },
        { TenGhe: 'A3', TrangThai: 'BAO_TRI', id: null },
      ]);
    });
  });

  describe('toggleSeatMaintenanceService', () => {
    it('locks TRONG seats to BAO_TRI and rejects locking DANG_GIU/DA_DAT seats', async () => {
      mockPrisma.suatChieu.findFirst.mockResolvedValue({ MaSuatChieu: 'show-1', KhaDung: true });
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
    });

    it('unlocks BAO_TRI back to TRONG and blocks unlocking when room-level Ghe.KhaDung is false', async () => {
      mockPrisma.suatChieu.findFirst.mockResolvedValue({ MaSuatChieu: 'show-1', KhaDung: true });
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
      ).toThrow('B4');
    });
  });
});
