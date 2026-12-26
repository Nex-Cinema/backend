import { Prisma } from '@prisma/client';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';

const mockTx = {
  $queryRaw: jest.fn(),
  thuMoiLich: { updateMany: jest.fn() },
  phieuDatVe: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  gheSuatChieu: {
    findMany: jest.fn(),
    updateMany: jest.fn(),
  },
  chiTietDatVe: {
    findFirst: jest.fn(),
  },
  lichSuHoanTien: {
    create: jest.fn(),
    findFirst: jest.fn(),
  },
  giaoDich: {
    findFirst: jest.fn(),
  },
};

const mockPrisma = {
  $transaction: jest.fn(),
  phieuDatVe: {
    findFirst: jest.fn(),
  },
  lichSuHoanTien: {
    findFirst: jest.fn(),
  },
  giaoDich: {
    findFirst: jest.fn(),
  },
};

const mockLockSeatsForUpdate = jest.fn();
const mockFindBookingForCheckIn = jest.fn();
const mockMarkBookingCheckedIn = jest.fn();
const mockFindCustomerByAccountId = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/config/env', () => ({
  env: {
    NODE_ENV: 'test',
    ACCESS_TOKEN_SECRET: 'test-access-secret',
    REFRESH_TOKEN_SECRET: 'test-refresh-secret',
    isProduction: () => false,
  },
}));

jest.mock('../../src/modules/showtime', () => ({
  seatHoldOperations: {
    holdSeats: jest.fn(),
    cancelHeldSeats: jest.fn(),
    releaseExpiredHolds: jest.fn(),
    lockSeatsForUpdate: mockLockSeatsForUpdate,
  },
}));

jest.mock('../../src/modules/identity', () => ({
  identityQueries: {
    findCustomerByAccountId: mockFindCustomerByAccountId,
  },
}));

jest.mock('../../src/modules/operational-settings', () => ({
  operationalSettings: {
    get: jest.fn(),
  },
}));

jest.mock('../../src/modules/admission/check-in/admission.repository', () => ({
  findBookingForCheckIn: mockFindBookingForCheckIn,
  markBookingCheckedIn: mockMarkBookingCheckedIn,
}));

import { BadRequestError } from '../../src/utils/errors';
import {
  bookingDomainService,
  emitSeatStatusChanged,
} from '../../src/modules/booking';
import { huyPhieuDatVe } from '../../src/modules/booking/reservation/datve.service';
import { checkInBooking } from '../../src/modules/admission/check-in/admission.service';

describe('PR B3 unit tests: BookingDomainService, paid refund transition, and admission guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockTx) => Promise<unknown>) =>
      cb(mockTx),
    );
    mockTx.$queryRaw.mockResolvedValue([]);
    mockLockSeatsForUpdate.mockResolvedValue([]);
  });

  describe('confirmBookingFromPayment', () => {
    const now = new Date('2026-12-22T10:00:00.000Z');

    it('returns ALREADY_CONFIRMED when booking is already DA_THANH_TOAN', async () => {
      mockTx.phieuDatVe.findUnique.mockResolvedValue({
        MaPhieuDat: 'booking-1',
        TrangThai: 'DA_THANH_TOAN',
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });

      const res = await bookingDomainService.confirmBookingFromPayment(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-1', maTaiKhoan: null, now },
      );

      expect(res).toEqual({ outcome: 'ALREADY_CONFIRMED' });
      expect(mockTx.gheSuatChieu.updateMany).not.toHaveBeenCalled();
    });

    it('returns LATE_PAYMENT_CONFLICT (BOOKING_NOT_PENDING) when booking is HET_HAN or DA_HUY', async () => {
      mockTx.phieuDatVe.findUnique.mockResolvedValue({
        MaPhieuDat: 'booking-expired',
        TrangThai: 'HET_HAN',
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });

      const res = await bookingDomainService.confirmBookingFromPayment(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-expired', maTaiKhoan: 'acc-1', now },
      );

      expect(res).toEqual({
        outcome: 'LATE_PAYMENT_CONFLICT',
        reason: 'BOOKING_NOT_PENDING',
      });
    });

    it('returns LATE_PAYMENT_CONFLICT (SEAT_NO_LONGER_HELD) when seat hold expired or changed owner', async () => {
      mockTx.phieuDatVe.findUnique.mockResolvedValue({
        MaPhieuDat: 'booking-1',
        TrangThai: 'CHO_THANH_TOAN',
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });
      mockTx.gheSuatChieu.findMany.mockResolvedValue([
        {
          MaGheSuatChieu: 'seat-1',
          TrangThai: 'DANG_GIU',
          MaTaiKhoanGiu: 'acc-other',
          ThoiGianGiuGhe: new Date('2026-12-22T10:10:00.000Z'),
          KhaDung: true,
        },
      ]);

      const res = await bookingDomainService.confirmBookingFromPayment(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-1', maTaiKhoan: null, now },
      );

      expect(res).toEqual({
        outcome: 'LATE_PAYMENT_CONFLICT',
        reason: 'SEAT_NO_LONGER_HELD',
      });
      expect(mockTx.gheSuatChieu.updateMany).not.toHaveBeenCalled();
    });

    it('returns LATE_PAYMENT_CONFLICT when booking HetHanLuc < now or seat hold TTL expired or room seat disabled', async () => {
      mockTx.phieuDatVe.findUnique.mockResolvedValueOnce({
        MaPhieuDat: 'booking-overdue',
        TrangThai: 'CHO_THANH_TOAN',
        HetHanLuc: new Date('2026-12-22T09:59:00.000Z'),
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });

      const overdueRes = await bookingDomainService.confirmBookingFromPayment(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-overdue', maTaiKhoan: 'acc-1', now },
      );
      expect(overdueRes).toEqual({
        outcome: 'LATE_PAYMENT_CONFLICT',
        reason: 'BOOKING_NOT_PENDING',
      });

      mockTx.phieuDatVe.findUnique.mockResolvedValueOnce({
        MaPhieuDat: 'booking-seat-expired',
        TrangThai: 'CHO_THANH_TOAN',
        HetHanLuc: new Date('2026-12-22T10:10:00.000Z'),
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });
      mockTx.gheSuatChieu.findMany.mockResolvedValueOnce([
        {
          MaGheSuatChieu: 'seat-1',
          TrangThai: 'DANG_GIU',
          MaTaiKhoanGiu: 'acc-1',
          ThoiGianGiuGhe: new Date('2026-12-22T09:59:59.000Z'),
          KhaDung: true,
          Ghe: { KhaDung: true },
        },
      ]);

      const seatExpiredRes = await bookingDomainService.confirmBookingFromPayment(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-seat-expired', maTaiKhoan: 'acc-1', now },
      );
      expect(seatExpiredRes).toEqual({
        outcome: 'LATE_PAYMENT_CONFLICT',
        reason: 'SEAT_NO_LONGER_HELD',
      });
    });

    it('confirms both TRUC_TUYEN and TAI_QUAY bookings when all seats are validly held', async () => {
      mockTx.phieuDatVe.findUnique.mockResolvedValue({
        MaPhieuDat: 'booking-counter',
        TrangThai: 'CHO_THANH_TOAN',
        KhaDung: true,
        KenhDat: 'TAI_QUAY',
        MaKhachHang: null,
        KhachHang: null,
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-b' }, { MaGheSuatChieu: 'seat-a' }],
      });
      mockTx.gheSuatChieu.findMany.mockResolvedValue([
        {
          MaGheSuatChieu: 'seat-a',
          TrangThai: 'DANG_GIU',
          MaTaiKhoanGiu: 'admin-1',
          ThoiGianGiuGhe: new Date('2026-12-22T10:10:00.000Z'),
          KhaDung: true,
        },
        {
          MaGheSuatChieu: 'seat-b',
          TrangThai: 'DANG_GIU',
          MaTaiKhoanGiu: 'admin-1',
          ThoiGianGiuGhe: new Date('2026-12-22T10:10:00.000Z'),
          KhaDung: true,
        },
      ]);
      mockTx.chiTietDatVe.findFirst.mockResolvedValue(null);
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 2 });
      mockTx.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });

      const res = await bookingDomainService.confirmBookingFromPayment(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-counter', maTaiKhoan: null, now },
      );

      expect(mockLockSeatsForUpdate).toHaveBeenCalledWith(mockTx, ['seat-a', 'seat-b']);
      expect(res).toEqual({ outcome: 'CONFIRMED', seatIds: ['seat-a', 'seat-b'] });
    });
  });

  describe('failBookingFromPayment', () => {
    it('cancels CHO_THANH_TOAN booking and releases only DANG_GIU seats owned by booking account', async () => {
      mockTx.phieuDatVe.findUnique.mockResolvedValue({
        MaPhieuDat: 'booking-1',
        TrangThai: 'CHO_THANH_TOAN',
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });
      mockTx.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 1 });

      await bookingDomainService.failBookingFromPayment(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-1', maTaiKhoan: null },
      );

      expect(mockTx.phieuDatVe.updateMany).toHaveBeenCalledWith({
        where: { MaPhieuDat: 'booking-1', TrangThai: 'CHO_THANH_TOAN', KhaDung: true },
        data: { TrangThai: 'DA_HUY' },
      });
      expect(mockTx.gheSuatChieu.updateMany).toHaveBeenCalledWith({
        where: {
          MaGheSuatChieu: { in: ['seat-1'] },
          TrangThai: 'DANG_GIU',
          MaTaiKhoanGiu: 'acc-1',
        },
        data: { TrangThai: 'TRONG', ThoiGianGiuGhe: null, MaTaiKhoanGiu: null },
      });
    });

    it('restricts TAI_QUAY (maTaiKhoan=null) fail release to ADMIN holds within booking expiry so CUSTOMER holds are untouched', async () => {
      const hetHan = new Date('2026-12-22T10:10:00.000Z');
      mockTx.phieuDatVe.findUnique.mockResolvedValue({
        MaPhieuDat: 'booking-counter',
        TrangThai: 'CHO_THANH_TOAN',
        HetHanLuc: hetHan,
        KhaDung: true,
        KenhDat: 'TAI_QUAY',
        MaKhachHang: null,
        KhachHang: null,
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });
      mockTx.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 0 });

      await bookingDomainService.failBookingFromPayment(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-counter', maTaiKhoan: null },
      );

      expect(mockTx.gheSuatChieu.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          MaGheSuatChieu: { in: ['seat-1'] },
          TrangThai: 'DANG_GIU',
          TaiKhoanGiu: { is: { VaiTro: 'ADMIN' } },
          ThoiGianGiuGhe: { lte: hetHan },
        }),
        data: { TrangThai: 'TRONG', ThoiGianGiuGhe: null, MaTaiKhoanGiu: null },
      });
    });
  });

  describe('markBookingPendingRefund, finalizeBookingRefundApproved, restoreBookingFromRejectedRefund', () => {
    it('rejects markBookingPendingRefund when DaCheckIn is true or < 60 minutes before showtime', async () => {
      const now = new Date('2026-12-22T10:00:00.000Z');
      mockTx.phieuDatVe.findFirst.mockResolvedValueOnce({
        MaPhieuDat: 'booking-checked',
        TrangThai: 'DA_THANH_TOAN',
        DaCheckIn: true,
        TongTien: new Prisma.Decimal(100000),
        ChiTietDatVes: [],
      });

      await expect(
        bookingDomainService.markBookingPendingRefund(
          mockTx as unknown as Prisma.TransactionClient,
          { maPhieuDat: 'booking-checked', maKhachHang: 'cust-1', now },
        ),
      ).rejects.toThrow(BadRequestError);

      mockTx.phieuDatVe.findFirst.mockResolvedValueOnce({
        MaPhieuDat: 'booking-too-late',
        TrangThai: 'DA_THANH_TOAN',
        DaCheckIn: false,
        TongTien: new Prisma.Decimal(100000),
        ChiTietDatVes: [
          {
            GheSuatChieu: {
              SuatChieu: {
                NgayChieu: new Date('2026-12-22T00:00:00.000Z'),
                GioChieu: new Date('1970-01-01T17:45:00.000Z'),
              },
            },
          },
        ],
      });

      await expect(
        bookingDomainService.markBookingPendingRefund(
          mockTx as unknown as Prisma.TransactionClient,
          { maPhieuDat: 'booking-too-late', maKhachHang: 'cust-1', now },
        ),
      ).rejects.toThrow(BadRequestError);
    });

    it('transitions DA_THANH_TOAN -> CHO_HOAN_TIEN when huyPhieuDatVe is called for paid booking', async () => {
      const futureStart = toCinemaWallClockDate(new Date(Date.now() + 3 * 60 * 60 * 1000));
      mockFindCustomerByAccountId.mockResolvedValue({ MaKhachHang: 'cust-1' });
      mockPrisma.phieuDatVe.findFirst.mockResolvedValue({
        MaPhieuDat: 'booking-paid',
        MaKhachHang: 'cust-1',
        TrangThai: 'DA_THANH_TOAN',
        DaCheckIn: false,
        ChiTietDatVes: [
          {
            MaGheSuatChieu: 'seat-1',
            GheSuatChieu: {
              MaSuatChieu: 'show-1',
              SuatChieu: { NgayChieu: futureStart, GioChieu: futureStart },
            },
          },
        ],
      });
      mockTx.lichSuHoanTien.findFirst.mockResolvedValue(null);
      mockTx.giaoDich.findFirst.mockResolvedValue({
        MaGiaoDich: 'tx-1',
        SoTien: new Prisma.Decimal(120000),
      });
      mockTx.phieuDatVe.findFirst.mockResolvedValue({
        MaPhieuDat: 'booking-paid',
        TrangThai: 'DA_THANH_TOAN',
        DaCheckIn: false,
        TongTien: new Prisma.Decimal(120000),
        ChiTietDatVes: [
          {
            GheSuatChieu: {
              SuatChieu: { NgayChieu: futureStart, GioChieu: futureStart },
            },
          },
        ],
      });
      mockTx.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });
      mockTx.lichSuHoanTien.create.mockResolvedValue({ MaHoanTien: 'refund-1' });

      const result = await huyPhieuDatVe('booking-paid', 'Bận việc', 'acc-1', {
        TenNganHang: 'VCB',
        SoTaiKhoan: '0123456789',
        TenChuTaiKhoan: 'NGUYEN VAN A',
      });

      expect(result.success).toBe(true);
      expect(mockTx.phieuDatVe.updateMany).toHaveBeenCalledWith({
        where: {
          MaPhieuDat: 'booking-paid',
          MaKhachHang: 'cust-1',
          TrangThai: 'DA_THANH_TOAN',
          DaCheckIn: false,
        },
        data: { TrangThai: 'CHO_HOAN_TIEN' },
      });
    });

    it('finalizes approved refund without overwriting newer active bookings and restores rejected refund', async () => {
      mockTx.phieuDatVe.findUnique.mockResolvedValueOnce({
        MaPhieuDat: 'booking-refund',
        TrangThai: 'CHO_HOAN_TIEN',
        DaCheckIn: false,
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });
      mockTx.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });
      mockTx.gheSuatChieu.updateMany.mockResolvedValue({ count: 1 });

      await bookingDomainService.finalizeBookingRefundApproved(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-refund' },
      );

      expect(mockTx.thuMoiLich.updateMany).toHaveBeenCalledWith({
        where: { MaPhieuDat: 'booking-refund', HuyLuc: null },
        data: { HuyLuc: expect.any(Date), ThuLaiLuc: expect.any(Date), SoLanThu: 0 },
      });
      expect(mockTx.phieuDatVe.updateMany).toHaveBeenCalledWith({
        where: {
          MaPhieuDat: 'booking-refund',
          DaCheckIn: false,
          TrangThai: { in: ['CHO_HOAN_TIEN'] },
        },
        data: { TrangThai: 'DA_HUY' },
      });

      expect(mockTx.gheSuatChieu.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          MaGheSuatChieu: { in: ['seat-1'] },
          TrangThai: 'DA_DAT',
          ChiTietDatVes: expect.objectContaining({
            none: expect.objectContaining({
              PhieuDatVe: {
                KhaDung: true,
                TrangThai: { in: ['CHO_THANH_TOAN', 'DA_THANH_TOAN', 'CHO_HOAN_TIEN'] },
              },
            }),
          }),
        }),
        data: { TrangThai: 'TRONG', ThoiGianGiuGhe: null, MaTaiKhoanGiu: null },
      });

      mockTx.phieuDatVe.findUnique.mockResolvedValueOnce({
        MaPhieuDat: 'booking-checked-in',
        TrangThai: 'DA_THANH_TOAN',
        DaCheckIn: true,
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });

      await expect(
        bookingDomainService.finalizeBookingRefundApproved(
          mockTx as unknown as Prisma.TransactionClient,
          { maPhieuDat: 'booking-checked-in', allowFromPaid: true },
        ),
      ).rejects.toThrow(BadRequestError);

      await bookingDomainService.restoreBookingFromRejectedRefund(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-refund' },
      );
      expect(mockTx.phieuDatVe.updateMany).toHaveBeenLastCalledWith({
        where: { MaPhieuDat: 'booking-refund', TrangThai: 'CHO_HOAN_TIEN', KhaDung: true },
        data: { TrangThai: 'DA_THANH_TOAN' },
      });

      mockTx.phieuDatVe.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        bookingDomainService.restoreBookingFromRejectedRefund(
          mockTx as unknown as Prisma.TransactionClient,
          { maPhieuDat: 'booking-not-pending-refund' },
        ),
      ).rejects.toThrow(BadRequestError);
    });

    it('treats finalizeBookingRefundApproved as a no-op on HET_HAN bookings', async () => {
      mockTx.phieuDatVe.findUnique.mockResolvedValueOnce({
        MaPhieuDat: 'booking-expired',
        TrangThai: 'HET_HAN',
        KhaDung: true,
        KenhDat: 'TRUC_TUYEN',
        MaKhachHang: 'cust-1',
        KhachHang: { MaTaiKhoan: 'acc-1' },
        ChiTietDatVes: [{ MaGheSuatChieu: 'seat-1' }],
      });

      await bookingDomainService.finalizeBookingRefundApproved(
        mockTx as unknown as Prisma.TransactionClient,
        { maPhieuDat: 'booking-expired' },
      );

      expect(mockTx.phieuDatVe.updateMany).not.toHaveBeenCalled();
      expect(mockTx.gheSuatChieu.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('admission check-in guard & post-commit hook', () => {
    it('rejects check-in explicitly when booking TrangThai is CHO_HOAN_TIEN', async () => {
      mockFindBookingForCheckIn.mockResolvedValue({
        MaPhieuDat: 'booking-pending-refund',
        DaCheckIn: false,
        TrangThai: 'CHO_HOAN_TIEN',
        GiaoDichs: [{ TrangThai: 'THANH_CONG', LichSuHoanTiens: [] }],
        ChiTietDatVes: [],
        _count: { ChiTietDatVes: 1 },
      });

      await expect(checkInBooking({ QRPayload: 'QR_booking-pending-refund' })).rejects.toThrow(
        'Vé đang chờ duyệt hoàn tiền',
      );
      expect(mockMarkBookingCheckedIn).not.toHaveBeenCalled();
    });

    it('exposes emitSeatStatusChanged as a safe no-op hook', () => {
      expect(() => emitSeatStatusChanged('show-1', ['seat-1'])).not.toThrow();
    });
  });
});
