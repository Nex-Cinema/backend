import prisma from '../../../config/prisma';
import { resolveShowtimeSeatStatus } from './suatchieu.service';

// All dates/times here are cinema wall-clock values (Prisma DATE + TIME).
// Only expose public show metadata. A hold's owner never enters recommendations.
export const upcomingShows = async (from: string, through: string) => {
  const shows = await prisma.suatChieu.findMany({
    where: {
      KhaDung: true,
      NgayChieu: { gte: new Date(from), lte: new Date(through) },
      Phim: { KhaDung: true },
      LoaiNgay: { KhaDung: true },
      PhongChieu: { KhaDung: true, LoaiPhong: { KhaDung: true }, SoDoGhe: { KhaDung: true } },
    },
    select: {
      MaSuatChieu: true, NgayChieu: true, GioChieu: true,
      Phim: {
        select: {
          MaPhim: true, TenPhim: true, ThoiLuong: true, TheLoai: true, GioiHanTuoi: true,
          HinhAnh: true, DaoDien: true, NoiDung: true, DienVien: true,
        },
      },
      PhongChieu: {
        select: {
          TenPhong: true, SoDoGhe: { select: { SoHang: true, SoCot: true } },
          LoaiPhong: { select: { TenLoaiPhong: true } },
        },
      },
    },
    orderBy: [{ NgayChieu: 'asc' }, { GioChieu: 'asc' }, { MaSuatChieu: 'asc' }],
  });
  return shows.map(({ MaSuatChieu, NgayChieu, GioChieu, Phim, PhongChieu }) => ({
    id: MaSuatChieu, date: NgayChieu.toISOString().slice(0, 10), time: GioChieu.toISOString().slice(11, 16),
    minutes: GioChieu.getUTCHours() * 60 + GioChieu.getUTCMinutes(),
    room: PhongChieu.TenPhong, format: PhongChieu.LoaiPhong.TenLoaiPhong,
    rows: PhongChieu.SoDoGhe.SoHang, columns: PhongChieu.SoDoGhe.SoCot,
    movie: {
      id: Phim.MaPhim, title: Phim.TenPhim, image: Phim.HinhAnh, duration: Phim.ThoiLuong,
      genres: Phim.TheLoai, rating: Phim.GioiHanTuoi, director: Phim.DaoDien,
      cast: Phim.DienVien, overview: Phim.NoiDung,
    },
  }));
};

export const availableInventory = async (showtimeIds: string[], now: Date) => {
  const inventory = await prisma.gheSuatChieu.findMany({
    where: { MaSuatChieu: { in: showtimeIds } },
    select: {
      MaGheSuatChieu: true, MaSuatChieu: true, TrangThai: true, KhaDung: true, GiaVe: true,
      ThoiGianGiuGhe: true,
      Ghe: {
        select: {
          KhaDung: true, ViTriDay: true, ViTriCot: true, DoRongCot: true, SucChua: true,
          LoaiGhe: { select: { KhaDung: true, TenLoaiGhe: true } },
        },
      },
    },
  });
  return inventory.map((unit) => ({
    showtimeId: unit.MaSuatChieu, id: unit.MaGheSuatChieu,
    row: unit.Ghe.ViTriDay, column: unit.Ghe.ViTriCot,
    width: unit.Ghe.DoRongCot, capacity: unit.Ghe.SucChua, type: unit.Ghe.LoaiGhe.TenLoaiGhe,
    price: Number(unit.GiaVe),
    status: resolveShowtimeSeatStatus(unit, now).finalStatus,
  }));
};

export type TicketShow = Awaited<ReturnType<typeof upcomingShows>>[number];
export type TicketSeat = Awaited<ReturnType<typeof availableInventory>>[number];
