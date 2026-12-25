import { Prisma } from '@prisma/client';

const mockPrisma = {
  cauHinhVanHanh: {
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    upsert: jest.fn(),
  },
  phieuDatVe: {
    updateMany: jest.fn(),
  },
};

const mockFindBookingForCheckIn = jest.fn();
const mockMarkBookingCheckedIn = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/modules/admission/check-in/admission.repository', () => ({
  findBookingForCheckIn: mockFindBookingForCheckIn,
  markBookingCheckedIn: mockMarkBookingCheckedIn,
}));

import { BadRequestError } from '../../src/utils/errors';
import { checkInBooking } from '../../src/modules/admission/check-in/admission.service';
import { getOperationalSettings } from '../../src/modules/operational-settings/operationalSettings.service';

describe('admission Vietnam +07:00 check-in boundary & operationalSettings race guard', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  const makeValidBooking = () => ({
    MaPhieuDat: 'booking-vn-1',
    DaCheckIn: false,
    TrangThai: 'DA_THANH_TOAN',
    GiaoDichs: [{ TrangThai: 'THANH_CONG', LichSuHoanTiens: [] }],
    _count: { ChiTietDatVes: 2 },
    ChiTietDatVes: [
      {
        GheSuatChieu: {
          SuatChieu: {
            NgayChieu: new Date('2026-12-24T00:00:00.000Z'),
            GioChieu: new Date('1970-01-01T19:00:00.000Z'), // 19:00 VN = 12:00Z
            Phim: { ThoiLuong: 120 },
          },
        },
      },
      {
        GheSuatChieu: {
          SuatChieu: {
            NgayChieu: new Date('2026-12-24T00:00:00.000Z'),
            GioChieu: new Date('1970-01-01T19:00:00.000Z'), // 19:00 VN = 12:00Z
            Phim: { ThoiLuong: 120 },
          },
        },
      },
    ],
  });

  it('rejects check-in at 18:20 VN (40 minutes before 19:00 VN showtime)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-24T11:20:00.000Z'));
    mockFindBookingForCheckIn.mockResolvedValue(makeValidBooking());

    await expect(checkInBooking({ QRPayload: 'QR_booking-vn-1' })).rejects.toThrow(BadRequestError);
    expect(mockMarkBookingCheckedIn).not.toHaveBeenCalled();
  });

  it('allows check-in at 18:35 VN (25 minutes before 19:00 VN showtime)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-24T11:35:00.000Z'));
    mockFindBookingForCheckIn.mockResolvedValue(makeValidBooking());
    mockMarkBookingCheckedIn.mockResolvedValue({ count: 1 });

    const result = await checkInBooking({ QRPayload: 'QR_booking-vn-1' });
    expect(result.DaCheckIn).toBe(true);
    expect(result.SoLuongGhe).toBe(2);
    expect(mockMarkBookingCheckedIn).toHaveBeenCalledTimes(1);
  });

  it('uses upsert with empty update when settings row does not exist yet', async () => {
    const created = { Id: 1, ThoiGianGiuGhePhut: 10, NgayCapNhat: new Date() };
    mockPrisma.cauHinhVanHanh.findUnique.mockResolvedValue(null);
    mockPrisma.cauHinhVanHanh.upsert.mockResolvedValue(created);

    const result = await getOperationalSettings();
    expect(result).toEqual(created);
    expect(mockPrisma.cauHinhVanHanh.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { Id: 1 },
        update: {},
      }),
    );
  });

  it('recovers via findUniqueOrThrow when concurrent cold-start upsert throws P2002', async () => {
    const existing = { Id: 1, ThoiGianGiuGhePhut: 5, NgayCapNhat: new Date() };
    mockPrisma.cauHinhVanHanh.findUnique.mockResolvedValue(null);
    mockPrisma.cauHinhVanHanh.upsert.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.22.0',
      }),
    );
    mockPrisma.cauHinhVanHanh.findUniqueOrThrow.mockResolvedValue(existing);

    const result = await getOperationalSettings();
    expect(result).toEqual(existing);
    expect(mockPrisma.cauHinhVanHanh.findUniqueOrThrow).toHaveBeenCalledTimes(1);
  });

  it('allows check-in when a booking has a clean THANH_CONG payment alongside a duplicate-payment refund (NC-01, NC-09)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-24T11:35:00.000Z'));
    mockFindBookingForCheckIn.mockResolvedValue({
      MaPhieuDat: 'booking-dup-1',
      DaCheckIn: false,
      TrangThai: 'DA_THANH_TOAN',
      GiaoDichs: [
        { TrangThai: 'THANH_CONG', LichSuHoanTiens: [{ TrangThai: 'CHO_XU_LY' }] },
        { TrangThai: 'THANH_CONG', LichSuHoanTiens: [] },
      ],
      _count: { ChiTietDatVes: 2 },
      ChiTietDatVes: [
        {
          GheSuatChieu: {
            Ghe: { ViTriDay: 'E', ViTriCot: 1, DoRongCot: 2, SucChua: 2 },
            SuatChieu: {
              NgayChieu: new Date('2026-12-24T00:00:00.000Z'),
              GioChieu: new Date('1970-01-01T19:00:00.000Z'),
              Phim: { TenPhim: 'Inception', ThoiLuong: 120 },
              PhongChieu: { TenPhong: 'Phòng 01' },
            },
          },
        },
        {
          GheSuatChieu: {
            Ghe: { ViTriDay: 'A', ViTriCot: 1, DoRongCot: 1, SucChua: 1 },
            SuatChieu: {
              NgayChieu: new Date('2026-12-24T00:00:00.000Z'),
              GioChieu: new Date('1970-01-01T19:00:00.000Z'),
              Phim: { TenPhim: 'Inception', ThoiLuong: 120 },
              PhongChieu: { TenPhong: 'Phòng 01' },
            },
          },
        },
      ],
    });
    mockMarkBookingCheckedIn.mockResolvedValue({ count: 1 });

    const result = await checkInBooking({ QRPayload: 'QR_booking-dup-1' });
    expect(result.DaCheckIn).toBe(true);
    expect(result.SoLuongGhe).toBe(2);
    expect(result.SoNguoi).toBe(3);
    expect(result.DanhSachGhe).toEqual(['A1', 'E1–E2']);
    expect(result.Phim).toEqual({ TenPhim: 'Inception' });
    expect(result.PhongChieu).toEqual({ TenPhong: 'Phòng 01' });
    expect(result.SuatChieu).toEqual({
      NgayChieu: new Date('2026-12-24T00:00:00.000Z'),
      GioChieu: new Date('1970-01-01T19:00:00.000Z'),
    });
  });

  it('rejects check-in when the only THANH_CONG transaction has an active or completed refund (NC-01)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-24T11:35:00.000Z'));
    mockFindBookingForCheckIn.mockResolvedValue({
      ...makeValidBooking(),
      GiaoDichs: [
        { TrangThai: 'THANH_CONG', LichSuHoanTiens: [{ TrangThai: 'CHO_XU_LY' }] },
      ],
    });

    await expect(checkInBooking({ QRPayload: 'QR_booking-vn-1' })).rejects.toThrow(
      'Vé đang hoàn tiền hoặc đã được hoàn tiền',
    );
    expect(mockMarkBookingCheckedIn).not.toHaveBeenCalled();
  });

  it('markBookingCheckedIn requires at least one clean THANH_CONG transaction instead of blocking all refunds (NC-01)', async () => {
    const actualRepo = jest.requireActual('../../src/modules/admission/check-in/admission.repository');
    mockPrisma.phieuDatVe.updateMany.mockResolvedValue({ count: 1 });
    const checkInAt = new Date('2026-12-24T11:35:00.000Z');

    await actualRepo.markBookingCheckedIn('booking-dup-1', checkInAt);

    expect(mockPrisma.phieuDatVe.updateMany).toHaveBeenCalledWith({
      where: {
        MaPhieuDat: 'booking-dup-1',
        KhaDung: true,
        TrangThai: 'DA_THANH_TOAN',
        DaCheckIn: false,
        GiaoDichs: {
          some: {
            TrangThai: 'THANH_CONG',
            KhaDung: true,
            LichSuHoanTiens: {
              none: {
                KhaDung: true,
                TrangThai: { in: ['CHO_XU_LY', 'DA_HOAN'] },
              },
            },
          },
        },
      },
      data: {
        DaCheckIn: true,
        ThoiGianCheckIn: checkInAt,
      },
    });
  });
});
