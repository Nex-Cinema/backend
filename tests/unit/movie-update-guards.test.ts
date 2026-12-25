const mockPrisma = {
  suatChieu: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
  },
};

const mockFindById = jest.fn();
const mockFindDuplicateMovie = jest.fn();
const mockUpdate = jest.fn();

jest.mock('../../src/config/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../../src/modules/catalog/movie/phim.repository', () => ({
  findById: mockFindById,
  findManyWithFilters: jest.fn(),
  countWithFilters: jest.fn(),
  findDuplicateMovie: mockFindDuplicateMovie,
  create: jest.fn(),
  update: mockUpdate,
  softDelete: jest.fn(),
  restore: jest.fn(),
  countRelatedTicketDetailsByMovieId: jest.fn(),
  findActiveById: jest.fn(),
  findPublicShowtimesByMovieId: jest.fn(),
}));

import { BadRequestError } from '../../src/utils/errors';
import { capNhatPhim } from '../../src/modules/catalog/movie/phim.service';

describe('Movie update guards (NC-05, NC-06)', () => {
  const existingMovie = {
    MaPhim: 'movie-1',
    TenPhim: 'Inception',
    ThoiLuong: 120,
    TheLoai: 'Sci-Fi',
    NgayKhoiChieu: new Date('2026-12-20T00:00:00.000Z'),
    NgayKetThuc: new Date('2026-12-30T00:00:00.000Z'),
    KhaDung: true,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-25T10:00:00.000Z')); // 17:00 VN
    mockFindById.mockResolvedValue(existingMovie);
    mockFindDuplicateMovie.mockResolvedValue(null);
    mockUpdate.mockImplementation(async (_id, data) => ({ ...existingMovie, ...data }));
    mockPrisma.suatChieu.findMany.mockResolvedValue([]);
    mockPrisma.suatChieu.findFirst.mockResolvedValue(null);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('blocks changing ThoiLuong when an active ongoing or future showtime exists (NC-06)', async () => {
    // Started at 16:30 VN (09:30Z), ends at 18:30 VN (11:30Z) -> ongoing at 17:00 VN
    mockPrisma.suatChieu.findMany.mockResolvedValue([
      {
        NgayChieu: new Date('2026-12-25T00:00:00.000Z'),
        GioChieu: new Date('1970-01-01T16:30:00.000Z'),
      },
    ]);

    await expect(capNhatPhim('movie-1', { ThoiLuong: 150 })).rejects.toThrow(
      'thời lượng',
    );
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('allows changing ThoiLuong when all active showtimes have already ended (NC-06)', async () => {
    // Started at 14:00 VN, duration 120m -> ended at 16:00 VN (< 17:00 VN)
    mockPrisma.suatChieu.findMany.mockResolvedValue([
      {
        NgayChieu: new Date('2026-12-25T00:00:00.000Z'),
        GioChieu: new Date('1970-01-01T14:00:00.000Z'),
      },
    ]);

    await expect(capNhatPhim('movie-1', { ThoiLuong: 150 })).resolves.toMatchObject({
      ThoiLuong: 150,
    });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it('blocks narrowing release dates when an active showtime falls outside the new window (NC-05)', async () => {
    mockPrisma.suatChieu.findFirst.mockResolvedValue({ MaSuatChieu: 'sc-out' });

    await expect(
      capNhatPhim('movie-1', { NgayKhoiChieu: new Date('2026-12-26T00:00:00.000Z') }),
    ).rejects.toThrow(BadRequestError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('allows updating release dates when no active showtime falls outside the window or NgayKetThuc is null (NC-05)', async () => {
    mockPrisma.suatChieu.findFirst.mockResolvedValue(null);

    await expect(
      capNhatPhim('movie-1', { NgayKetThuc: null }),
    ).resolves.toMatchObject({ NgayKetThuc: null });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });
});
