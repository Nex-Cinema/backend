import { GioiHanTuoi } from '@prisma/client';
import { addReleases } from '../../prisma/addReleases';
import prisma from '../../src/config/prisma';
import { cleanupTestData, createTestMovie } from '../helpers';

const date = (offset: number) => new Date(Date.UTC(2099, 0, 5 + offset));
const time = (h: number, m: number) => new Date(Date.UTC(1970, 0, 1, h, m));
const rooms = new Map([['Demo', 70000]]);
const releases = ['Avengers: Doomsday', 'Dune: Part Three'].map((TenPhim, i) => ({
  TenPhim, TheLoai: 'Phiêu lưu', ThoiLuong: 150, NgayKhoiChieu: date(-1), NgayKetThuc: date(9),
  GioiHanTuoi: GioiHanTuoi.C16, Trailer: 'https://youtu.be/fixture000' + i,
  Trailer3D: '/trailers/nex-orbit.mp4',
}));
const add = () => addReleases(prisma, releases, date, time, rooms);

describe('incremental demo releases', () => {
  beforeEach(cleanupTestData);
  afterAll(async () => { await cleanupTestData(); await prisma.$disconnect(); });

  it('skips renamed and hidden records without altering their settings', async () => {
    const renamed = await createTestMovie({ TenPhim: 'Ngày tận thế', Trailer: releases[0].Trailer });
    const hidden = await createTestMovie({ TenPhim: 'DUNE PART THREE', KhaDung: false });
    await add();
    expect(await prisma.phim.findMany()).toEqual(expect.arrayContaining([renamed, hidden]));
    expect(await prisma.phim.count()).toBe(2);
  });

  it('reserves a cleanup gap, prices a double seat once and is safe to repeat', async () => {
    const phim = await createTestMovie();
    const roomType = await prisma.loaiPhong.create({ data: { TenLoaiPhong: 'Standard', PhuThu: 0 } });
    const seatType = await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Đôi', PhuThu: 30000 } });
    const layout = await prisma.soDoGhe.create({ data: { TenSoDo: 'Demo', SoHang: 1, SoCot: 2 } });
    const room = await prisma.phongChieu.create({
      data: { TenPhong: 'Demo', MaLoaiPhong: roomType.MaLoaiPhong, MaSoDo: layout.MaSoDo },
    });
    await prisma.ghe.create({
      data: { MaPhong: room.MaPhong, MaLoaiGhe: seatType.MaLoaiGhe, ViTriDay: 'A', ViTriCot: 1, DoRongCot: 2, SucChua: 2 },
    });
    const day = await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Ngày thường', PhuThu: 0 } });
    await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Cuối tuần', PhuThu: 0 } });
    const previous = await prisma.suatChieu.create({
      data: { MaPhong: room.MaPhong, MaPhim: phim.MaPhim, MaLoaiNgay: day.MaLoaiNgay,
        NgayChieu: date(0), GioChieu: time(18,35), GiaVeGoc: 50000 },
    });
    await add();
    await add();
    expect(await prisma.phim.count()).toBe(3);
    expect(await prisma.suatChieu.count()).toBe(7);
    expect(await prisma.suatChieu.findUnique({ where: { MaSuatChieu: previous.MaSuatChieu } })).toEqual(previous);
    // 18:35 + 120 minutes leaves only ten minutes before the 20:45 slot.
    expect(await prisma.suatChieu.count({ where: { NgayChieu: date(0), GioChieu: time(20,45) } })).toBe(0);
    const seats = await prisma.gheSuatChieu.findMany();
    expect(seats).toHaveLength(6);
    expect(seats.every(s => Number(s.GiaVe) === 170000 && s.TrangThai === 'TRONG')).toBe(true);
  });
});
