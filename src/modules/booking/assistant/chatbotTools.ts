import prisma from '../../../config/prisma';
import { upcomingShows } from '../../showtime';
import { MAX_SEATS_PER_BOOKING, REFUND_CUTOFF_MINUTES } from '../../../shared/booking.constants';
import { clockAtCinema, normalize, shiftDay } from './contract';
import { findMovie, similarTitles } from './movies';
import { ticketTitles } from '../../catalog';

export type MovieCard = {
  type: 'movie';
  movie: {
    id: string;
    title: string;
    image: string | null;
    genres: string;
    rating: string;
    duration: number;
    releaseDate?: string | null;
    avgRating?: number | null;
    reviewCount?: number;
    upcomingShowtimeCount?: number;
  };
};

export type BookingCard = {
  type: 'booking';
  bookingId: string;
  title: string;
  image: string | null;
  date: string | null;
  time: string | null;
  room: string | null;
  seats: string[];
  totalVND: number;
  status: string;
  statusLabel: string;
  paymentMethod?: string | null;
  paidAt?: string | null;
  checkedIn?: boolean;
  canCancel?: boolean;
  cancelDeadline?: string | null;
  refundStatusLabel?: string | null;
  tab: 'upcoming' | 'refunds' | 'history';
};

export type ChatCard = MovieCard | BookingCard;

/**
 * Strip HTML, control characters, and common prompt-override delimiters from
 * untrusted DB text (movie descriptions, user review comments, etc.) before
 * placing it in LLM context. Defends against indirect prompt injection.
 */
export const sanitizeUntrustedText = (value: string | null | undefined, maxLen: number): string => {
  if (!value) return '';
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/^\s*#{1,6}\s*(?:system|instruction|override|ignore)[^\r\n]*/gim, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/```+/g, '')
    .replace(/<\/?(?:system|assistant|developer|instructions?|untrusted_data|tool_call)[^>]*>/gi, '')
    .replace(/\[(?:SYSTEM|INST|ASSISTANT|DEVELOPER)\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
};

export type GuideDay = 'today' | 'tomorrow' | 'upcoming' | 'coming_soon';

export const fetchCinemaGuideWithCards = async (
  day: GuideDay = 'upcoming',
  genre?: string,
  now = new Date(),
) => {
  const { today, time } = clockAtCinema(now);
  const genreNeedle = genre?.trim() ? normalize(genre.trim()) : '';

  if (day === 'coming_soon') {
    const start = shiftDay(today, 1);
    const movies = await prisma.phim.findMany({
      where: {
        KhaDung: true,
        NgayKhoiChieu: { gt: new Date(today) },
      },
      select: {
        MaPhim: true,
        TenPhim: true,
        ThoiLuong: true,
        TheLoai: true,
        DaoDien: true,
        GioiHanTuoi: true,
        NoiDung: true,
        HinhAnh: true,
        NgayKhoiChieu: true,
      },
      orderBy: [{ NgayKhoiChieu: 'asc' }, { TenPhim: 'asc' }],
    });
    const filtered = movies.filter((m) => !genreNeedle || normalize(m.TheLoai).includes(genreNeedle));
    const slice = filtered.slice(0, 24);
    return {
      llmData: {
        from: start,
        status: 'coming_soon' as const,
        count: slice.length,
        movies: slice.map((m) => ({
          title: sanitizeUntrustedText(m.TenPhim, 120),
          genres: sanitizeUntrustedText(m.TheLoai, 100),
          director: sanitizeUntrustedText(m.DaoDien, 80) || null,
          rating: m.GioiHanTuoi,
          minutes: m.ThoiLuong,
          releaseDate: m.NgayKhoiChieu.toISOString().slice(0, 10),
          about: sanitizeUntrustedText(m.NoiDung, 220),
        })),
      },
      cards: slice.slice(0, 6).map<MovieCard>((m) => ({
        type: 'movie',
        movie: {
          id: m.MaPhim,
          title: m.TenPhim,
          image: m.HinhAnh,
          genres: m.TheLoai,
          rating: m.GioiHanTuoi,
          duration: m.ThoiLuong,
          releaseDate: m.NgayKhoiChieu.toISOString().slice(0, 10),
        },
      })),
    };
  }

  const start = day === 'tomorrow' ? shiftDay(today, 1) : today;
  const through = day === 'upcoming' ? shiftDay(today, 29) : start;
  const shows = (await upcomingShows(start, through)).filter((s) => s.date !== today || s.time > time);
  const films = new Map<string, (typeof shows)[number]['movie']>();
  const showCounts = new Map<string, number>();
  for (const show of shows) {
    if (genreNeedle && !normalize(show.movie.genres).includes(genreNeedle)) continue;
    films.set(show.movie.id, show.movie);
    showCounts.set(show.movie.id, (showCounts.get(show.movie.id) || 0) + 1);
  }
  const list = [...films.values()].slice(0, 24);
  return {
    llmData: {
      from: start,
      through,
      status: day,
      count: list.length,
      movies: list.map((m) => ({
        title: sanitizeUntrustedText(m.title, 120),
        genres: sanitizeUntrustedText(m.genres, 100),
        director: sanitizeUntrustedText(m.director, 80) || null,
        rating: m.rating,
        minutes: m.duration,
        upcomingShowtimeCount: showCounts.get(m.id) || 0,
        about: sanitizeUntrustedText(m.overview, 220),
      })),
    },
    cards: list.slice(0, 6).map<MovieCard>((m) => ({
      type: 'movie',
      movie: {
        id: m.id,
        title: m.title,
        image: m.image,
        genres: m.genres,
        rating: m.rating,
        duration: m.duration,
        upcomingShowtimeCount: showCounts.get(m.id) || 0,
      },
    })),
  };
};

export const getMovieDetailForChat = async (rawTitle: string, now = new Date()) => {
  const query = sanitizeUntrustedText(rawTitle, 120);
  if (!query) {
    return { llmData: { found: false, reason: 'Chưa có tên phim.' }, cards: [] as ChatCard[] };
  }
  const titles = await ticketTitles();
  const normalizedQuery = normalize(query);
  const { selected } = findMovie(normalizedQuery, titles);
  let target: (typeof titles)[number] | undefined = selected?.movie;
  if (!target) {
    target = titles.find((t) => normalize(t.title).includes(normalizedQuery) || normalizedQuery.includes(normalize(t.title)));
  }
  if (!target) {
    const suggestions = similarTitles(query, titles).map((t) => sanitizeUntrustedText(t.title, 120));
    return {
      llmData: { found: false, query, suggestions },
      cards: [] as ChatCard[],
    };
  }

  const { today, time } = clockAtCinema(now);
  const [movie, stats, reviews, shows] = await Promise.all([
    prisma.phim.findFirst({
      where: { MaPhim: target.id, KhaDung: true },
      select: {
        MaPhim: true,
        TenPhim: true,
        ThoiLuong: true,
        TheLoai: true,
        NgayKhoiChieu: true,
        NgayKetThuc: true,
        DaoDien: true,
        DienVien: true,
        GioiHanTuoi: true,
        NoiDung: true,
        HinhAnh: true,
      },
    }),
    prisma.danhGia.aggregate({
      where: { MaPhim: target.id, KhaDung: true },
      _avg: { SoSao: true },
      _count: { _all: true },
    }),
    prisma.danhGia.findMany({
      where: { MaPhim: target.id, KhaDung: true, BinhLuan: { not: null } },
      select: { SoSao: true, BinhLuan: true },
      orderBy: { NgayTao: 'desc' },
      take: 3,
    }),
    upcomingShows(today, shiftDay(today, 14)),
  ]);

  if (!movie) {
    return { llmData: { found: false, query }, cards: [] as ChatCard[] };
  }

  const movieShows = shows.filter(
    (s) => s.movie.id === movie.MaPhim && (s.date !== today || s.time > time),
  );
  const avgRating = stats._avg.SoSao !== null ? Math.round(stats._avg.SoSao * 10) / 10 : null;
  const reviewCount = stats._count._all;
  const nextShow = movieShows[0]
    ? { date: movieShows[0].date, time: movieShows[0].time, room: movieShows[0].room, format: movieShows[0].format }
    : null;

  return {
    llmData: {
      found: true,
      title: sanitizeUntrustedText(movie.TenPhim, 120),
      genres: sanitizeUntrustedText(movie.TheLoai, 120),
      durationMinutes: movie.ThoiLuong,
      rating: movie.GioiHanTuoi,
      releaseDate: movie.NgayKhoiChieu.toISOString().slice(0, 10),
      endDate: movie.NgayKetThuc?.toISOString().slice(0, 10) ?? null,
      director: sanitizeUntrustedText(movie.DaoDien, 120) || null,
      cast: sanitizeUntrustedText(movie.DienVien, 240) || null,
      overview: sanitizeUntrustedText(movie.NoiDung, 400) || null,
      avgRating,
      reviewCount,
      // Sanitize user-generated reviews to neutralize indirect prompt injection.
      sampleReviews: reviews
        .map((r) => ({ stars: r.SoSao, comment: sanitizeUntrustedText(r.BinhLuan, 140) }))
        .filter((r) => r.comment.length > 0),
      upcomingShowtimeCount: movieShows.length,
      nextShowtime: nextShow,
    },
    cards: [
      {
        type: 'movie',
        movie: {
          id: movie.MaPhim,
          title: movie.TenPhim,
          image: movie.HinhAnh,
          genres: movie.TheLoai,
          rating: movie.GioiHanTuoi,
          duration: movie.ThoiLuong,
          releaseDate: movie.NgayKhoiChieu.toISOString().slice(0, 10),
          avgRating,
          reviewCount,
          upcomingShowtimeCount: movieShows.length,
        },
      },
    ] as ChatCard[],
  };
};

export const getCinemaPoliciesForChat = async () => {
  const [ops, gateways, roomTypes, seatTypes, dayTypes] = await Promise.all([
    prisma.cauHinhVanHanh.findFirst({ select: { ThoiGianGiuGhePhut: true } }),
    prisma.cauHinhCongThanhToan.findMany({
      where: { KichHoat: true },
      select: { NhaCungCap: true },
      orderBy: { NhaCungCap: 'asc' },
    }),
    prisma.loaiPhong.findMany({
      where: { KhaDung: true },
      select: { TenLoaiPhong: true, PhuThu: true },
      orderBy: { PhuThu: 'asc' },
    }),
    prisma.loaiGhe.findMany({
      where: { KhaDung: true },
      select: { TenLoaiGhe: true, PhuThu: true },
      orderBy: { PhuThu: 'asc' },
    }),
    prisma.loaiNgay.findMany({
      where: { KhaDung: true },
      select: { TenLoaiNgay: true, PhuThu: true },
      orderBy: { PhuThu: 'asc' },
    }),
  ]);

  const holdMinutes = ops?.ThoiGianGiuGhePhut ?? 10;
  const paymentMethods = gateways.map((g) => g.NhaCungCap);

  return {
    holdMinutes,
    maxSeatsPerBooking: MAX_SEATS_PER_BOOKING,
    refundCutoffMinutes: REFUND_CUTOFF_MINUTES,
    paymentMethods,
    seatGapRule: 'Không được để trống 1 ghế lẻ giữa các ghế đã đặt/đang giữ hoặc sát lối đi.',
    cancellationAndRefund:
      `Khách hàng có thể gửi yêu cầu hủy/hoàn vé trực tuyến trong mục "Vé của tôi" trước giờ chiếu ít nhất ${REFUND_CUTOFF_MINUTES} phút (khi vé chưa soát/check-in). Quản trị viên sẽ kiểm tra và hoàn tiền thủ công theo thông tin ngân hàng bạn cung cấp.`,
    roomSurcharges: roomTypes.map((r) => ({ name: r.TenLoaiPhong, surchargeVND: Number(r.PhuThu) })),
    seatSurcharges: seatTypes.map((s) => ({ name: s.TenLoaiGhe, surchargeVND: Number(s.PhuThu) })),
    daySurcharges: dayTypes.map((d) => ({ name: d.TenLoaiNgay, surchargeVND: Number(d.PhuThu) })),
  };
};
