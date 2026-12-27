import { Prisma, PrismaClient, TrangThaiGheSuatChieu } from '@prisma/client';
import { normalize } from '../src/utils/movieTitles';
import { calculateSeatPrice } from '../src/utils/seatPricing';
import { combineShowtimeDateTime } from '../src/utils/showtimeDateTime';

const minute = 60_000;
const cleanup = 15 * minute;
// Prefer evening shows. Existing demo rooms can have different starting times.
const slots = [[20, 45], [19, 30], [17, 0], [13, 15], [9, 30], [21, 30], [15, 30], [8, 30]];

// Add only missing titles. An existing film, including one hidden or edited by
// an admin, must never be reactivated, overwritten or scheduled by this command.
export async function addReleases(
  prisma: PrismaClient,
  releases: Prisma.PhimCreateInput[],
  cinemaDate: (offset: number) => Date,
  showtimeClock: (hour: number, minute: number) => Date,
  demoRooms: Map<string, number>,
) {
  const summary = await prisma.$transaction(async tx => {
    const existing = await tx.phim.findMany({ select: { TenPhim: true, Trailer: true } });
    const missing = releases.filter(m => !existing.some(row =>
      normalize(row.TenPhim) === normalize(m.TenPhim) || row.Trailer === m.Trailer));
    if (!missing.length) return [];
    const rooms = await tx.phongChieu.findMany({
      where: {
        TenPhong: { in: [...demoRooms.keys()] }, KhaDung: true,
        LoaiPhong: { KhaDung: true }, SoDoGhe: { KhaDung: true },
      },
      include: {
        LoaiPhong: true,
        Ghes: { where: { KhaDung: true, LoaiGhe: { KhaDung: true } }, include: { LoaiGhe: true } },
        SuatChieus: {
          where: { NgayChieu: { gte: cinemaDate(-1), lte: cinemaDate(10) } },
          select: { NgayChieu: true, GioChieu: true, Phim: { select: { ThoiLuong: true } } },
        },
      },
      orderBy: { TenPhong: 'asc' },
    });
    const days = await tx.loaiNgay.findMany({ where: { KhaDung: true } });
    const added = [];
    for (const data of missing) {
      const film = await tx.phim.create({ data });
      let count = 0;
      // At most one session per day and three per title. Skip a full day
      // rather than displacing an existing screening or a customer's seats.
      for (let offset = 0; offset < 10 && count < 3; offset++) {
        const date = cinemaDate(offset);
        if (date < film.NgayKhoiChieu || (film.NgayKetThuc && date > film.NgayKetThuc)) continue;
        const weekend = [0, 6].includes(date.getUTCDay());
        const day = days.find(d => d.TenLoaiNgay === (weekend ? 'Cuối tuần' : 'Ngày thường'));
        if (!day) continue;
        for (const [hour, mins] of slots) {
          const time = showtimeClock(hour, mins);
          const start = +combineShowtimeDateTime(date, time);
          if (start <= Date.now() + 10 * minute) continue;
          const end = start + film.ThoiLuong * minute;
          const room = rooms.find(r => r.Ghes.length && !r.SuatChieus.some(sc => {
            const from = +combineShowtimeDateTime(sc.NgayChieu, sc.GioChieu);
            return start < from + sc.Phim.ThoiLuong * minute + cleanup && end + cleanup > from;
          }));
          if (!room) continue;
          const price = demoRooms.get(room.TenPhong)!;
          const when = { NgayChieu: date, GioChieu: time };
          await tx.suatChieu.create({
            data: {
              ...when, MaPhim: film.MaPhim, MaPhong: room.MaPhong, MaLoaiNgay: day.MaLoaiNgay,
              GiaVeGoc: price, KhaDung: true,
              GheSuatChieus: { createMany: { data: room.Ghes.map(seat => ({
                MaGhe: seat.MaGhe, TrangThai: TrangThaiGheSuatChieu.TRONG,
                GiaVe: calculateSeatPrice(price, Number(room.LoaiPhong.PhuThu), Number(day.PhuThu),
                  Number(seat.LoaiGhe.PhuThu), seat.SucChua),
              })) } },
            },
          });
          room.SuatChieus.push({ ...when, Phim: { ThoiLuong: film.ThoiLuong } });
          count++;
          break;
        }
      }
      added.push({ title: film.TenPhim, count });
    }
    return added;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  for (const item of summary) console.log(`${item.title} · ${item.count} suất chiếu mẫu`);
  console.log(`Đã thêm ${summary.length} phim. Dữ liệu cũ được giữ nguyên.`);
}
