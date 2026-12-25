import { Prisma } from '@prisma/client';

const mockPrisma = {
  giaoDich: {
    findMany: jest.fn(),
  },
  lichSuHoanTien: {
    findMany: jest.fn(),
  },
};

const mockFindCustomerByAccountId = jest.fn();
const mockFindBookingHistoryByCustomer = jest.fn();
const mockCountBookingHistoryByCustomer = jest.fn();
const mockFindBookingDetailByCustomer = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/modules/identity', () => ({
  identityQueries: {
    findCustomerByAccountId: mockFindCustomerByAccountId,
  },
}));

jest.mock('../../src/modules/booking/history/lichsu.repository', () => ({
  findBookingHistoryByCustomer: mockFindBookingHistoryByCustomer,
  countBookingHistoryByCustomer: mockCountBookingHistoryByCustomer,
  findBookingDetailByCustomer: mockFindBookingDetailByCustomer,
}));

import {
  getDoanhThuStats,
  getVietnamDateRange,
} from '../../src/modules/reporting/admin/thongke.service';
import {
  getChiTietLichSu,
  getLichSuGiaoDich,
} from '../../src/modules/booking/history/lichsu.service';

describe('Reporting timezone/dedup (NC-04) & history expiry (NC-11)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindCustomerByAccountId.mockResolvedValue({ MaKhachHang: 'cust-1' });
    mockPrisma.lichSuHoanTien.findMany.mockResolvedValue([]);
  });

  it('computes half-open Vietnam (+07:00) date ranges accurately', () => {
    const range = getVietnamDateRange('2026-12-25', '2026-12-25');
    expect(range.gte).toEqual(new Date('2026-12-24T17:00:00.000Z'));
    expect(range.lt).toEqual(new Date('2026-12-25T17:00:00.000Z'));
  });

  it('uses Vietnam timezone bounds and deduplicates tickets/revenue on duplicate payments (NC-04)', async () => {
    const sharedBooking = {
      MaPhieuDat: 'b-1',
      KhaDung: true,
      TrangThai: 'DA_THANH_TOAN',
      TongTien: new Prisma.Decimal(170000),
      ChiTietDatVes: [
        {
          GiaVe: new Prisma.Decimal(85000),
          GheSuatChieu: {
            SuatChieu: { Phim: { MaPhim: 'm-1', TenPhim: 'Dune' } },
          },
        },
        {
          GiaVe: new Prisma.Decimal(85000),
          GheSuatChieu: {
            SuatChieu: { Phim: { MaPhim: 'm-1', TenPhim: 'Dune' } },
          },
        },
      ],
    };

    mockPrisma.giaoDich.findMany.mockResolvedValue([
      {
        MaGiaoDich: 'tx-clean',
        MaPhieuDat: 'b-1',
        PhuongThuc: 'VNPAY',
        SoTien: new Prisma.Decimal(170000),
        TrangThai: 'THANH_CONG',
        NgayGiaoDich: new Date('2026-12-24T17:05:00.000Z'), // 00:05 VN on 2026-12-25
        LichSuHoanTiens: [],
        PhieuDatVe: sharedBooking,
      },
      {
        MaGiaoDich: 'tx-dup',
        MaPhieuDat: 'b-1',
        PhuongThuc: 'PAYOS',
        SoTien: new Prisma.Decimal(170000),
        TrangThai: 'THANH_CONG',
        NgayGiaoDich: new Date('2026-12-24T17:06:00.000Z'),
        LichSuHoanTiens: [{ KhaDung: true, TrangThai: 'CHO_XU_LY', SoTienHoan: new Prisma.Decimal(170000) }],
        PhieuDatVe: sharedBooking,
      },
      {
        MaGiaoDich: 'tx-refunded',
        MaPhieuDat: 'b-2',
        PhuongThuc: 'PAYOS',
        SoTien: new Prisma.Decimal(100000),
        TrangThai: 'DA_HOAN_TIEN',
        NgayGiaoDich: new Date('2026-12-24T18:00:00.000Z'),
        LichSuHoanTiens: [{ KhaDung: true, TrangThai: 'DA_HOAN', SoTienHoan: new Prisma.Decimal(100000) }],
        PhieuDatVe: {
          MaPhieuDat: 'b-2',
          KhaDung: true,
          TrangThai: 'DA_HUY',
          TongTien: new Prisma.Decimal(100000),
          ChiTietDatVes: [],
        },
      },
    ]);

    mockPrisma.lichSuHoanTien.findMany.mockResolvedValue([
      { TrangThai: 'CHO_XU_LY', SoTienHoan: new Prisma.Decimal(170000) },
      { TrangThai: 'DA_HOAN', SoTienHoan: new Prisma.Decimal(100000) },
    ]);

    const result = await getDoanhThuStats({ tuNgay: '2026-12-25', denNgay: '2026-12-25' });

    const callWhere = mockPrisma.giaoDich.findMany.mock.calls[0][0].where;
    expect(callWhere.NgayGiaoDich).toEqual({
      gte: new Date('2026-12-24T17:00:00.000Z'),
      lt: new Date('2026-12-25T17:00:00.000Z'),
    });

    expect(result.TongDoanhThu).toBe(170000);
    expect(result.TongTienDaThu).toBe(440000);
    expect(result.TongTienChoHoan).toBe(170000);
    expect(result.TongTienDaHoan).toBe(100000);
    expect(result.DoanhThuTheoPhim).toEqual([
      { MaPhim: 'm-1', TenPhim: 'Dune', DoanhThu: 170000, SoVeBanRa: 2 },
    ]);
    expect(result.DoanhThuTheoPhuongThuc).toEqual([
      { PhuongThuc: 'VNPAY', DoanhThu: 170000 },
    ]);
  });

  it('exposes HetHanLuc in booking history list and detail responses (NC-11)', async () => {
    const expiry = new Date('2026-12-25T10:15:00.000Z');
    mockFindBookingHistoryByCustomer.mockResolvedValue([
      {
        MaPhieuDat: 'b-pending',
        TongTien: new Prisma.Decimal(85000),
        TrangThai: 'CHO_THANH_TOAN',
        HetHanLuc: expiry,
        NgayTao: new Date('2026-12-25T10:05:00.000Z'),
        ChiTietDatVes: [
          {
            GheSuatChieu: {
              Ghe: { ViTriDay: 'AA', ViTriCot: 1, DoRongCot: 2, SucChua: 2 },
              SuatChieu: {
                MaSuatChieu: 'sc-1',
                KhaDung: false,
                NgayChieu: new Date('2026-12-26T00:00:00.000Z'),
                GioChieu: new Date('1970-01-01T19:00:00.000Z'),
                Phim: { TenPhim: 'Dune' },
                PhongChieu: { TenPhong: 'Phòng 01' },
              },
            },
          },
        ],
        GiaoDichs: [
          {
            MaGiaoDich: 'tx-1',
            PhuongThuc: 'PAYOS',
            SoTien: new Prisma.Decimal(85000),
            TrangThai: 'CHO_XU_LY',
            MaGiaoDichNgoai: null,
            NgayGiaoDich: new Date('2026-12-25T10:05:00.000Z'),
          },
        ],
      },
    ]);
    mockCountBookingHistoryByCustomer.mockResolvedValue(1);

    const listRes = await getLichSuGiaoDich('acc-1', { page: 1, limit: 10 });
    expect(listRes.items[0]).toMatchObject({
      HetHanLuc: expiry, SoLuongVe: 1, SoLuongKhach: 2, DanhSachGhe: ['AA1–AA2'], Phim: { KhaDung: false },
    });

    mockFindBookingDetailByCustomer.mockResolvedValue({
      MaPhieuDat: 'b-pending',
      DaCheckIn: false,
      ThoiGianCheckIn: null,
      TongTien: new Prisma.Decimal(85000),
      TrangThai: 'CHO_THANH_TOAN',
      HetHanLuc: expiry,
      NgayTao: new Date('2026-12-25T10:05:00.000Z'),
      ChiTietDatVes: [],
      GiaoDichs: [],
    });

    const detailRes = await getChiTietLichSu('b-pending', 'acc-1');
    expect(detailRes.HetHanLuc).toEqual(expiry);
  });
});
