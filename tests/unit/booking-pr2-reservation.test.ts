import { Prisma, TrangThaiGheSuatChieu } from '@prisma/client';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';

const mockTx = {
  $queryRaw: jest.fn(),
  suatChieu: {
    findUnique: jest.fn(),
  },
  gheSuatChieu: {
    findMany: jest.fn(),
    updateMany: jest.fn(),
  },
  phieuDatVe: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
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
  phieuDatVe: {
    findFirst: jest.fn(),
  },
};

const mockOperationalSettingsGet = jest.fn();
const mockFindCustomerByAccountId = jest.fn();
const mockHoldSeats = jest.fn();
const mockCancelHeldSeats = jest.fn();
const mockReleaseExpiredHolds = jest.fn();
const mockLockSeatsForUpdate = jest.fn();
const mockIsProduction = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/config/env', () => ({
  env: {
    isProduction: mockIsProduction,
  },
}));

jest.mock('../../src/modules/operational-settings', () => ({
  operationalSettings: {
    get: mockOperationalSettingsGet,
  },
}));

jest.mock('../../src/modules/identity', () => ({
  identityQueries: {
    findCustomerByAccountId: mockFindCustomerByAccountId,
  },
}));

jest.mock('../../src/modules/showtime', () => ({
  seatHoldOperations: {
    holdSeats: mockHoldSeats,
    cancelHeldSeats: mockCancelHeldSeats,
    releaseExpiredHolds: mockReleaseExpiredHolds,
    lockSeatsForUpdate: mockLockSeatsForUpdate,
  },
}));

jest.mock('../../src/middlewares/auth.middleware', () => ({
  authMiddleware: jest.fn((_req: unknown, _res: unknown, next: () => void) => next()),
}));

jest.mock('../../src/middlewares/role.middleware', () => ({
  requireRoles: jest.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
}));

import type { NextFunction, Request, Response } from 'express';
import { BadRequestError, ConflictError, ForbiddenError } from '../../src/utils/errors';
import { MAX_SEATS_PER_BOOKING } from '../../src/shared/booking.constants';
import {
  realPaymentSchema,
  seatHoldSchema,
} from '../../src/modules/booking/reservation/datve.validator';
import { rejectInProduction } from '../../src/modules/booking/reservation/datve.routes';
import * as datVeController from '../../src/modules/booking/reservation/datve.controller';
import {
  type RowSeatSnapshot,
  validateNoSingleSeatGap,
} from '../../src/modules/booking/reservation/seatGap';
import {
  giuGhe,
  huyGiuGhe,
  huyPhieuDatVe,
  thanhToan,
} from '../../src/modules/booking/reservation/datve.service';

const makeRowSeats = (
  cols: Array<{
    col: number;
    width?: number;
    status?: TrangThaiGheSuatChieu;
    holder?: string | null;
    available?: boolean;
  }>,
  now: Date,
): RowSeatSnapshot[] =>
  cols.map((c) => ({
    maGheSuatChieu: `B${c.col}`,
    viTriDay: 'B',
    viTriCot: c.col,
    doRongCot: c.width ?? 1,
    khaDung: c.available ?? true,
    trangThai: c.status ?? 'TRONG',
    maTaiKhoanGiu: c.holder ?? null,
    thoiGianGiuGhe: c.status === 'DANG_GIU' ? new Date(now.getTime() + 60_000) : null,
  }));

describe('PR B2 unit tests: validators, Seat Gap Rule, idempotency, and cancellation sync', () => {
  const now = new Date('2026-12-22T10:00:00.000Z');
  const futureShowtime = toCinemaWallClockDate(new Date(Date.now() + 3 * 60 * 60 * 1000));

  beforeEach(() => {
    mockIsProduction.mockReturnValue(false);
    mockPrisma.$transaction.mockImplementation(
      async (callback: (tx: typeof mockTx) => Promise<unknown>) => callback(mockTx),
    );
    mockReleaseExpiredHolds.mockResolvedValue({ count: 0 });
    mockLockSeatsForUpdate.mockImplementation(async (_tx, ids: string[]) => [...ids].sort());
    mockOperationalSettingsGet.mockResolvedValue({ ThoiGianGiuGhePhut: 10 });
    mockFindCustomerByAccountId.mockResolvedValue({ MaKhachHang: 'cust-1' });
    mockTx.suatChieu.findUnique.mockResolvedValue({
      MaSuatChieu: 'sc-1',
      KhaDung: true,
      NgayChieu: futureShowtime,
      GioChieu: futureShowtime,
    });
    mockTx.$queryRaw.mockResolvedValue([
      {
        MaSuatChieu: 'sc-1',
        KhaDung: true,
        NgayChieu: futureShowtime,
        GioChieu: futureShowtime,
      },
    ]);
  });

  describe('datve.validator', () => {
    const validUuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

    it('rejects more than MAX_SEATS_PER_BOOKING (8) seats and rejects TIEN_MAT in realPaymentSchema', () => {
      const nineSeats = Array.from({ length: MAX_SEATS_PER_BOOKING + 1 }, (_, i) =>
        `00000000-0000-4000-8000-00000000001${i}`,
      );

      expect(
        seatHoldSchema.safeParse({
          MaSuatChieu: validUuid(1),
          DanhSachMaGheSuatChieu: nineSeats,
        }).success,
      ).toBe(false);

      expect(
        realPaymentSchema.safeParse({
          MaSuatChieu: validUuid(1),
          DanhSachMaGheSuatChieu: [validUuid(2)],
          PhuongThucThanhToan: 'TIEN_MAT',
        }).success,
      ).toBe(false);

      expect(
        realPaymentSchema.safeParse({
          MaSuatChieu: validUuid(1),
          DanhSachMaGheSuatChieu: [validUuid(2)],
          PhuongThucThanhToan: 'PAYOS',
        }).success,
      ).toBe(true);
    });
  });

  describe('Seat Gap Rule (validateNoSingleSeatGap)', () => {
    it('blocks selecting B2 when B1 and B3..B5 are empty (leaves B1 orphaned at left edge)', () => {
      const row = makeRowSeats(
        [{ col: 1 }, { col: 2 }, { col: 3 }, { col: 4 }, { col: 5 }],
        now,
      );

      expect(() =>
        validateNoSingleSeatGap(row, {
          selectedSeatIds: ['B2'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).toThrow('ghế lẻ B1 sát mép hàng');
    });

    it('blocks selecting [B1, B3] leaving B2 orphaned in the middle', () => {
      const row = makeRowSeats(
        [{ col: 1 }, { col: 2 }, { col: 3 }, { col: 4 }, { col: 5 }],
        now,
      );

      expect(() =>
        validateNoSingleSeatGap(row, {
          selectedSeatIds: ['B1', 'B3'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).toThrow('ghế lẻ B2 ở giữa');
    });

    it('blocks selecting B4 when B5 is empty at right edge', () => {
      const row = makeRowSeats(
        [{ col: 1 }, { col: 2 }, { col: 3 }, { col: 4 }, { col: 5 }],
        now,
      );

      expect(() =>
        validateNoSingleSeatGap(row, {
          selectedSeatIds: ['B4'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).toThrow('ghế lẻ B5 sát mép hàng');
    });

    it('blocks selecting B3 when B1 is already DA_DAT leaving B2 orphaned between them', () => {
      const row = makeRowSeats(
        [
          { col: 1, status: 'DA_DAT' },
          { col: 2 },
          { col: 3 },
          { col: 4 },
        ],
        now,
      );

      expect(() =>
        validateNoSingleSeatGap(row, {
          selectedSeatIds: ['B3'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).toThrow(BadRequestError);
    });

    it('allows selecting across an aisle (missing column) or next to a blocked maintenance seat', () => {
      const rowWithAisle = makeRowSeats(
        [{ col: 1 }, { col: 2 }, { col: 4 }, { col: 5 }],
        now,
      );
      expect(() =>
        validateNoSingleSeatGap(rowWithAisle, {
          selectedSeatIds: ['B1', 'B2'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();

      const rowWithBlocked = makeRowSeats(
        [
          { col: 1 },
          { col: 2, available: false },
          { col: 3 },
          { col: 4 },
        ],
        now,
      );
      expect(() =>
        validateNoSingleSeatGap(rowWithBlocked, {
          selectedSeatIds: ['B3', 'B4'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();
    });

    it('allows leaving an empty couple seat (DoRongCot = 2) and allows filling a pre-existing 1-seat gap', () => {
      const coupleRow = makeRowSeats(
        [
          { col: 1, width: 2 },
          { col: 3, width: 2 },
          { col: 5, width: 2 },
        ],
        now,
      );
      expect(() =>
        validateNoSingleSeatGap(coupleRow, {
          selectedSeatIds: ['B3'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();

      const orphanFillRow = makeRowSeats(
        [
          { col: 1, status: 'DA_DAT' },
          { col: 2 },
          { col: 3, status: 'DA_DAT' },
          { col: 4 },
          { col: 5 },
        ],
        now,
      );
      expect(() =>
        validateNoSingleSeatGap(orphanFillRow, {
          selectedSeatIds: ['B4', 'B5'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();
    });

    it('rejects checkout of [B1, B3] when B2 is held by same user but omitted from checkout', () => {
      const row = makeRowSeats(
        [
          { col: 1, status: 'DANG_GIU', holder: 'acc-1' },
          { col: 2, status: 'DANG_GIU', holder: 'acc-1' },
          { col: 3, status: 'DANG_GIU', holder: 'acc-1' },
          { col: 4 },
        ],
        now,
      );

      expect(() =>
        validateNoSingleSeatGap(row, {
          selectedSeatIds: ['B1', 'B3'],
          maTaiKhoan: 'acc-1',
          now,
          treatOtherOwnHoldsAsAvailable: true,
        }),
      ).toThrow(BadRequestError);
    });

    it('allows selecting 1 seat when a pocket has exactly 2 adjacent normal seats (middle or edge)', () => {
      const middlePocket = makeRowSeats(
        [
          { col: 1, status: 'DA_DAT' },
          { col: 2 },
          { col: 3 },
          { col: 4, status: 'DA_DAT' },
        ],
        now,
      );
      expect(() =>
        validateNoSingleSeatGap(middlePocket, {
          selectedSeatIds: ['B2'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();
      expect(() =>
        validateNoSingleSeatGap(middlePocket, {
          selectedSeatIds: ['B3'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();

      const edgePocket = makeRowSeats(
        [
          { col: 1 },
          { col: 2 },
          { col: 3, status: 'DA_DAT' },
        ],
        now,
      );
      expect(() =>
        validateNoSingleSeatGap(edgePocket, {
          selectedSeatIds: ['B2'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();
    });

    it('still blocks selecting the middle seat of a 3-seat pocket', () => {
      const threeSeatPocket = makeRowSeats(
        [
          { col: 1, status: 'DA_DAT' },
          { col: 2 },
          { col: 3 },
          { col: 4 },
          { col: 5, status: 'DA_DAT' },
        ],
        now,
      );
      expect(() =>
        validateNoSingleSeatGap(threeSeatPocket, {
          selectedSeatIds: ['B3'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).toThrow(BadRequestError);
      expect(() =>
        validateNoSingleSeatGap(threeSeatPocket, {
          selectedSeatIds: ['B2'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).not.toThrow();
    });

    it('does not treat a mixed single + couple 2-unit pocket as a 2-single-seat exception', () => {
      const mixedPocket = makeRowSeats(
        [
          { col: 1, status: 'DA_DAT' },
          { col: 2, width: 1 },
          { col: 3, width: 2 },
          { col: 5, status: 'DA_DAT' },
        ],
        now,
      );
      expect(() =>
        validateNoSingleSeatGap(mixedPocket, {
          selectedSeatIds: ['B3'],
          maTaiKhoan: 'acc-1',
          now,
        }),
      ).toThrow(BadRequestError);
    });
  });

  describe('giuGhe & huyGiuGhe', () => {
    it('giuGhe rejects couple seat selections whose total capacity exceeds MAX_SEATS_PER_BOOKING', async () => {
      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: futureShowtime,
        GioChieu: futureShowtime,
        KhaDung: true,
      });

      const coupleSeats = [1, 3, 5, 7, 9].map((col, idx) => ({
        MaGheSuatChieu: `E${idx + 1}`,
        Ghe: { ViTriDay: 'E', ViTriCot: col, DoRongCot: 2, SucChua: 2 },
      }));
      const coupleSnapshots = coupleSeats.map((seat) => ({
        MaGheSuatChieu: seat.MaGheSuatChieu,
        KhaDung: true,
        TrangThai: 'TRONG',
        MaTaiKhoanGiu: null,
        ThoiGianGiuGhe: null,
        Ghe: {
          ...seat.Ghe,
          KhaDung: true,
          LoaiGhe: { KhaDung: true },
        },
      }));

      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce(coupleSeats)
        .mockResolvedValueOnce(coupleSeats)
        .mockResolvedValueOnce(coupleSnapshots);

      await expect(
        giuGhe('show-1', coupleSeats.map((s) => s.MaGheSuatChieu), 'acc-1'),
      ).rejects.toThrow(`tối đa ${MAX_SEATS_PER_BOOKING} chỗ ngồi`);
      expect(mockHoldSeats).not.toHaveBeenCalled();
    });
    it('giuGhe enforces Seat Gap Rule before calling holdSeats and locks only neighborhood seats', async () => {
      mockPrisma.suatChieu.findFirst.mockResolvedValue({
        MaSuatChieu: 'show-1',
        NgayChieu: futureShowtime,
        GioChieu: futureShowtime,
        KhaDung: true,
      });

      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([
          { MaGheSuatChieu: 'B2', Ghe: { ViTriDay: 'B', ViTriCot: 2, DoRongCot: 1 } },
        ])
        .mockResolvedValueOnce([
          { MaGheSuatChieu: 'B1', Ghe: { ViTriDay: 'B', ViTriCot: 1, DoRongCot: 1 } },
          { MaGheSuatChieu: 'B2', Ghe: { ViTriDay: 'B', ViTriCot: 2, DoRongCot: 1 } },
          { MaGheSuatChieu: 'B3', Ghe: { ViTriDay: 'B', ViTriCot: 3, DoRongCot: 1 } },
          { MaGheSuatChieu: 'B10', Ghe: { ViTriDay: 'B', ViTriCot: 10, DoRongCot: 1 } },
        ])
        .mockResolvedValueOnce([
          {
            MaGheSuatChieu: 'B1',
            KhaDung: true,
            TrangThai: 'TRONG',
            MaTaiKhoanGiu: null,
            ThoiGianGiuGhe: null,
            Ghe: { ViTriDay: 'B', ViTriCot: 1, DoRongCot: 1 },
          },
          {
            MaGheSuatChieu: 'B2',
            KhaDung: true,
            TrangThai: 'TRONG',
            MaTaiKhoanGiu: null,
            ThoiGianGiuGhe: null,
            Ghe: { ViTriDay: 'B', ViTriCot: 2, DoRongCot: 1 },
          },
          {
            MaGheSuatChieu: 'B3',
            KhaDung: true,
            TrangThai: 'TRONG',
            MaTaiKhoanGiu: null,
            ThoiGianGiuGhe: null,
            Ghe: { ViTriDay: 'B', ViTriCot: 3, DoRongCot: 1 },
          },
        ]);

      await expect(giuGhe('show-1', ['B2'], 'acc-1')).rejects.toThrow(BadRequestError);
      expect(mockReleaseExpiredHolds).toHaveBeenCalledWith(expect.any(Date), 'show-1');
      expect(mockLockSeatsForUpdate).toHaveBeenCalledWith(mockTx, ['B1', 'B2', 'B3'], 'show-1');
      expect(mockHoldSeats).not.toHaveBeenCalled();
    });

    it('huyGiuGhe releases expired holds before tx and cancels linked CHO_THANH_TOAN booking before releasing seats', async () => {
      mockTx.phieuDatVe.findMany.mockResolvedValue([{ MaPhieuDat: 'booking-1' }]);
      mockTx.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });
      mockTx.giaoDich.updateMany.mockResolvedValue({ count: 1 });
      mockCancelHeldSeats.mockResolvedValue(undefined);
      mockTx.gheSuatChieu.findMany.mockResolvedValue([
        { MaGheSuatChieu: 'seat-1', TrangThai: 'TRONG' },
      ]);

      const result = await huyGiuGhe('show-1', ['seat-1'], 'acc-1');

      expect(mockReleaseExpiredHolds).toHaveBeenCalledWith(expect.any(Date), 'show-1');
      expect(mockTx.phieuDatVe.updateMany).toHaveBeenCalledWith({
        where: { MaPhieuDat: { in: ['booking-1'] }, TrangThai: 'CHO_THANH_TOAN' },
        data: { TrangThai: 'DA_HUY' },
      });
      expect(mockTx.giaoDich.updateMany).toHaveBeenCalledWith({
        where: { MaPhieuDat: { in: ['booking-1'] }, TrangThai: 'CHO_XU_LY' },
        data: { TrangThai: 'THAT_BAI' },
      });
      expect(mockCancelHeldSeats).toHaveBeenCalledWith(mockTx, 'show-1', 'acc-1', ['seat-1']);
      expect(result.DanhSachGhe).toEqual([{ MaGheSuatChieu: 'seat-1', TrangThai: 'TRONG' }]);
    });
  });

  describe('thanhToan idempotency, conflict, and GiaVe pricing', () => {
    const existingPendingBooking = (seatIds: string[], method: 'PAYOS' | 'VNPAY' = 'PAYOS') => ({
      MaPhieuDat: 'booking-existing',
      MaKhachHang: 'cust-1',
      TongTien: new Prisma.Decimal(140000),
      TrangThai: 'CHO_THANH_TOAN',
      HetHanLuc: new Date(Date.now() + 5 * 60 * 1000),
      NgayTao: new Date(),
      ChiTietDatVes: seatIds.map((id, idx) => ({
        MaGheSuatChieu: id,
        GiaVe: new Prisma.Decimal(70000),
        GheSuatChieu: {
          MaSuatChieu: 'show-1',
          Ghe: { ViTriDay: 'A', ViTriCot: idx + 1, DoRongCot: 1 },
        },
      })),
      GiaoDichs: [
        {
          MaGiaoDich: 'tx-existing',
          PhuongThuc: method,
          TrangThai: 'CHO_XU_LY',
        },
      ],
    });

    it('reuses existing CHO_THANH_TOAN booking when Idempotency-Key matches', async () => {
      mockTx.phieuDatVe.findUnique
        .mockResolvedValueOnce({ MaPhieuDat: 'booking-existing' })
        .mockResolvedValueOnce(existingPendingBooking(['seat-1', 'seat-2']));

      const res = await thanhToan('show-1', ['seat-2', 'seat-1'], 'PAYOS', 'acc-1', 'idem-1');

      expect(res.data.MaPhieuDat).toBe('booking-existing');
      expect(res.data.TongTien).toBe(140000);
      expect(mockTx.phieuDatVe.create).not.toHaveBeenCalled();
    });

    it('throws 409 ConflictError when active CHO_THANH_TOAN booking partially overlaps requested seats', async () => {
      mockTx.phieuDatVe.findMany
        .mockResolvedValueOnce([{ MaPhieuDat: 'booking-existing' }])
        .mockResolvedValueOnce([existingPendingBooking(['seat-1', 'seat-2'])]);

      await expect(
        thanhToan('show-1', ['seat-2', 'seat-3'], 'PAYOS', 'acc-1'),
      ).rejects.toThrow(ConflictError);
    });

    it('creates CHO_THANH_TOAN booking after locking khach_hang FOR UPDATE and locking only selected seats', async () => {
      mockTx.phieuDatVe.findMany.mockResolvedValueOnce([]);
      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([
          { MaGheSuatChieu: 'seat-1', Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 } },
          { MaGheSuatChieu: 'seat-2', Ghe: { ViTriDay: 'A', ViTriCot: 2, DoRongCot: 1 } },
        ])
        .mockResolvedValueOnce([
          {
            MaGheSuatChieu: 'seat-1',
            KhaDung: true,
            TrangThai: 'DANG_GIU',
            MaTaiKhoanGiu: 'acc-1',
            ThoiGianGiuGhe: new Date(Date.now() + 60_000),
            Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 },
          },
          {
            MaGheSuatChieu: 'seat-2',
            KhaDung: true,
            TrangThai: 'DANG_GIU',
            MaTaiKhoanGiu: 'acc-1',
            ThoiGianGiuGhe: new Date(Date.now() + 60_000),
            Ghe: { ViTriDay: 'A', ViTriCot: 2, DoRongCot: 1 },
          },
        ])
        .mockResolvedValueOnce([
          {
            MaGheSuatChieu: 'seat-1',
            GiaVe: new Prisma.Decimal(85000),
            Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 },
            SuatChieu: { KhaDung: true, NgayChieu: futureShowtime, GioChieu: futureShowtime },
          },
          {
            MaGheSuatChieu: 'seat-2',
            GiaVe: new Prisma.Decimal(85000),
            Ghe: { ViTriDay: 'A', ViTriCot: 2, DoRongCot: 1 },
            SuatChieu: { KhaDung: true, NgayChieu: futureShowtime, GioChieu: futureShowtime },
          },
        ]);

      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 2 });
      mockTx.phieuDatVe.create.mockResolvedValue({
        MaPhieuDat: 'booking-new',
        TongTien: new Prisma.Decimal(170000),
        TrangThai: 'CHO_THANH_TOAN',
        HetHanLuc: new Date(Date.now() + 10 * 60_000),
        NgayTao: new Date(),
      });
      mockTx.chiTietDatVe.createMany.mockResolvedValue({ count: 2 });
      mockTx.giaoDich.create.mockResolvedValue({ MaGiaoDich: 'tx-new' });

      const res = await thanhToan('show-1', ['seat-1', 'seat-2'], 'VNPAY', 'acc-1', 'idem-new');

      expect(mockReleaseExpiredHolds).toHaveBeenCalledWith(expect.any(Date), 'show-1');
      const firstRawSql = (mockTx.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');
      expect(firstRawSql).toContain('FROM khach_hang');
      expect(firstRawSql).toContain('FOR UPDATE');
      expect(mockLockSeatsForUpdate).toHaveBeenCalledWith(mockTx, ['seat-1', 'seat-2'], 'show-1');
      expect(res.data.MaPhieuDat).toBe('booking-new');
      expect(res.data.TongTien).toBe(170000);
      expect(res.data.HetHanLuc).toBeInstanceOf(Date);
      expect(mockTx.phieuDatVe.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          IdempotencyKey: 'idem-new',
          TongTien: new Prisma.Decimal(170000),
          TrangThai: 'CHO_THANH_TOAN',
        }),
      });
    });
  });

  describe('huyPhieuDatVe for CHO_THANH_TOAN', () => {
    it('fails pending GiaoDich and releases only DANG_GIU seats owned by the customer account', async () => {
      mockPrisma.phieuDatVe.findFirst.mockResolvedValue({
        MaPhieuDat: 'booking-1',
        TrangThai: 'CHO_THANH_TOAN',
        DaCheckIn: false,
        ChiTietDatVes: [
          {
            MaGheSuatChieu: 'seat-1',
            GheSuatChieu: {
              SuatChieu: { KhaDung: true, NgayChieu: futureShowtime, GioChieu: futureShowtime },
            },
          },
        ],
      });
      mockTx.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });
      mockTx.giaoDich.updateMany.mockResolvedValue({ count: 1 });
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 1 });

      const res = await huyPhieuDatVe('booking-1', undefined, 'acc-1');

      expect(res.success).toBe(true);
      expect(mockTx.giaoDich.updateMany).toHaveBeenCalledWith({
        where: { MaPhieuDat: 'booking-1', TrangThai: 'CHO_XU_LY' },
        data: { TrangThai: 'THAT_BAI' },
      });
      expect(mockTx.gheSuatChieu.updateMany).toHaveBeenCalledWith({
        where: {
          MaGheSuatChieu: { in: ['seat-1'] },
          TrangThai: 'DANG_GIU',
          MaTaiKhoanGiu: 'acc-1',
        },
        data: {
          TrangThai: 'TRONG',
          ThoiGianGiuGhe: null,
          MaTaiKhoanGiu: null,
        },
      });
    });
  });

  describe('production simulation guard, Idempotency-Key validation, and P2002 recovery', () => {
    it('blocks /thanh-toan-gia-lap with 403 ForbiddenError in production and allows in non-production', () => {
      const next = jest.fn() as jest.MockedFunction<NextFunction>;
      mockIsProduction.mockReturnValue(true);

      rejectInProduction({} as Request, {} as Response, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(ForbiddenError);

      next.mockClear();
      mockIsProduction.mockReturnValue(false);
      rejectInProduction({} as Request, {} as Response, next);
      expect(next).toHaveBeenCalledWith();
    });

    it('rejects Idempotency-Key longer than 100 chars in datVeController.thanhToan', async () => {
      const next = jest.fn() as jest.MockedFunction<NextFunction>;
      const req = {
        body: {
          MaSuatChieu: 'show-1',
          DanhSachMaGheSuatChieu: ['seat-1'],
          PhuongThucThanhToan: 'PAYOS',
        },
        user: { maTaiKhoan: 'acc-1' },
        header: jest.fn(() => 'k'.repeat(101)),
      } as unknown as Request;

      datVeController.thanhToan(req, {} as Response, next);
      await new Promise((resolve) => setImmediate(resolve));

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(BadRequestError);
    });

    it('normalizes whitespace-only idempotencyKey to null and recovers from concurrent P2002 insert', async () => {
      mockTx.phieuDatVe.findMany.mockResolvedValueOnce([]);
      mockTx.gheSuatChieu.findMany
        .mockResolvedValueOnce([
          { MaGheSuatChieu: 'seat-1', Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 } },
        ])
        .mockResolvedValueOnce([
          {
            MaGheSuatChieu: 'seat-1',
            KhaDung: true,
            TrangThai: 'DANG_GIU',
            MaTaiKhoanGiu: 'acc-1',
            ThoiGianGiuGhe: new Date(Date.now() + 60_000),
            Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 },
          },
        ])
        .mockResolvedValueOnce([
          {
            MaGheSuatChieu: 'seat-1',
            GiaVe: new Prisma.Decimal(80000),
            Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 },
            SuatChieu: { KhaDung: true, NgayChieu: futureShowtime, GioChieu: futureShowtime },
          },
        ]);
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 1 });
      mockTx.phieuDatVe.create.mockResolvedValue({
        MaPhieuDat: 'booking-blank',
        TongTien: new Prisma.Decimal(80000),
        TrangThai: 'CHO_THANH_TOAN',
        HetHanLuc: new Date(Date.now() + 10 * 60_000),
        NgayTao: new Date(),
      });
      mockTx.chiTietDatVe.createMany.mockResolvedValue({ count: 1 });
      mockTx.giaoDich.create.mockResolvedValue({ MaGiaoDich: 'tx-blank' });

      await thanhToan('show-1', ['seat-1'], 'PAYOS', 'acc-1', '   ');
      expect(mockTx.phieuDatVe.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ IdempotencyKey: null }),
      });

      const p2002Error = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
        code: 'P2002',
        clientVersion: '5.22.0',
      });
      mockPrisma.$transaction
        .mockRejectedValueOnce(p2002Error)
        .mockImplementationOnce(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx));

      mockTx.phieuDatVe.findUnique
        .mockResolvedValueOnce({ MaPhieuDat: 'booking-winner' })
        .mockResolvedValueOnce({
          MaPhieuDat: 'booking-winner',
          MaKhachHang: 'cust-1',
          TongTien: new Prisma.Decimal(80000),
          TrangThai: 'CHO_THANH_TOAN',
          HetHanLuc: new Date(Date.now() + 5 * 60_000),
          NgayTao: new Date(),
          ChiTietDatVes: [
            {
              MaGheSuatChieu: 'seat-1',
              GiaVe: new Prisma.Decimal(80000),
              GheSuatChieu: {
                MaSuatChieu: 'show-1',
                Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1 },
              },
            },
          ],
          GiaoDichs: [{ MaGiaoDich: 'tx-winner', PhuongThuc: 'PAYOS', TrangThai: 'CHO_XU_LY' }],
        });

      const recovered = await thanhToan('show-1', ['seat-1'], 'PAYOS', 'acc-1', 'race-key');
      expect(recovered.data.MaPhieuDat).toBe('booking-winner');
    });
  });
});
